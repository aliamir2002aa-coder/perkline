// Sessions (cookie -> sessions table), magic-link sign-in, and access checks.
const db = require("../db");
const { token } = require("./util");

const COOKIE = "pl_session";
const SESSION_DAYS = 365;

async function createSession(res, userId) {
  const t = token(32);
  await db.query("INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2,$3)", [
    t,
    userId,
    new Date(Date.now() + SESSION_DAYS * 86400000),
  ]);
  res.cookie(COOKIE, t, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: SESSION_DAYS * 86400000,
  });
}

async function destroySession(req, res) {
  const t = req.cookies[COOKIE];
  if (t) await db.query("DELETE FROM sessions WHERE token=$1", [t]);
  res.clearCookie(COOKIE);
}

// Loads req.user (or null) on every request
async function loadUser(req, res, next) {
  req.user = null;
  const t = req.cookies[COOKIE];
  if (t) {
    req.user = await db.one(
      "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token=$1 AND s.expires_at > NOW()",
      [t]
    );
  }
  next();
}

async function createLoginToken(email, nextUrl) {
  const t = token(32);
  await db.query("INSERT INTO login_tokens (token, email, next_url, expires_at) VALUES ($1,$2,$3,$4)", [
    t,
    email,
    nextUrl || null,
    new Date(Date.now() + 30 * 60000),
  ]);
  return t;
}

async function consumeLoginToken(t) {
  const rows = await db.query(
    "UPDATE login_tokens SET used=TRUE WHERE token=$1 AND used=FALSE AND expires_at > NOW() RETURNING *",
    [t]
  );
  return rows[0] || null;
}

function requireLogin(req, res, next) {
  if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  if (!req.user.is_admin) return res.status(403).render("error", { title: "403", message: res.locals.t("You don't have access to this page.") });
  next();
}

const ROLE_LEVEL = { staff: 1, manager: 2, owner: 3 };

// Loads req.business + req.role for /b/:slug routes. Platform admins act as owners.
async function loadBusiness(req, res, next) {
  if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  const business = await db.one("SELECT * FROM businesses WHERE slug=$1", [req.params.slug]);
  if (!business) return res.status(404).render("error", { title: "404", message: res.locals.t("Page not found") });
  const m = await db.one("SELECT role FROM memberships WHERE business_id=$1 AND user_id=$2", [business.id, req.user.id]);
  const role = m ? m.role : req.user.is_admin ? "owner" : null;
  if (!role) return res.status(403).render("error", { title: "403", message: res.locals.t("You don't have access to this page.") });
  req.business = business;
  req.role = role;
  res.locals.business = business;
  res.locals.role = role;
  res.locals.can = (min) => ROLE_LEVEL[role] >= ROLE_LEVEL[min];
  next();
}

// Use after loadBusiness: needRole('manager')
const needRole = (min) => (req, res, next) => {
  if (ROLE_LEVEL[req.role] >= ROLE_LEVEL[min]) return next();
  res.status(403).render("error", { title: "403", message: res.locals.t("You don't have access to this page.") });
};

module.exports = {
  createSession,
  destroySession,
  loadUser,
  createLoginToken,
  consumeLoginToken,
  requireLogin,
  requireAdmin,
  loadBusiness,
  needRole,
};
