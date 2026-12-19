// Background jobs: points-expiry reminders and birthday coupons.
// Runs every hour while the server is awake. On Render's free plan the server sleeps
// when idle, so also point a free cron service (e.g. cron-job.org) at
// GET /cron/run?key=CRON_SECRET once a day to be sure jobs always run.
const db = require("../db");
const email = require("./email");
const { issueCoupon } = require("./loyalty");
const { money, fmtDate, fill } = require("./util");
const { translator } = require("./i18n");

const appUrl = () => (process.env.APP_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");

async function sendExpiryReminders() {
  let sent = 0;
  const businesses = await db.query("SELECT * FROM businesses WHERE reminder_enabled AND expiry_days > 0");
  for (const b of businesses) {
    const days = Math.max(1, b.reminder_days_before || 14);
    // Lots expiring within the reminder window that we have not reminded about yet
    const rows = await db.query(
      `SELECT l.user_id, SUM(l.remaining)::int AS points, MIN(l.expires_at) AS expires_at, u.email, u.name, u.lang
       FROM point_lots l JOIN users u ON u.id = l.user_id
       WHERE l.business_id=$1 AND l.remaining > 0 AND NOT l.reminded
         AND l.expires_at > NOW() AND l.expires_at <= NOW() + ($2 || ' days')::interval
       GROUP BY l.user_id, u.email, u.name, u.lang`,
      [b.id, String(days)]
    );
    for (const r of rows) {
      const t = translator(r.lang);
      const vars = { name: r.name || r.email.split("@")[0], business: b.name, points: r.points, date: fmtDate(r.expires_at, r.lang) };
      const subject = fill(b.reminder_subject || "Your {points} points at {business} expire soon", vars);
      const body = fill(
        b.reminder_message ||
          "Hi {name},\n\nYou have {points} points at {business} that expire on {date}. Visit us before then to use them as a discount!",
        vars
      );
      await email.send({ to: r.email, subject, title: subject, body, button: t("View my rewards"), url: `${appUrl()}/wallet`, fromName: b.name });
      await db.query(
        `UPDATE point_lots SET reminded=TRUE WHERE business_id=$1 AND user_id=$2 AND remaining>0 AND NOT reminded
         AND expires_at <= NOW() + ($3 || ' days')::interval`,
        [b.id, r.user_id, String(days)]
      );
      sent++;
    }
  }
  return sent;
}

async function sendBirthdayCoupons() {
  let sent = 0;
  const year = new Date().getFullYear();
  const rows = await db.query(
    `SELECT b.*, u.id AS uid, u.email, u.name AS uname, u.lang
     FROM customers c
     JOIN businesses b ON b.id = c.business_id
     JOIN users u ON u.id = c.user_id
     WHERE b.birthday_enabled AND u.birthday IS NOT NULL
       AND EXTRACT(MONTH FROM u.birthday) = EXTRACT(MONTH FROM NOW())
       AND EXTRACT(DAY FROM u.birthday) = EXTRACT(DAY FROM NOW())
       AND (c.last_birthday_year IS NULL OR c.last_birthday_year < $1)`,
    [year]
  );
  for (const r of rows) {
    const business = { ...r, id: r.id };
    const value = Number(r.birthday_coupon_value || 0);
    const label = r.birthday_coupon_kind === "percent" ? `${value}%` : money(value, r.currency, r.lang);
    const coupon = await issueCoupon(db.query.bind(db), business, r.uid, {
      title: `🎂 Birthday gift: ${label} off`,
      kind: r.birthday_coupon_kind === "percent" ? "percent" : "amount",
      value,
      source: "birthday",
      validDays: r.birthday_coupon_days || 14,
    });
    await db.query("UPDATE customers SET last_birthday_year=$1 WHERE business_id=$2 AND user_id=$3", [year, r.id, r.uid]);
    const vars = { name: r.uname || r.email.split("@")[0], business: r.name, coupon: coupon.title, code: coupon.code };
    const body = fill(
      r.birthday_message || "Happy birthday {name}! 🎉\n\n{business} has a gift for you: {coupon}. Show your Perkline card at the counter to use it.",
      vars
    );
    await email.send({ to: r.email, subject: `Happy birthday from ${r.name}!`, body, button: "View my gift", url: `${appUrl()}/wallet`, fromName: r.name });
    sent++;
  }
  return sent;
}

async function runAll() {
  try {
    const reminders = await sendExpiryReminders();
    const birthdays = await sendBirthdayCoupons();
    await db.query("DELETE FROM login_tokens WHERE expires_at < NOW() - INTERVAL '1 day'");
    await db.query("DELETE FROM sessions WHERE expires_at < NOW()");
    if (reminders || birthdays) console.log(`[jobs] reminders=${reminders} birthdays=${birthdays}`);
    return { reminders, birthdays };
  } catch (err) {
    console.error("[jobs] error", err);
    return { error: err.message };
  }
}

function start() {
  setTimeout(runAll, 15000);
  setInterval(runAll, 60 * 60 * 1000);
}

module.exports = { start, runAll };
