// Business control panel: /b/:slug/...
const express = require("express");
const QRCode = require("qrcode");
const db = require("../db");
const auth = require("../lib/auth");
const email = require("../lib/email");
const loyalty = require("../lib/loyalty");
const security = require("../lib/security");
const { int, num, isEmail, normEmail, CURRENCIES, fill, money, fmtDate } = require("../lib/util");

const router = express.Router();
const B = "/b/:slug";
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const redeemLimiter = security.rateLimit({ windowMs: 15 * 60 * 1000, max: 60, label: "redeem" });
const qr = (text, width = 360) => QRCode.toDataURL(text, { width, margin: 1, color: { dark: "#211e32", light: "#ffffff" } });
const back = (req, page, msg, isErr) => `/b/${req.business.slug}${page}${msg ? `${page.includes("?") ? "&" : "?"}${isErr ? "err" : "ok"}=${encodeURIComponent(msg)}` : ""}`;

router.use(B, auth.loadBusiness);
const manager = auth.needRole("manager");
const owner = auth.needRole("owner");

// ---------- Overview ----------
router.get(B, async (req, res) => {
  const b = req.business;
  const [m] = await db.query(
    `SELECT
      (SELECT COUNT(*)::int FROM customers WHERE business_id=$1) AS customers,
      (SELECT COALESCE(SUM(points),0)::int FROM point_lots WHERE business_id=$1) AS awarded,
      (SELECT COALESCE(SUM(points),0)::int FROM redemptions WHERE business_id=$1) AS redeemed,
      (SELECT COUNT(*)::int FROM sales WHERE business_id=$1 AND status='open') AS unclaimed`,
    [b.id]
  );
  const days = await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day, COALESCE(SUM(l.points),0)::int AS points
     FROM generate_series(CURRENT_DATE - 6, CURRENT_DATE, INTERVAL '1 day') d
     LEFT JOIN point_lots l ON l.business_id=$1 AND l.created_at::date = d::date
     GROUP BY d ORDER BY d`,
    [b.id]
  );
  const activity = await recentActivity(b.id, 10);
  res.render("biz/overview", { title: "Overview", m, days, activity });
});

async function recentActivity(businessId, limit) {
  return db.query(
    `SELECT * FROM (
      SELECT 'claim' AS kind, s.claimed_at AS at, u.email, s.points, s.amount AS money, NULL AS title FROM sales s JOIN users u ON u.id=s.claimed_by WHERE s.business_id=$1 AND s.status='claimed'
      UNION ALL
      SELECT 'redeem', r.created_at, u.email, r.points, r.discount, NULL FROM redemptions r JOIN users u ON u.id=r.user_id WHERE r.business_id=$1
      UNION ALL
      SELECT 'coupon', c.used_at, u.email, 0, c.value, c.title FROM coupons c JOIN users u ON u.id=c.user_id WHERE c.business_id=$1 AND c.used_at IS NOT NULL
    ) x ORDER BY at DESC LIMIT $2`,
    [businessId, limit]
  );
}

// ---------- Statistics ----------
router.get(`${B}/stats`, async (req, res) => {
  const b = req.business;
  const days = [7, 30, 90, 365].includes(int(req.query.days)) ? int(req.query.days) : 30;
  const [s] = await db.query(
    `SELECT
      (SELECT COUNT(*)::int FROM sales WHERE business_id=$1 AND status='claimed' AND claimed_at > NOW() - ($2 * INTERVAL '1 day')) AS visits,
      (SELECT COALESCE(SUM(amount),0) FROM sales WHERE business_id=$1 AND status='claimed' AND claimed_at > NOW() - ($2 * INTERVAL '1 day')) AS revenue,
      (SELECT COUNT(*)::int FROM customers WHERE business_id=$1 AND joined_at > NOW() - ($2 * INTERVAL '1 day')) AS new_customers,
      (SELECT COUNT(DISTINCT s.claimed_by)::int FROM sales s JOIN customers c ON c.business_id=s.business_id AND c.user_id=s.claimed_by
         WHERE s.business_id=$1 AND s.status='claimed' AND s.claimed_at > NOW() - ($2 * INTERVAL '1 day')
           AND (c.joined_at <= NOW() - ($2 * INTERVAL '1 day') OR (SELECT COUNT(*) FROM sales s2 WHERE s2.business_id=$1 AND s2.claimed_by=s.claimed_by AND s2.status='claimed') > 1)) AS returning,
      (SELECT COALESCE(SUM(discount),0) FROM redemptions WHERE business_id=$1 AND created_at > NOW() - ($2 * INTERVAL '1 day')) AS discounts,
      (SELECT COALESCE(SUM(points),0)::int FROM point_lots WHERE business_id=$1 AND created_at > NOW() - ($2 * INTERVAL '1 day')) AS awarded,
      (SELECT COALESCE(SUM(points),0)::int FROM redemptions WHERE business_id=$1 AND created_at > NOW() - ($2 * INTERVAL '1 day')) AS redeemed`,
    [b.id, days]
  );
  const series = await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS day, COUNT(s.id)::int AS visits, COALESCE(SUM(s.amount),0) AS revenue
     FROM generate_series(CURRENT_DATE - $2::int, CURRENT_DATE, INTERVAL '1 day') d
     LEFT JOIN sales s ON s.business_id=$1 AND s.status='claimed' AND s.claimed_at::date = d::date
     GROUP BY d ORDER BY d`,
    [b.id, Math.min(days, 90) - 1]
  );
  const top = await db.query(
    `SELECT u.email, u.name, c.visits, c.total_spent FROM customers c JOIN users u ON u.id=c.user_id WHERE c.business_id=$1 ORDER BY c.total_spent DESC, c.visits DESC LIMIT 10`,
    [b.id]
  );
  res.render("biz/stats", { title: "Statistics", s, series, top, days });
});

// ---------- Sales ----------
router.get(`${B}/sales/new`, async (req, res) => {
  const products = await db.query("SELECT * FROM products WHERE business_id=$1 AND active ORDER BY name", [req.business.id]);
  res.render("biz/sale-new", { title: "New sale", products });
});

async function buildSale(req) {
  const b = req.business;
  let items = [];
  const rawAmount = num(req.body.amount, 0);
  if (rawAmount < 0) return { invalidAmount: true, items: [], amount: 0, points: 0 };
  let amount = clamp(rawAmount, 0, 10000000);
  let points = 0;
  const products = await db.query("SELECT * FROM products WHERE business_id=$1 AND active", [b.id]);
  let productTotal = 0;
  for (const p of products) {
    const qty = clamp(int(req.body[`qty_${p.id}`], 0), 0, 10000);
    if (qty > 0) {
      items.push({ product_id: p.id, name: p.name, qty, price: num(p.price), points: p.points });
      if (b.earn_mode === "product") points += qty * Math.max(0, int(p.points));
      productTotal += qty * Math.max(0, num(p.price));
    }
  }
  if (!amount) amount = clamp(productTotal, 0, 10000000);
  if (b.earn_mode === "spend") {
    points = Math.floor(amount * Math.max(0, num(b.points_per_currency)));
  } else if (b.earn_mode === "none") {
    points = 0;
  }
  return { items, amount, points };
}

router.post(`${B}/sales`, async (req, res) => {
  const data = await buildSale(req);
  if (data.invalidAmount || (!data.items.length && data.amount <= 0)) {
    return res.redirect(back(req, "/sales/new", "Add at least one product or an amount.", true));
  }
  const rawTarget = String(req.body.customer_email || "").trim();
  const sale = await loyalty.createSale(req.business, req.user.id, data);
  if (rawTarget) {
    let user = await db.one("SELECT * FROM users WHERE UPPER(public_code)=UPPER($1) OR LOWER(email)=LOWER($1)", [rawTarget]);
    if (!user) {
      const addr = normEmail(rawTarget);
      if (!isEmail(addr)) return res.redirect(back(req, `/sales/${sale.id}`, "Customer not found.", true));
      user = await loyalty.findOrCreateUser(addr);
    }
    await loyalty.claimSale(sale.token, user.id);
    return res.redirect(back(req, `/sales/${sale.id}`));
  }
  res.redirect(`/b/${req.business.slug}/sales/${sale.id}`);
});

router.get(`${B}/sales`, async (req, res) => {
  const sales = await db.query(
    "SELECT s.*, u.email AS customer FROM sales s LEFT JOIN users u ON u.id=s.claimed_by WHERE s.business_id=$1 ORDER BY s.created_at DESC LIMIT 100",
    [req.business.id]
  );
  res.render("biz/sales", { title: "Sales", sales });
});

router.get(`${B}/sales/:id`, async (req, res) => {
  const sale = await db.one("SELECT s.*, u.email AS customer FROM sales s LEFT JOIN users u ON u.id=s.claimed_by WHERE s.id=$1 AND s.business_id=$2", [
    int(req.params.id),
    req.business.id,
  ]);
  if (!sale) return res.status(404).render("error", { title: "404", message: res.locals.t("Page not found") });
  const url = `${process.env.APP_URL}/claim/${sale.token}`;
  res.render("biz/sale-show", { title: "New sale", sale, url, qrImage: await qr(url, 420) });
});

router.get(`${B}/sales/:id/status`, async (req, res) => {
  const sale = await db.one("SELECT s.status, u.email FROM sales s LEFT JOIN users u ON u.id=s.claimed_by WHERE s.id=$1 AND s.business_id=$2", [
    int(req.params.id),
    req.business.id,
  ]);
  res.json(sale || { status: "missing" });
});

router.post(`${B}/sales/:id/cancel`, async (req, res) => {
  await db.query("UPDATE sales SET status='cancelled' WHERE id=$1 AND business_id=$2 AND status='open'", [int(req.params.id), req.business.id]);
  res.redirect(`/b/${req.business.slug}/sales`);
});

// ---------- Redeem ----------
async function findCustomer(business, q) {
  q = String(q || "").trim();
  if (!q) return null;
  const user = await db.one("SELECT * FROM users WHERE LOWER(email)=LOWER($1) OR UPPER(public_code)=UPPER($1)", [q]);
  if (!user) return null;
  const isCustomer = await db.one("SELECT 1 AS x FROM customers WHERE business_id=$1 AND user_id=$2", [business.id, user.id]);
  return isCustomer ? user : null;
}

router.get(`${B}/redeem`, async (req, res) => {
  const b = req.business;
  let customer = null;
  let summary = null;
  let notFound = false;
  if (req.query.q) {
    customer = await findCustomer(b, req.query.q);
    if (customer) summary = await loyalty.customerSummary(b, customer.id);
    else notFound = true;
  }
  const fixed = await db.query("SELECT * FROM rewards WHERE business_id=$1 AND type='fixed_discount' AND active ORDER BY id", [b.id]);
  res.render("biz/redeem", { title: "Redeem rewards", q: req.query.q || "", customer, summary, notFound, fixed });
});

async function awardRemainingBill(b, staffId, customerId, netPaid) {
  const pts = b.earn_mode === "spend" ? Math.floor(netPaid * num(b.points_per_currency)) : 0;
  const sale = await loyalty.createSale(b, staffId, { amount: netPaid, points: pts, items: [] });
  return loyalty.claimSale(sale.token, customerId);
}

router.post(`${B}/redeem/points`, redeemLimiter, async (req, res) => {
  const b = req.business;
  const customer = await findCustomer(b, req.body.q);
  if (!customer) return res.redirect(back(req, "/redeem", "Customer not found.", true));
  const bill = clamp(num(req.body.bill_amount, 0), 0, 10000000);
  let ptsToUse = clamp(int(req.body.points), 0, 10000000);
  const pv = Math.max(0, num(b.point_value));
  if (bill > 0 && pv > 0 && ptsToUse * pv > bill) {
    ptsToUse = Math.floor(bill / pv);
  }
  const r = await loyalty.redeemPoints(b, customer.id, req.user.id, ptsToUse, req.body.note);
  const base = `/redeem?q=${encodeURIComponent(req.body.q)}`;
  if (!r.ok) {
    const msg = r.reason === "below_min" ? res.locals.t("At least {min} points are needed.", { min: r.min }) : res.locals.t("Not enough points.");
    return res.redirect(back(req, base, msg, true));
  }
  let msg = res.locals.t("Discount applied: {money} ({points} points).", { money: res.locals.money(r.discount), points: r.points });
  if (bill > 0) {
    const netPaid = Math.max(0, Math.round((bill - r.discount) * 100) / 100);
    msg += " " + res.locals.t("Final to pay: {pay}", { pay: res.locals.money(netPaid) });
    if (req.body.award_remaining === "on" && netPaid > 0) {
      const earned = await awardRemainingBill(b, req.user.id, customer.id, netPaid);
      if (earned.ok && earned.points > 0) {
        msg += " · " + res.locals.t("Awarded +{points} points on remaining {pay}.", { points: earned.points, pay: res.locals.money(netPaid) });
      }
    }
  }
  res.redirect(back(req, base, msg));
});

router.post(`${B}/redeem/coupon/:id`, redeemLimiter, async (req, res) => {
  const b = req.business;
  const customer = await findCustomer(b, req.body.q);
  if (!customer) return res.redirect(back(req, "/redeem", "Customer not found.", true));
  const c = await loyalty.useCoupon(b, int(req.params.id), req.user.id, customer.id);
  if (!c) return res.redirect(back(req, `/redeem?q=${encodeURIComponent(req.body.q || "")}`, "Something went wrong.", true));
  let msg = res.locals.t("Coupon used.");
  const bill = clamp(num(req.body.bill_amount, 0), 0, 10000000);
  if (bill > 0) {
    const disc = c.kind === "percent" ? Math.round(bill * num(c.value)) / 100 : c.kind === "amount" ? Math.min(bill, num(c.value)) : 0;
    const netPaid = Math.max(0, Math.round((bill - disc) * 100) / 100);
    msg += " " + res.locals.t("Final to pay: {pay}", { pay: res.locals.money(netPaid) });
    if (customer && req.body.award_remaining === "on" && netPaid > 0) {
      const earned = await awardRemainingBill(b, req.user.id, customer.id, netPaid);
      if (earned.ok && earned.points > 0) {
        msg += " · " + res.locals.t("Awarded +{points} points on remaining {pay}.", { points: earned.points, pay: res.locals.money(netPaid) });
      }
    }
  }
  res.redirect(back(req, `/redeem?q=${encodeURIComponent(req.body.q || "")}`, msg));
});

router.post(`${B}/redeem/give-coupon`, async (req, res) => {
  const b = req.business;
  const customer = await findCustomer(b, req.body.q);
  const reward = await db.one("SELECT * FROM rewards WHERE id=$1 AND business_id=$2 AND type='fixed_discount'", [int(req.body.reward_id), b.id]);
  if (!customer || !reward) return res.redirect(back(req, "/redeem", "Something went wrong.", true));
  await issueFixed(b, customer.id, reward);
  res.redirect(back(req, `/redeem?q=${encodeURIComponent(req.body.q)}`, "Coupon given."));
});

function issueFixed(b, userId, reward) {
  const c = reward.config || {};
  return loyalty.issueCoupon(db.query, b, userId, {
    title: reward.name,
    kind: c.kind === "percent" ? "percent" : "amount",
    value: num(c.value),
    source: "fixed_discount",
    validDays: int(c.valid_days, 30),
  });
}

// ---------- Products ----------
router.get(`${B}/products`, async (req, res) => {
  const products = await db.query("SELECT * FROM products WHERE business_id=$1 ORDER BY active DESC, name", [req.business.id]);
  res.render("biz/products", { title: "Products", products, edit: int(req.query.edit) });
});

router.post(`${B}/products`, manager, async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 120);
  if (name) {
    await db.query("INSERT INTO products (business_id, name, price, points) VALUES ($1,$2,$3,$4)", [
      req.business.id,
      name,
      clamp(num(req.body.price), 0, 10000000),
      clamp(int(req.body.points), 0, 1000000),
    ]);
  }
  res.redirect(back(req, "/products", "Saved."));
});

router.post(`${B}/products/:id`, manager, async (req, res) => {
  if (req.body._action === "delete") {
    await db.query("DELETE FROM products WHERE id=$1 AND business_id=$2", [int(req.params.id), req.business.id]);
  } else if (req.body._action === "toggle") {
    await db.query("UPDATE products SET active = NOT active WHERE id=$1 AND business_id=$2", [int(req.params.id), req.business.id]);
  } else {
    await db.query("UPDATE products SET name=$1, price=$2, points=$3 WHERE id=$4 AND business_id=$5", [
      String(req.body.name || "").trim().slice(0, 120) || "Product",
      clamp(num(req.body.price), 0, 10000000),
      clamp(int(req.body.points), 0, 1000000),
      int(req.params.id),
      req.business.id,
    ]);
  }
  res.redirect(back(req, "/products", "Saved."));
});

// ---------- Customers ----------
router.get(`${B}/customers`, async (req, res) => {
  const search = String(req.query.search || "").trim();
  const customers = await db.query(
    `SELECT u.id, u.email, u.name, u.public_code, c.*,
       (SELECT COALESCE(SUM(remaining),0)::int FROM point_lots l WHERE l.business_id=c.business_id AND l.user_id=u.id AND l.remaining>0 AND (l.expires_at IS NULL OR l.expires_at>NOW())) AS balance
     FROM customers c JOIN users u ON u.id=c.user_id
     WHERE c.business_id=$1 AND ($2 = '' OR u.email ILIKE '%' || $2 || '%' OR u.name ILIKE '%' || $2 || '%')
     ORDER BY c.last_visit_at DESC NULLS LAST, c.joined_at DESC LIMIT 300`,
    [req.business.id, search]
  );
  res.render("biz/customers", { title: "Customers", customers, search });
});

router.post(`${B}/customers/points`, manager, async (req, res) => {
  const addr = normEmail(req.body.email);
  const pts = clamp(int(req.body.points), 0, 1000000);
  if (!isEmail(addr) || pts <= 0) return res.redirect(back(req, "/customers", "Please enter a valid email address.", true));
  const user = await loyalty.findOrCreateUser(addr);
  await db.tx(async (q) => {
    await loyalty.ensureCustomer(q, req.business, user.id);
    await loyalty.addPoints(q, req.business, user.id, pts, "manual");
  });
  res.redirect(back(req, "/customers", "Saved."));
});

// ---------- Reward modules ----------
const REWARD_TYPES = ["stamp", "cashback", "spend_reward", "onboarding", "fixed_discount"];

router.get(`${B}/rewards`, async (req, res) => {
  const rewards = await db.query("SELECT * FROM rewards WHERE business_id=$1 ORDER BY active DESC, id", [req.business.id]);
  const products = await db.query("SELECT id, name FROM products WHERE business_id=$1 ORDER BY name", [req.business.id]);
  res.render("biz/rewards", { title: "Reward modules", rewards, products, types: REWARD_TYPES });
});

function rewardConfig(type, body) {
  switch (type) {
    case "stamp":
      return {
        stamps_required: clamp(int(body.stamps_required, 10), 1, 1000),
        reward_title: String(body.reward_title || "").slice(0, 120),
        product_id: int(body.product_id) || null,
        valid_days: clamp(int(body.valid_days, 90), 1, 3650),
      };
    case "cashback":
      return { percent: clamp(num(body.percent, 5), 0, 100) };
    case "spend_reward":
      return {
        threshold: clamp(num(body.threshold, 500), 1, 10000000),
        reward_amount: clamp(num(body.reward_amount, 50), 0, 10000000),
        valid_days: clamp(int(body.valid_days, 90), 1, 3650),
      };
    case "onboarding": {
      const bt = ["points", "amount", "percent", "item"].includes(body.bonus_type) ? body.bonus_type : "points";
      return {
        bonus_type: bt,
        value: clamp(num(body.value), 0, bt === "percent" ? 100 : 10000000),
        title: String(body.title || "").slice(0, 120),
        valid_days: clamp(int(body.valid_days, 30), 1, 3650),
      };
    }
    case "fixed_discount": {
      const kind = body.kind === "percent" ? "percent" : "amount";
      return {
        kind,
        value: clamp(num(body.value), 0, kind === "percent" ? 100 : 10000000),
        valid_days: clamp(int(body.valid_days, 30), 1, 3650),
      };
    }
  }
  return {};
}

router.post(`${B}/rewards`, manager, async (req, res) => {
  const type = REWARD_TYPES.includes(req.body.type) ? req.body.type : null;
  const name = String(req.body.name || "").trim().slice(0, 120);
  if (type && name)
    await db.query("INSERT INTO rewards (business_id, type, name, config) VALUES ($1,$2,$3,$4)", [req.business.id, type, name, JSON.stringify(rewardConfig(type, req.body))]);
  res.redirect(back(req, "/rewards", "Saved."));
});

router.post(`${B}/rewards/:id`, manager, async (req, res) => {
  const b = req.business;
  const id = int(req.params.id);
  if (req.body._action === "delete") await db.query("DELETE FROM rewards WHERE id=$1 AND business_id=$2", [id, b.id]);
  else if (req.body._action === "toggle") await db.query("UPDATE rewards SET active = NOT active WHERE id=$1 AND business_id=$2", [id, b.id]);
  else if (req.body._action === "give_all") {
    const reward = await db.one("SELECT * FROM rewards WHERE id=$1 AND business_id=$2 AND type='fixed_discount'", [id, b.id]);
    if (reward) {
      const custs = await db.query("SELECT user_id FROM customers WHERE business_id=$1", [b.id]);
      for (const c of custs) await issueFixed(b, c.user_id, reward);
      return res.redirect(back(req, "/rewards", res.locals.t("Gave the coupon to {n} customers.", { n: custs.length })));
    }
  }
  res.redirect(back(req, "/rewards", "Saved."));
});

// ---------- Coupons: birthday + holiday ----------
router.get(`${B}/coupons`, manager, async (req, res) => {
  const coupons = await db.query(
    "SELECT c.*, u.email FROM coupons c JOIN users u ON u.id=c.user_id WHERE c.business_id=$1 ORDER BY c.created_at DESC LIMIT 200",
    [req.business.id]
  );
  res.render("biz/coupons", { title: "Coupons", coupons });
});

router.post(`${B}/coupons/birthday`, manager, async (req, res) => {
  const kind = req.body.birthday_coupon_kind === "amount" ? "amount" : "percent";
  await db.query(
    "UPDATE businesses SET birthday_enabled=$1, birthday_coupon_kind=$2, birthday_coupon_value=$3, birthday_coupon_days=$4, birthday_message=$5 WHERE id=$6",
    [
      req.body.birthday_enabled === "on",
      kind,
      clamp(num(req.body.birthday_coupon_value), 0, kind === "percent" ? 100 : 10000000),
      clamp(int(req.body.birthday_coupon_days, 14), 1, 3650),
      String(req.body.birthday_message || "").slice(0, 2000) || null,
      req.business.id,
    ]
  );
  res.redirect(back(req, "/coupons", "Saved."));
});

router.post(`${B}/coupons/holiday`, manager, async (req, res) => {
  const b = req.business;
  const title = String(req.body.title || "").trim().slice(0, 120);
  if (!title) return res.redirect(back(req, "/coupons", "Something went wrong.", true));
  const kind = req.body.kind === "amount" ? "amount" : "percent";
  const value = clamp(num(req.body.value), 0, kind === "percent" ? 100 : 10000000);
  const validDays = clamp(int(req.body.valid_days, 7), 1, 3650);
  const custs = await db.query("SELECT u.id, u.email, u.name, c.marketing_opt_in FROM customers c JOIN users u ON u.id=c.user_id WHERE c.business_id=$1", [b.id]);
  for (const c of custs) {
    await loyalty.issueCoupon(db.query, b, c.id, { title, kind, value, source: "holiday", validDays });
    if (c.marketing_opt_in && req.body.message) {
      const body = fill(req.body.message, { name: c.name || c.email.split("@")[0], business: b.name, coupon: title });
      email.send({ to: c.email, subject: title, body, button: "View my coupon", url: `${process.env.APP_URL}/wallet`, fromName: b.name });
    }
  }
  await db.query("INSERT INTO campaigns (business_id, kind, subject, body, sent_count, created_by) VALUES ($1,'holiday',$2,$3,$4,$5)", [
    b.id,
    title,
    req.body.message || "",
    custs.length,
    req.user.id,
  ]);
  res.redirect(back(req, "/coupons", res.locals.t("Sent to {n} customers.", { n: custs.length })));
});

// ---------- Marketing ----------
router.get(`${B}/marketing`, manager, async (req, res) => {
  const [{ n }] = await db.query("SELECT COUNT(*)::int AS n FROM customers WHERE business_id=$1 AND marketing_opt_in", [req.business.id]);
  const campaigns = await db.query("SELECT * FROM campaigns WHERE business_id=$1 ORDER BY created_at DESC LIMIT 50", [req.business.id]);
  res.render("biz/marketing", { title: "Marketing", optedIn: n, campaigns });
});

router.post(`${B}/marketing`, manager, async (req, res) => {
  const b = req.business;
  const subject = String(req.body.subject || "").trim().slice(0, 200);
  const body = String(req.body.body || "").trim().slice(0, 10000);
  if (!subject || !body) return res.redirect(back(req, "/marketing", "Something went wrong.", true));
  const list = await db.query(
    `SELECT u.id, u.email, u.name FROM customers c JOIN users u ON u.id=c.user_id WHERE c.business_id=$1 AND c.marketing_opt_in`,
    [b.id]
  );
  let sent = 0;
  for (const u of list) {
    const points = await loyalty.balance(b.id, u.id);
    const vars = { name: u.name || u.email.split("@")[0], business: b.name, points };
    const r = await email.send({ to: u.email, subject: fill(subject, vars), body: fill(body, vars), button: res.locals.t("View my rewards"), url: `${process.env.APP_URL}/wallet`, fromName: b.name, footer: `You get this because you joined ${b.name} rewards. Turn it off in your Perkline wallet.` });
    if (r.sent) sent++;
  }
  await db.query("INSERT INTO campaigns (business_id, kind, subject, body, sent_count, created_by) VALUES ($1,'marketing',$2,$3,$4,$5)", [
    b.id,
    subject,
    body,
    email.configured() ? sent : list.length,
    req.user.id,
  ]);
  res.redirect(back(req, "/marketing", res.locals.t("Sent to {n} customers.", { n: list.length })));
});

// ---------- Store listing ----------
router.get(`${B}/location`, async (req, res) => {
  res.render("biz/location", { title: "Store listing" });
});

router.post(`${B}/location`, manager, async (req, res) => {
  const bd = req.body;
  await db.query(
    `UPDATE businesses SET description=$1, address=$2, phone=$3, hours=$4, map_url=$5, website=$6, is_listed=$7 WHERE id=$8`,
    [
      String(bd.description || "").slice(0, 1000) || null,
      String(bd.address || "").slice(0, 300) || null,
      String(bd.phone || "").slice(0, 40) || null,
      String(bd.hours || "").slice(0, 300) || null,
      security.safeHttpUrl(bd.map_url),
      security.safeHttpUrl(bd.website),
      bd.is_listed === "on",
      req.business.id,
    ]
  );
  res.redirect(back(req, "/location", "Saved."));
});

// ---------- Promo materials ----------
router.get(`${B}/promo-materials`, async (req, res) => {
  const joinUrl = `${process.env.APP_URL}/join/${req.business.slug}`;
  res.render("biz/promo", { title: "Promo materials", joinUrl, joinQr: await qr(joinUrl, 520) });
});

// ---------- Settings ----------
router.get(`${B}/settings`, manager, (req, res) => res.render("biz/settings", { title: "Settings", currencies: CURRENCIES }));

router.post(`${B}/settings`, manager, async (req, res) => {
  const bd = req.body;
  await db.query(
    `UPDATE businesses SET name=$1, description=$2, address=$3, phone=$4, currency=$5, earn_mode=$6, points_per_currency=$7,
       point_value=$8, min_redeem_points=$9, expiry_days=$10, reminder_enabled=$11, reminder_days_before=$12,
       reminder_subject=$13, reminder_message=$14 WHERE id=$15`,
    [
      String(bd.name || "").trim().slice(0, 120) || req.business.name,
      String(bd.description || "").slice(0, 1000) || null,
      String(bd.address || "").slice(0, 300) || null,
      String(bd.phone || "").slice(0, 40) || null,
      CURRENCIES.includes(bd.currency) ? bd.currency : "TRY",
      ["product", "spend", "none"].includes(bd.earn_mode) ? bd.earn_mode : "product",
      Math.max(0, num(bd.points_per_currency, 1)),
      Math.max(0, num(bd.point_value, 0.1)),
      Math.max(0, int(bd.min_redeem_points, 0)),
      Math.max(0, int(bd.expiry_days, 0)),
      bd.reminder_enabled === "on",
      Math.max(1, int(bd.reminder_days_before, 14)),
      String(bd.reminder_subject || "").slice(0, 200) || null,
      String(bd.reminder_message || "").slice(0, 3000) || null,
      req.business.id,
    ]
  );
  res.redirect(back(req, "/settings", "Saved."));
});

// ---------- Team ----------
router.get(`${B}/team`, owner, async (req, res) => {
  const team = await db.query("SELECT u.id, u.email, u.name, m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=$1 ORDER BY m.role, u.email", [
    req.business.id,
  ]);
  res.render("biz/team", { title: "Team", team });
});

router.post(`${B}/team`, owner, async (req, res) => {
  const addr = normEmail(req.body.email);
  const role = ["owner", "manager", "staff"].includes(req.body.role) ? req.body.role : "staff";
  if (!isEmail(addr)) return res.redirect(back(req, "/team", "Please enter a valid email address.", true));
  const user = await loyalty.findOrCreateUser(addr);
  await db.query("INSERT INTO memberships (business_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (business_id, user_id) DO UPDATE SET role=EXCLUDED.role", [
    req.business.id,
    user.id,
    role,
  ]);
  email.send({
    to: addr,
    subject: `You were added to ${req.business.name} on Perkline`,
    body: `You now have ${role} access to ${req.business.name}. Sign in with this email address to open the business panel.`,
    button: "Sign in",
    url: `${process.env.APP_URL}/login?email=${encodeURIComponent(addr)}`,
  });
  res.redirect(back(req, "/team", "Saved."));
});

router.post(`${B}/team/:uid`, owner, async (req, res) => {
  const uid = int(req.params.uid);
  if (req.body._action === "remove" && uid !== req.user.id) {
    await db.query("DELETE FROM memberships WHERE business_id=$1 AND user_id=$2", [req.business.id, uid]);
  } else if (["owner", "manager", "staff"].includes(req.body.role) && uid !== req.user.id) {
    await db.query("UPDATE memberships SET role=$1 WHERE business_id=$2 AND user_id=$3", [req.body.role, req.business.id, uid]);
  }
  res.redirect(back(req, "/team", "Saved."));
});

module.exports = router;
