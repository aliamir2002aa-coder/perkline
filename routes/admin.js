// Platform admin: create businesses, assign owners, manage admins, demo loader, backup & restore
const express = require("express");
const db = require("../db");
const auth = require("../lib/auth");
const email = require("../lib/email");
const loyalty = require("../lib/loyalty");
const security = require("../lib/security");
const { getLandingSettings, sanitizeDigits } = require("../lib/landing");
const { slugify, isEmail, normEmail, CURRENCIES, int, num } = require("../lib/util");

const router = express.Router();
router.use("/admin", auth.requireAdmin);

const BACKUP_TABLES = [
  "settings",
  "users",
  "businesses",
  "memberships",
  "products",
  "customers",
  "sales",
  "point_lots",
  "redemptions",
  "rewards",
  "reward_progress",
  "coupons",
  "campaigns",
];
const SERIAL_TABLES = ["users", "businesses", "products", "sales", "point_lots", "redemptions", "rewards", "coupons", "campaigns"];

router.get("/admin", async (req, res) => {
  const [totals] = await db.query(
    `SELECT (SELECT COUNT(*)::int FROM businesses) AS businesses,
            (SELECT COUNT(*)::int FROM users) AS users,
            (SELECT COUNT(*)::int FROM sales WHERE status='claimed') AS sales,
            (SELECT COALESCE(SUM(points),0)::int FROM point_lots) AS points`
  );
  const businesses = await db.query(
    `SELECT b.*, (SELECT COUNT(*)::int FROM customers c WHERE c.business_id=b.id) AS customers,
       (SELECT string_agg(u.email, ', ') FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.business_id=b.id AND m.role='owner') AS owners
     FROM businesses b ORDER BY b.created_at DESC`
  );
  const users = await db.query(
    `SELECT u.*,
       (SELECT string_agg(b.name || ' (' || m.role || ')', ', ')
          FROM memberships m JOIN businesses b ON b.id=m.business_id WHERE m.user_id=u.id) AS biz_roles
     FROM users u ORDER BY u.created_at DESC LIMIT 200`
  );
  const emailSettings = await email.getSettings();
  const landing = await getLandingSettings();
  let securityEvents = [];
  try {
    securityEvents = await db.query("SELECT * FROM security_events ORDER BY created_at DESC LIMIT 20");
  } catch {
    securityEvents = [];
  }
  res.render("admin", { title: "Admin", totals, businesses, users, currencies: CURRENCIES, emailSettings, landing, securityEvents });
});

router.post("/admin/landing", async (req, res) => {
  const currency = CURRENCIES.includes(req.body.plan_currency) ? req.body.plan_currency : "TRY";
  const pairs = [
    ["whatsapp_number", sanitizeDigits(req.body.whatsapp_number)],
    ["plan_monthly", String(Math.max(0, Math.min(1000000, num(req.body.plan_monthly, 499))))],
    ["plan_yearly", String(Math.max(0, Math.min(10000000, num(req.body.plan_yearly, 4990))))],
    ["plan_currency", currency],
    ["plan_trial_days", String(Math.max(0, Math.min(365, int(req.body.plan_trial_days, 14))))],
    ["contact_email", String(req.body.contact_email || "").trim().slice(0, 120)],
  ];
  for (const [k, v] of pairs) {
    if (v !== "") await db.query("INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [k, v]);
    else await db.query("DELETE FROM settings WHERE key=$1", [k]);
  }
  res.redirect("/admin?ok=Saved.");
});

router.post("/admin/assign-role", async (req, res) => {
  const addr = normEmail(req.body.email);
  const bizId = int(req.body.business_id);
  const role = ["owner", "manager", "staff"].includes(req.body.role) ? req.body.role : "staff";
  const biz = await db.one("SELECT * FROM businesses WHERE id=$1", [bizId]);
  if (!isEmail(addr) || !biz) return res.redirect("/admin?err=Something+went+wrong.");
  const targetUser = await loyalty.findOrCreateUser(addr);
  await db.query(
    "INSERT INTO memberships (business_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (business_id, user_id) DO UPDATE SET role=EXCLUDED.role",
    [biz.id, targetUser.id, role]
  );
  email.send({
    to: addr,
    subject: `You were granted ${role} access to ${biz.name} on Perkline`,
    body: `You now have ${role} access to ${biz.name} on Perkline. Sign in with your email to open the business control panel.`,
    button: "Sign in",
    url: `${process.env.APP_URL}/login?email=${encodeURIComponent(addr)}`,
  });
  res.redirect("/admin?ok=Saved.");
});

router.post("/admin/email", async (req, res) => {
  const urlVal = String(req.body.gmail_webhook_url || "").trim();
  const safeWebhook = urlVal ? security.safeHttpUrl(urlVal) : "";
  if (urlVal && !safeWebhook) return res.redirect("/admin?err=Something+went+wrong.");
  const pairs = [
    ["gmail_webhook_url", safeWebhook],
    ["mail_from", String(req.body.mail_from || "").trim()],
  ];
  for (const [k, v] of pairs) {
    if (v) await db.query("INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [k, v]);
    else await db.query("DELETE FROM settings WHERE key=$1", [k]);
  }
  // Only update Brevo API key if a new value is provided; never wipe it accidentally via blank masked input.
  const newBrevo = String(req.body.brevo_api_key || "").trim();
  if (req.body.clear_brevo_key === "on") {
    await db.query("DELETE FROM settings WHERE key='brevo_api_key'");
  } else if (newBrevo) {
    await db.query("INSERT INTO settings (key, value) VALUES ('brevo_api_key',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [newBrevo]);
  }
  // Preserve existing webhook secret if already configured so live Apps Script keeps working.
  const existingSecret = await db.one("SELECT value FROM settings WHERE key='gmail_webhook_secret'");
  if (!existingSecret || !existingSecret.value) {
    const s = await email.getSettings();
    await db.query("INSERT INTO settings (key, value) VALUES ('gmail_webhook_secret',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [s.gmailWebhookSecret]);
  }
  email.clearSettingsCache();
  if (req.body._test === "1") {
    const r = await email.send({
      to: req.user.email,
      subject: "Perkline HTTPS Email Test",
      title: "HTTPS Email Works!",
      body: "Your Perkline app on Render is now sending emails over HTTPS (Port 443).",
      button: "Open Admin",
      url: `${process.env.APP_URL}/admin`,
    });
    if (!r.sent) return res.redirect(`/admin?err=${encodeURIComponent(r.error || "Email failed")}`);
    return res.redirect("/admin?ok=Test+email+sent!");
  }
  res.redirect("/admin?ok=Saved.");
});

async function uniqueSlug(baseName) {
  let slug = slugify(baseName);
  for (let i = 2; await db.one("SELECT 1 AS x FROM businesses WHERE slug=$1", [slug]); i++) slug = `${slugify(baseName)}-${i}`;
  return slug;
}

router.post("/admin/businesses", async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 120);
  const ownerEmail = normEmail(req.body.owner_email);
  if (!name) return res.redirect("/admin?err=Something+went+wrong.");
  const slug = await uniqueSlug(name);
  const currency = CURRENCIES.includes(req.body.currency) ? req.body.currency : "TRY";
  const b = await db.one("INSERT INTO businesses (slug, name, currency, earn_mode) VALUES ($1,$2,$3,$4) RETURNING *", [
    slug,
    name,
    currency,
    ["product", "spend", "none"].includes(req.body.earn_mode) ? req.body.earn_mode : "product",
  ]);
  if (isEmail(ownerEmail)) {
    const owner = await loyalty.findOrCreateUser(ownerEmail);
    await db.query("INSERT INTO memberships (business_id, user_id, role) VALUES ($1,$2,'owner') ON CONFLICT DO NOTHING", [b.id, owner.id]);
    email.send({
      to: ownerEmail,
      subject: `Your business ${name} is ready on Perkline`,
      body: `You are now the owner of ${name} on Perkline. Sign in with this email to open your business control panel.`,
      button: "Open my panel",
      url: `${process.env.APP_URL}/login?email=${encodeURIComponent(ownerEmail)}`,
    });
  }
  res.redirect("/admin?ok=Business+created.");
});

// 1-click sample businesses loader
router.post("/admin/demo", async (req, res) => {
  const gymSlug = await uniqueSlug("m gym");
  const gym = await db.one(
    `INSERT INTO businesses (slug, name, description, address, hours, currency, earn_mode, point_value, min_redeem_points, is_listed)
     VALUES ($1,'m gym','Strength, cardio & personal training with loyalty rewards.','Kadıköy, İstanbul','Mon–Sun 07:00–23:00','TRY','product',1,100,TRUE) RETURNING *`,
    [gymSlug]
  );
  await db.query("INSERT INTO memberships (business_id, user_id, role) VALUES ($1,$2,'owner') ON CONFLICT DO NOTHING", [gym.id, req.user.id]);
  await db.query("INSERT INTO products (business_id, name, price, points) VALUES ($1,'Monthly membership',3000,150),($1,'Protein shake',120,15)", [gym.id]);
  await db.query("INSERT INTO rewards (business_id, type, name, config) VALUES ($1,'stamp','3000 TL REWARD',$2)", [
    gym.id,
    JSON.stringify({ stamps_required: 6, reward_title: "1 AY FREE", product_id: null, valid_days: 90 }),
  ]);

  const barberSlug = await uniqueSlug("Öztaş Barber Shop");
  const barber = await db.one(
    `INSERT INTO businesses (slug, name, description, address, hours, currency, earn_mode, point_value, min_redeem_points, is_listed)
     VALUES ($1,'Öztaş Barber Shop','Classic cuts, hot towel shave & stamp rewards.','Beşiktaş, İstanbul','Mon–Sat 09:30–21:30','TRY','product',0.5,50,TRUE) RETURNING *`,
    [barberSlug]
  );
  await db.query("INSERT INTO memberships (business_id, user_id, role) VALUES ($1,$2,'owner') ON CONFLICT DO NOTHING", [barber.id, req.user.id]);
  const [haircut] = await db.query("INSERT INTO products (business_id, name, price, points) VALUES ($1,'Hair cut',300,25) RETURNING id", [barber.id]);
  await db.query("INSERT INTO products (business_id, name, price, points) VALUES ($1,'Beard trim (sakal)',150,15)", [barber.id]);
  await db.query("INSERT INTO rewards (business_id, type, name, config) VALUES ($1,'stamp','hair cut',$2),($1,'spend_reward','sakal',$3),($1,'onboarding','Welcome bonus',$4)", [
    barber.id,
    JSON.stringify({ stamps_required: 5, reward_title: "hair cut", product_id: haircut.id, valid_days: 90 }),
    JSON.stringify({ threshold: 500, reward_amount: 50, valid_days: 90 }),
    JSON.stringify({ bonus_type: "points", value: 10, title: "Welcome bonus", valid_days: 30 }),
  ]);
  res.redirect("/admin?ok=Sample+businesses+loaded.");
});

// 1-click full JSON backup download
router.get("/admin/backup", async (req, res) => {
  const tables = {};
  for (const tbl of BACKUP_TABLES) {
    tables[tbl] = await db.query(`SELECT * FROM ${tbl}`);
  }
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="perkline-backup-${stamp}.json"`);
  res.send(JSON.stringify({ perkline_backup: 1, exported_at: new Date().toISOString(), tables }, null, 2));
});

// Full JSON backup restore (strict size + prototype-pollution + schema checks)
router.post("/admin/restore", async (req, res) => {
  const raw = req.body.backup_json;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 5 * 1024 * 1024) {
    security.logEvent(req, "suspicious_input", "Invalid backup upload size or type");
    return res.redirect("/admin?err=Invalid+backup+file.");
  }
  let payload = null;
  try {
    payload = JSON.parse(raw, (key, value) => {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new Error("Forbidden key in JSON");
      }
      return value;
    });
  } catch {
    security.logEvent(req, "suspicious_input", "Rejected malformed or unsafe backup JSON");
    payload = null;
  }
  if (!payload || payload.perkline_backup !== 1 || !payload.tables || typeof payload.tables !== "object" || Array.isArray(payload.tables)) {
    return res.redirect("/admin?err=Invalid+backup+file.");
  }
  for (const tbl of BACKUP_TABLES) {
    if (payload.tables[tbl] !== undefined && !Array.isArray(payload.tables[tbl])) {
      return res.redirect("/admin?err=Invalid+backup+file.");
    }
  }
  const adminEmail = req.user.email;
  try {
    await db.tx(async (q) => {
      const colRows = await q(
        `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema='public' AND table_name = ANY($1::text[])`,
        [BACKUP_TABLES]
      );
      const schemaMap = {};
      for (const r of colRows) {
        if (!schemaMap[r.table_name]) schemaMap[r.table_name] = {};
        schemaMap[r.table_name][r.column_name] = r.data_type;
      }
      for (const tbl of [...BACKUP_TABLES].reverse()) {
        await q(`DELETE FROM ${tbl}`);
      }
      for (const tbl of BACKUP_TABLES) {
        const rows = Array.isArray(payload.tables[tbl]) ? payload.tables[tbl] : [];
        const allowed = schemaMap[tbl] || {};
        for (const row of rows) {
          const cols = Object.keys(row).filter((c) => Object.prototype.hasOwnProperty.call(allowed, c));
          if (!cols.length) continue;
          const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(",");
          const vals = cols.map((c) => {
            const v = row[c];
            if (v !== null && typeof v === "object" && allowed[c] === "jsonb") return JSON.stringify(v);
            return v;
          });
          await q(`INSERT INTO ${tbl} (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${placeholders})`, vals);
        }
      }
      for (const tbl of SERIAL_TABLES) {
        await q(`SELECT setval(pg_get_serial_sequence('${tbl}','id'), COALESCE((SELECT MAX(id) FROM ${tbl}), 1), (SELECT COUNT(*) > 0 FROM ${tbl}))`);
      }
    });
    let restoredAdmin = await db.one("SELECT * FROM users WHERE email=$1", [adminEmail]);
    if (!restoredAdmin) {
      restoredAdmin = await loyalty.findOrCreateUser(adminEmail);
    }
    if (!restoredAdmin.is_admin) await db.query("UPDATE users SET is_admin=TRUE WHERE id=$1", [restoredAdmin.id]);
    await auth.createSession(res, restoredAdmin.id);
    res.redirect("/admin?ok=Backup+restored.");
  } catch (err) {
    console.error("[restore] failed:", err);
    res.redirect("/admin?err=Invalid+backup+file.");
  }
});

router.post("/admin/businesses/:id/delete", async (req, res) => {
  await db.query("DELETE FROM businesses WHERE id=$1", [int(req.params.id)]);
  res.redirect("/admin?ok=Saved.");
});

router.post("/admin/users/:id/admin", async (req, res) => {
  const id = int(req.params.id);
  if (id !== req.user.id) await db.query("UPDATE users SET is_admin = NOT is_admin WHERE id=$1", [id]);
  res.redirect("/admin?ok=Saved.");
});

module.exports = router;
