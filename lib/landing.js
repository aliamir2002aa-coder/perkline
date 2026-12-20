// Editable landing page settings (WhatsApp number + single-plan pricing) stored in `settings` table.
const db = require("../db");
const { CURRENCIES, num, int } = require("./util");

const DEFAULTS = {
  whatsappNumber: "",
  planMonthly: 499,
  planYearly: 4990,
  planCurrency: "TRY",
  planTrialDays: 14,
  contactEmail: "",
};

const sanitizeDigits = (v) => String(v || "").replace(/\D+/g, "").slice(0, 20);

async function getLandingSettings() {
  const map = {};
  try {
    const rows = await db.query(
      "SELECT key, value FROM settings WHERE key IN ('whatsapp_number','plan_monthly','plan_yearly','plan_currency','plan_trial_days','contact_email')"
    );
    for (const r of rows) if (r.value !== null && r.value !== undefined) map[r.key] = r.value;
  } catch {
    // table may not exist yet on first init
  }
  const currency = CURRENCIES.includes(map.plan_currency) ? map.plan_currency : DEFAULTS.planCurrency;
  return {
    whatsappNumber: sanitizeDigits(map.whatsapp_number || process.env.WHATSAPP_NUMBER || DEFAULTS.whatsappNumber),
    planMonthly: Math.max(0, num(map.plan_monthly, DEFAULTS.planMonthly)),
    planYearly: Math.max(0, num(map.plan_yearly, DEFAULTS.planYearly)),
    planCurrency: currency,
    planTrialDays: Math.max(0, Math.min(365, int(map.plan_trial_days, DEFAULTS.planTrialDays))),
    contactEmail: String(map.contact_email || process.env.MAIL_FROM || process.env.SMTP_USER || DEFAULTS.contactEmail).trim(),
  };
}

function whatsappUrl(settings, text) {
  const digits = sanitizeDigits(settings && settings.whatsappNumber);
  if (!digits) return null;
  const q = text ? `?text=${encodeURIComponent(text)}` : "";
  return `https://wa.me/${digits}${q}`;
}

module.exports = { getLandingSettings, whatsappUrl, sanitizeDigits };
