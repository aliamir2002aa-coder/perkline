// Public + customer routes: home, sign-in, claim QR, quick join, wallet
const express = require("express");
const QRCode = require("qrcode");
const db = require("../db");
const auth = require("../lib/auth");
const email = require("../lib/email");
const loyalty = require("../lib/loyalty");
const gwallet = require("../lib/gwallet");
const security = require("../lib/security");
const landingCfg = require("../lib/landing");
const { isEmail, normEmail } = require("../lib/util");
const { translator } = require("../lib/i18n");

const router = express.Router();
const loginIpLimiter = security.rateLimit({ windowMs: 15 * 60 * 1000, max: 8, label: "login-ip" });
const loginEmailLimiter = security.rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  label: "login-email",
  keyFn: (req) => normEmail(req.body && req.body.email) || security.clientIp(req),
});
const authTokenLimiter = security.rateLimit({ windowMs: 15 * 60 * 1000, max: 20, label: "auth-token" });
const claimLimiter = security.rateLimit({ windowMs: 15 * 60 * 1000, max: 20, label: "claim" });
const profileQrLimiter = security.rateLimit({ windowMs: 15 * 60 * 1000, max: 40, label: "profile-qr" });
const qr = (text, width = 320) => QRCode.toDataURL(text, { width, margin: 1, color: { dark: "#211e32", light: "#ffffff" } });
const safeNext = (n) => (typeof n === "string" && n.startsWith("/") && !n.startsWith("//") ? n : "/wallet");

async function sendLoginLink(req, emailAddr, nextUrl) {
  const t = translator(req.lang);
  const tok = await auth.createLoginToken(emailAddr, nextUrl);
  const url = `${process.env.APP_URL}/auth/${tok}`;
  const result = await email.send({
    to: emailAddr,
    subject: t("Your Perkline sign-in link"),
    title: t("Sign in to Perkline"),
    body: t("Click the button below to sign in. The link works for 15 minutes."),
    button: t("Sign in"),
    url,
  });
  // Only show the link on screen when email is not configured AND the owner allowed it (for testing).
  const showLink = !result.sent && (process.env.NODE_ENV !== "production" || process.env.SHOW_LOGIN_LINKS === "true");
  return { sent: result.sent, mailError: result.sent ? null : (result.error || "NOT_CONFIGURED"), devLink: showLink ? url : null };
}

router.get("/", async (req, res) => {
  const landing = await landingCfg.getLandingSettings();
  const waMsg = res.locals.t("Hi! I'd like to activate Perkline for my business.");
  const waUrl = landingCfg.whatsappUrl(landing, waMsg);
  const sampleQr = await qr(`${process.env.APP_URL}/stores`, 220);
  res.render("home", { title: "Loyalty that brings people back", landing, waUrl, sampleQr });
});

router.get("/account", async (req, res) => {
  if (!req.user) return res.redirect("/login");
  const m = await db.query("SELECT b.slug FROM memberships m JOIN businesses b ON b.id=m.business_id WHERE m.user_id=$1 ORDER BY b.name", [req.user.id]);
  if (!req.user.is_admin && m.length === 1) return res.redirect(`/b/${m[0].slug}`);
  if (m.length || req.user.is_admin) return res.redirect("/workspaces");
  res.redirect("/wallet");
});

// ---------- Sign in ----------
router.get("/login", (req, res) => {
  if (req.user) return res.redirect(safeNext(req.query.next));
  res.render("login", { title: "Sign in", next: safeNext(req.query.next), email: req.query.email || req.cookies.pl_email || "", sentTo: null, devLink: null, mailError: null, error: null });
});

router.post("/login", loginIpLimiter, loginEmailLimiter, async (req, res) => {
  const addr = normEmail(req.body.email);
  const next = safeNext(req.body.next);
  if (!isEmail(addr)) return res.render("login", { title: "Sign in", next, email: addr, sentTo: null, devLink: null, mailError: null, error: res.locals.t("Please enter a valid email address.") });
  const { devLink, mailError } = await sendLoginLink(req, addr, next);
  res.render("login", { title: "Sign in", next, email: addr, sentTo: addr, devLink, mailError, error: null });
});

router.get("/auth/:token", authTokenLimiter, async (req, res) => {
  const row = await auth.consumeLoginToken(req.params.token);
  if (!row) {
    security.logEvent(req, "failed_auth", "Invalid or expired magic login token");
    return res.status(401).render("error", { title: "Sign in", message: res.locals.t("This sign-in link is invalid or has expired.") });
  }
  const user = await loyalty.findOrCreateUser(row.email);
  await auth.createSession(res, user.id);
  if (req.cookies.lang && req.cookies.lang !== user.lang) await db.query("UPDATE users SET lang=$1 WHERE id=$2", [req.cookies.lang, user.id]);
  // Single-business owners/staff jump straight into their dashboard; multi-business/admins see /workspaces; customers see /wallet
  if (!row.next_url || row.next_url === "/wallet") {
    const m = await db.query("SELECT b.slug FROM memberships m JOIN businesses b ON b.id=m.business_id WHERE m.user_id=$1 ORDER BY b.name", [user.id]);
    if (!user.is_admin && m.length === 1) return res.redirect(`/b/${m[0].slug}`);
    if (m.length || user.is_admin) return res.redirect("/workspaces");
  }
  res.redirect(safeNext(row.next_url));
});

router.post("/logout", async (req, res) => {
  await auth.destroySession(req, res);
  res.redirect("/");
});

// ---------- Claim points from a sale QR ----------
function rememberEmail(res, addr) {
  res.cookie("pl_email", addr, {
    maxAge: 365 * 86400000,
    sameSite: "lax",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
  });
}

async function autoMagicLinkIfFirstTime(req, user, addr) {
  const existingSession = await db.one("SELECT 1 AS x FROM sessions WHERE user_id=$1 AND expires_at > NOW() LIMIT 1", [user.id]);
  const existingToken = await db.one("SELECT 1 AS x FROM login_tokens WHERE email=$1 AND used=FALSE AND expires_at > NOW() LIMIT 1", [addr]);
  if (existingSession || existingToken) return { autoSent: false, devLink: null };
  const { devLink } = await sendLoginLink(req, addr, "/wallet");
  return { autoSent: true, devLink };
}

async function claimView(req, res, saleToken, extra = {}) {
  const sale = await db.one("SELECT s.*, b.name AS business_name, b.slug, b.currency FROM sales s JOIN businesses b ON b.id=s.business_id WHERE s.token=$1", [saleToken]);
  res.render("claim", { title: "Claim your points", sale, result: null, emailAddr: req.cookies.pl_email || "", devLink: null, autoSent: false, sentLink: false, error: null, ...extra });
}

router.get("/claim/:token", async (req, res) => {
  // Signed-in customers get their points automatically
  if (req.user) {
    const result = await loyalty.claimSale(req.params.token, req.user.id);
    if (result.ok || result.reason === "already_yours") {
      return claimView(req, res, req.params.token, { result: await withBalance(result, req.user), emailAddr: req.user.email });
    }
    return claimView(req, res, req.params.token, { error: result.reason });
  }
  claimView(req, res, req.params.token);
});

async function withBalance(result, user) {
  const sale = result.sale;
  const business = result.business || (await db.one("SELECT * FROM businesses WHERE id=$1", [sale.business_id]));
  const balance = await loyalty.balance(business.id, user.id);
  return { ...result, business, balance, already: result.reason === "already_yours" };
}

router.post("/claim/:token", claimLimiter, async (req, res) => {
  const addr = normEmail(req.body.email);
  if (!isEmail(addr)) return claimView(req, res, req.params.token, { emailAddr: addr, error: "bad_email" });
  const user = await loyalty.findOrCreateUser(addr);
  if (req.body.name && !user.name) await db.query("UPDATE users SET name=$1 WHERE id=$2", [String(req.body.name).slice(0, 80), user.id]);
  const result = await loyalty.claimSale(req.params.token, user.id, { marketing: req.body.marketing === "on" });
  if (!result.ok && result.reason !== "already_yours") return claimView(req, res, req.params.token, { emailAddr: addr, error: result.reason });
  rememberEmail(res, addr);
  const auto = req.user ? { autoSent: false, devLink: null } : await autoMagicLinkIfFirstTime(req, user, addr);
  claimView(req, res, req.params.token, { result: await withBalance(result, user), emailAddr: addr, autoSent: auto.autoSent, devLink: auto.devLink });
});

// Ask for a sign-in link after claiming
router.post("/send-link", loginIpLimiter, loginEmailLimiter, async (req, res) => {
  const addr = normEmail(req.body.email);
  if (!isEmail(addr)) return res.redirect("/login");
  const { devLink, mailError } = await sendLoginLink(req, addr, "/wallet");
  res.render("login", { title: "Sign in", next: "/wallet", email: addr, sentTo: addr, devLink, mailError, error: null });
});

// ---------- Quick registration QR ----------
router.get("/join/:slug", async (req, res) => {
  const business = await db.one("SELECT * FROM businesses WHERE slug=$1", [req.params.slug]);
  if (!business) return res.status(404).render("error", { title: "404", message: res.locals.t("Page not found") });
  if (req.user) {
    const r = await loyalty.joinBusiness(business, req.user.id);
    return res.render("join", { title: "Join", business, done: true, gifts: r.gifts, emailAddr: req.user.email, autoSent: false, devLink: null, error: null });
  }
  res.render("join", { title: "Join", business, done: false, gifts: [], emailAddr: req.cookies.pl_email || "", autoSent: false, devLink: null, error: null });
});

router.post("/join/:slug", claimLimiter, async (req, res) => {
  const business = await db.one("SELECT * FROM businesses WHERE slug=$1", [req.params.slug]);
  if (!business) return res.status(404).render("error", { title: "404", message: res.locals.t("Page not found") });
  const addr = normEmail(req.body.email);
  if (!isEmail(addr))
    return res.render("join", { title: "Join", business, done: false, gifts: [], emailAddr: addr, autoSent: false, devLink: null, error: res.locals.t("Please enter a valid email address.") });
  const user = await loyalty.findOrCreateUser(addr);
  const name = String(req.body.name || "").trim().slice(0, 80);
  const birthday = /^\d{4}-\d{2}-\d{2}$/.test(req.body.birthday || "") ? req.body.birthday : null;
  if (name || birthday) {
    // Only fill blank name/birthday — never allow unauthenticated users to overwrite an existing customer's profile.
    await db.query("UPDATE users SET name=COALESCE(name, NULLIF($1,'')), birthday=COALESCE(birthday, $2) WHERE id=$3", [name, birthday, user.id]);
  }
  const r = await loyalty.joinBusiness(business, user.id, { marketing: req.body.marketing === "on" });
  rememberEmail(res, addr);
  const auto = req.user ? { autoSent: false, devLink: null } : await autoMagicLinkIfFirstTime(req, user, addr);
  res.render("join", { title: "Join", business, done: true, gifts: r.gifts, emailAddr: addr, autoSent: auto.autoSent, devLink: auto.devLink, error: null });
});

// ---------- Public Explore Stores directory ----------
router.get("/stores", async (req, res) => {
  const stores = await db.query("SELECT * FROM businesses WHERE is_listed = TRUE ORDER BY name");
  res.render("stores", { title: "Explore stores", stores });
});

router.get("/s/:slug", async (req, res) => {
  const store = await db.one("SELECT * FROM businesses WHERE slug=$1 AND is_listed = TRUE", [req.params.slug]);
  if (!store) return res.status(404).render("error", { title: "404", message: res.locals.t("Page not found") });
  const rewards = await db.query("SELECT * FROM rewards WHERE business_id=$1 AND active AND type IN ('stamp','cashback','spend_reward','onboarding') ORDER BY id", [store.id]);
  res.render("store-public", { title: store.name, store, rewards });
});

// ---------- Customer wallet ----------
router.get("/wallet", auth.requireLogin, async (req, res) => {
  const businesses = await db.query(
    "SELECT b.* FROM customers c JOIN businesses b ON b.id=c.business_id WHERE c.user_id=$1 ORDER BY c.last_visit_at DESC NULLS LAST, c.joined_at DESC",
    [req.user.id]
  );
  const cards = [];
  for (const b of businesses) cards.push({ business: b, ...(await loyalty.customerSummary(b, req.user.id)) });
  const activity = await db.query(
    `SELECT * FROM (
       SELECT b.name AS business, b.currency, l.points AS points, l.created_at, l.expires_at, l.source AS kind FROM point_lots l JOIN businesses b ON b.id=l.business_id WHERE l.user_id=$1
       UNION ALL
       SELECT b.name, b.currency, -r.points, r.created_at, NULL, 'redeem' FROM redemptions r JOIN businesses b ON b.id=r.business_id WHERE r.user_id=$1
     ) x ORDER BY created_at DESC LIMIT 25`,
    [req.user.id]
  );
  const profileUrl = `${process.env.APP_URL}/r/${req.user.public_code}`;
  res.render("wallet", {
    title: "Your wallet",
    cards,
    activity,
    profileQr: await qr(profileUrl, 360),
    googleWalletUrl: gwallet.enabled() ? gwallet.saveUrl(req.user, process.env.APP_URL) : null,
  });
});

router.get("/card", auth.requireLogin, async (req, res) => {
  const profileUrl = `${process.env.APP_URL}/r/${req.user.public_code}`;
  res.render("card", { title: "My card", profileQr: await qr(profileUrl, 480), googleWalletUrl: gwallet.enabled() ? gwallet.saveUrl(req.user, process.env.APP_URL) : null });
});

router.post("/wallet/profile", auth.requireLogin, async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 80) || null;
  const birthday = /^\d{4}-\d{2}-\d{2}$/.test(req.body.birthday || "") ? req.body.birthday : null;
  await db.query("UPDATE users SET name=$1, birthday=$2 WHERE id=$3", [name, birthday, req.user.id]);
  res.redirect("/wallet?ok=Profile+saved.");
});

router.post("/wallet/:businessId/preferences", auth.requireLogin, async (req, res) => {
  await db.query("UPDATE customers SET marketing_opt_in=$1 WHERE business_id=$2 AND user_id=$3", [
    req.body.enabled === "on",
    parseInt(req.params.businessId, 10) || 0,
    req.user.id,
  ]);
  res.redirect("/wallet?ok=Preferences+saved.");
});

// ---------- Customer profile QR (scanned by staff) ----------
router.get("/r/:code", profileQrLimiter, async (req, res) => {
  const customer = await db.one("SELECT id, public_code FROM users WHERE public_code=$1", [req.params.code]);
  if (!customer) return res.status(404).render("error", { title: "404", message: res.locals.t("Customer not found.") });
  if (req.user) {
    const memberships = req.user.is_admin
      ? await db.query("SELECT slug, name FROM businesses ORDER BY name")
      : await db.query("SELECT b.slug, b.name FROM memberships m JOIN businesses b ON b.id=m.business_id WHERE m.user_id=$1 ORDER BY b.name", [req.user.id]);
    if (memberships.length === 1) return res.redirect(`/b/${memberships[0].slug}/redeem?q=${customer.public_code}`);
    if (memberships.length > 1) return res.render("pick-business", { title: "Redeem rewards", memberships, code: customer.public_code });
    if (req.user.id === customer.id) return res.redirect("/card");
  }
  res.render("error", { title: "Perkline", message: "This is a Perkline rewards card. Staff: sign in to redeem rewards." });
});

// ---------- Staff: list of my businesses ----------
router.get("/workspaces", auth.requireLogin, async (req, res) => {
  const list = req.user.is_admin
    ? await db.query(
        "SELECT b.*, COALESCE(m.role,'owner') AS role FROM businesses b LEFT JOIN memberships m ON m.business_id=b.id AND m.user_id=$1 ORDER BY b.name",
        [req.user.id]
      )
    : await db.query("SELECT b.*, m.role FROM memberships m JOIN businesses b ON b.id=m.business_id WHERE m.user_id=$1 ORDER BY b.name", [req.user.id]);
  res.render("workspaces", { title: "Your businesses", list });
});

module.exports = router;
