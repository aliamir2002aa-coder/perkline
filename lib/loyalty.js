// Core loyalty logic: customers, points, claiming sales, redeeming, rewards and coupons.
const db = require("../db");
const { token, shortCode, int, num } = require("./util");

const plainQuery = (sql, params) => db.query(sql, params);

async function findOrCreateUser(email, q = plainQuery) {
  const existing = (await q("SELECT * FROM users WHERE email = $1", [email]))[0];
  if (existing) return existing;
  const adminEmails = (process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const rows = await q(
    "INSERT INTO users (email, public_code, is_admin) VALUES ($1, $2, $3) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING *",
    [email, shortCode(10), adminEmails.includes(email)]
  );
  return rows[0];
}

function expiryDate(business) {
  const days = int(business.expiry_days, 0);
  return days > 0 ? new Date(Date.now() + days * 86400000) : null;
}

async function addPoints(q, business, userId, points, source, saleId = null) {
  points = Math.round(points);
  if (points <= 0) return 0;
  await q(
    "INSERT INTO point_lots (business_id, user_id, points, remaining, source, sale_id, expires_at) VALUES ($1,$2,$3,$3,$4,$5,$6)",
    [business.id, userId, points, source, saleId, expiryDate(business)]
  );
  return points;
}

async function issueCoupon(q, business, userId, { title, kind = "amount", value = 0, source = "manual", validDays = 30 }) {
  const validUntil = int(validDays, 0) > 0 ? new Date(Date.now() + int(validDays) * 86400000) : null;
  const rows = await q(
    "INSERT INTO coupons (business_id, user_id, code, title, kind, value, source, valid_until) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",
    [business.id, userId, shortCode(8), title, kind, num(value), source, validUntil]
  );
  return rows[0];
}

// Make sure the user is a customer of the business. Gives onboarding rewards to new customers.
async function ensureCustomer(q, business, userId, { marketing = true } = {}) {
  const existing = (await q("SELECT * FROM customers WHERE business_id=$1 AND user_id=$2", [business.id, userId]))[0];
  if (existing) return { isNew: false, gifts: [] };
  await q("INSERT INTO customers (business_id, user_id, marketing_opt_in) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [
    business.id,
    userId,
    marketing,
  ]);
  const gifts = [];
  const promos = await q("SELECT * FROM rewards WHERE business_id=$1 AND type='onboarding' AND active", [business.id]);
  for (const r of promos) {
    const c = r.config || {};
    if (c.bonus_type === "points") {
      const p = await addPoints(q, business, userId, int(c.value), "onboarding");
      if (p) gifts.push({ type: "points", value: p, title: r.name });
    } else {
      const coupon = await issueCoupon(q, business, userId, {
        title: c.title || r.name,
        kind: c.bonus_type === "percent" ? "percent" : c.bonus_type === "item" ? "item" : "amount",
        value: num(c.value),
        source: "onboarding",
        validDays: int(c.valid_days, 30),
      });
      gifts.push({ type: "coupon", coupon, title: r.name });
    }
  }
  return { isNew: true, gifts };
}

// Apply stamp cards, spend rewards and cashback after a purchase.
async function applyPurchaseRewards(q, business, userId, sale) {
  const results = [];
  const rewards = await q("SELECT * FROM rewards WHERE business_id=$1 AND active AND type IN ('stamp','spend_reward','cashback')", [
    business.id,
  ]);
  const items = Array.isArray(sale.items) ? sale.items : [];
  for (const r of rewards) {
    const c = r.config || {};
    if (r.type === "cashback") {
      const pct = num(c.percent);
      const pv = num(business.point_value, 0) || 1;
      const pts = Math.floor((num(sale.amount) * pct) / 100 / pv);
      const added = await addPoints(q, business, userId, pts, "cashback", sale.id);
      if (added) results.push({ type: "cashback", points: added, name: r.name });
      continue;
    }
    let add = 0;
    let target = 0;
    if (r.type === "stamp") {
      target = Math.max(1, int(c.stamps_required, 10));
      if (c.product_id) {
        add = items.filter((i) => int(i.product_id) === int(c.product_id)).reduce((s, i) => s + int(i.qty, 1), 0);
      } else add = 1;
    } else if (r.type === "spend_reward") {
      target = Math.max(1, num(c.threshold, 100));
      add = num(sale.amount);
    }
    if (add <= 0) continue;
    const row = (
      await q(
        `INSERT INTO reward_progress (reward_id, user_id, progress) VALUES ($1,$2,$3)
         ON CONFLICT (reward_id, user_id) DO UPDATE SET progress = reward_progress.progress + EXCLUDED.progress RETURNING progress`,
        [r.id, userId, add]
      )
    )[0];
    let progress = num(row.progress);
    let earned = 0;
    while (progress >= target) {
      progress -= target;
      earned++;
      if (r.type === "stamp") {
        await issueCoupon(q, business, userId, { title: c.reward_title || r.name, kind: "item", value: 0, source: "stamp", validDays: int(c.valid_days, 90) });
      } else {
        await issueCoupon(q, business, userId, { title: r.name, kind: "amount", value: num(c.reward_amount), source: "spend_reward", validDays: int(c.valid_days, 90) });
      }
    }
    if (earned) await q("UPDATE reward_progress SET progress=$1 WHERE reward_id=$2 AND user_id=$3", [progress, r.id, userId]);
    results.push({ type: r.type, name: r.name, added: add, earned });
  }
  return results;
}

async function createSale(business, staffId, { amount, points, items }) {
  const rows = await db.query(
    "INSERT INTO sales (token, business_id, created_by, amount, points, items) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",
    [token(16), business.id, staffId, num(amount), int(points), JSON.stringify(items || [])]
  );
  return rows[0];
}

// Claim a sale's points for a user. Safe against double claiming.
async function claimSale(saleToken, userId, { marketing = true } = {}) {
  return db.tx(async (q) => {
    const sale = (await q("SELECT * FROM sales WHERE token=$1 FOR UPDATE", [saleToken]))[0];
    if (!sale) return { ok: false, reason: "not_found" };
    if (sale.status === "claimed") return { ok: false, reason: sale.claimed_by === userId ? "already_yours" : "already_claimed", sale };
    if (sale.status !== "open") return { ok: false, reason: "cancelled", sale };
    const business = (await q("SELECT * FROM businesses WHERE id=$1", [sale.business_id]))[0];
    const { isNew, gifts } = await ensureCustomer(q, business, userId, { marketing });
    await q("UPDATE sales SET status='claimed', claimed_by=$1, claimed_at=NOW() WHERE id=$2", [userId, sale.id]);
    const points = await addPoints(q, business, userId, sale.points, "sale", sale.id);
    const rewards = await applyPurchaseRewards(q, business, userId, sale);
    await q(
      "UPDATE customers SET visits = visits + 1, total_spent = total_spent + $1, last_visit_at = NOW() WHERE business_id=$2 AND user_id=$3",
      [num(sale.amount), business.id, userId]
    );
    return { ok: true, sale, business, points, rewards, isNew, gifts };
  });
}

// Join a business without a purchase (quick registration QR)
async function joinBusiness(business, userId, { marketing = true } = {}) {
  return db.tx((q) => ensureCustomer(q, business, userId, { marketing }));
}

async function balance(businessId, userId) {
  const r = await db.one(
    "SELECT COALESCE(SUM(remaining),0)::int AS points FROM point_lots WHERE business_id=$1 AND user_id=$2 AND remaining>0 AND (expires_at IS NULL OR expires_at > NOW())",
    [businessId, userId]
  );
  return r ? r.points : 0;
}

// Convert points into a discount (FIFO: oldest / soonest-expiring points first)
async function redeemPoints(business, userId, staffId, points, note) {
  points = int(points);
  return db.tx(async (q) => {
    const min = int(business.min_redeem_points, 0);
    if (points <= 0) return { ok: false, reason: "invalid" };
    if (points < min) return { ok: false, reason: "below_min", min };
    const lots = await q(
      "SELECT * FROM point_lots WHERE business_id=$1 AND user_id=$2 AND remaining>0 AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY expires_at ASC NULLS LAST, id ASC FOR UPDATE",
      [business.id, userId]
    );
    const total = lots.reduce((s, l) => s + l.remaining, 0);
    if (total < points) return { ok: false, reason: "not_enough", balance: total };
    let left = points;
    for (const lot of lots) {
      if (left <= 0) break;
      const take = Math.min(lot.remaining, left);
      await q("UPDATE point_lots SET remaining = remaining - $1 WHERE id=$2", [take, lot.id]);
      left -= take;
    }
    const discount = Math.round(points * num(business.point_value) * 100) / 100;
    await q("INSERT INTO redemptions (business_id, user_id, staff_id, points, discount, note) VALUES ($1,$2,$3,$4,$5,$6)", [
      business.id,
      userId,
      staffId,
      points,
      discount,
      note || null,
    ]);
    return { ok: true, points, discount, balance: total - points };
  });
}

async function useCoupon(business, couponId, staffId, userId = null) {
  const params = [staffId, couponId, business.id];
  let userClause = "";
  if (userId) {
    params.push(userId);
    userClause = " AND user_id=$4";
  }
  const rows = await db.query(
    `UPDATE coupons SET used_at=NOW(), used_by_staff=$1 WHERE id=$2 AND business_id=$3${userClause} AND used_at IS NULL AND (valid_until IS NULL OR valid_until > NOW()) RETURNING *`,
    params
  );
  return rows[0] || null;
}

// Everything a customer (or staff) needs to see about one business card
async function customerSummary(business, userId) {
  const points = await balance(business.id, userId);
  const nextExpiry = await db.one(
    "SELECT MIN(expires_at) AS at FROM point_lots WHERE business_id=$1 AND user_id=$2 AND remaining>0 AND expires_at > NOW()",
    [business.id, userId]
  );
  const rewards = await db.query(
    `SELECT r.*, COALESCE(p.progress,0) AS progress FROM rewards r
     LEFT JOIN reward_progress p ON p.reward_id=r.id AND p.user_id=$2
     WHERE r.business_id=$1 AND r.active AND r.type IN ('stamp','spend_reward') ORDER BY r.id`,
    [business.id, userId]
  );
  const coupons = await db.query(
    "SELECT * FROM coupons WHERE business_id=$1 AND user_id=$2 AND used_at IS NULL AND (valid_until IS NULL OR valid_until > NOW()) ORDER BY valid_until ASC NULLS LAST",
    [business.id, userId]
  );
  const customer = await db.one("SELECT * FROM customers WHERE business_id=$1 AND user_id=$2", [business.id, userId]);
  return {
    points,
    value: Math.round(points * num(business.point_value) * 100) / 100,
    canRedeem: points >= int(business.min_redeem_points, 0),
    nextExpiry: nextExpiry && nextExpiry.at,
    rewards,
    coupons,
    customer,
  };
}

module.exports = {
  findOrCreateUser,
  addPoints,
  issueCoupon,
  ensureCustomer,
  createSale,
  claimSale,
  joinBusiness,
  balance,
  redeemPoints,
  useCoupon,
  customerSummary,
};
