// Email delivery for Perkline.
// Render's Free Web Service plan blocks outbound SMTP ports (25, 465, 587), causing SMTP to time out.
// Therefore we support three free HTTPS (Port 443) delivery methods in addition to fast-timeout SMTP:
//   1. Google Apps Script Gmail Bridge (GMAIL_WEBHOOK_URL) — sends from your own Gmail over HTTPS 443!
//   2. Brevo HTTP API (BREVO_API_KEY) — 300 free emails/day over HTTPS 443 with a verified Gmail address.
//   3. Resend HTTP API (RESEND_API_KEY) — 3,000 free emails/month over HTTPS 443.
// All settings can be configured either via environment variables OR live inside /admin!
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const db = require("../db");
const { escapeHtml } = require("./util");

const fallbackSecret = crypto.randomBytes(24).toString("hex");

let transporter = null;
let smtpKey = "";
let smtpBlockedOnHost = false;
let cachedDbSettings = null;
let cacheExpires = 0;

async function getSettings() {
  if (cachedDbSettings && Date.now() < cacheExpires) return cachedDbSettings;
  const map = {};
  try {
    const rows = await db.query("SELECT key, value FROM settings");
    for (const r of rows) if (r.value) map[r.key] = r.value;
  } catch {
    // table may not exist yet during very first init
  }
  const brevoKey = map.brevo_api_key || process.env.BREVO_API_KEY || "";
  cachedDbSettings = {
    gmailWebhookUrl: map.gmail_webhook_url || process.env.GMAIL_WEBHOOK_URL || "",
    gmailWebhookSecret: map.gmail_webhook_secret || process.env.GMAIL_WEBHOOK_SECRET || process.env.CRON_SECRET || fallbackSecret,
    brevoApiKey: brevoKey,
    hasBrevoKey: Boolean(brevoKey),
    resendApiKey: map.resend_api_key || process.env.RESEND_API_KEY || "",
    mailFrom: map.mail_from || process.env.MAIL_FROM || process.env.SMTP_USER || "",
    mailFromName: map.mail_from_name || process.env.MAIL_FROM_NAME || "Perkline",
    smtpUser: process.env.SMTP_USER || "",
    smtpPass: process.env.SMTP_PASS || "",
    smtpHost: process.env.SMTP_HOST || "smtp.gmail.com",
    smtpPort: Number(process.env.SMTP_PORT || 465),
  };
  cacheExpires = Date.now() + 15000;
  return cachedDbSettings;
}

function clearSettingsCache() {
  cachedDbSettings = null;
  cacheExpires = 0;
  smtpBlockedOnHost = false;
}

function configured() {
  if (cachedDbSettings) {
    const s = cachedDbSettings;
    if (s.gmailWebhookUrl || s.brevoApiKey || s.resendApiKey) return true;
  }
  return Boolean(
    process.env.GMAIL_WEBHOOK_URL ||
      process.env.BREVO_API_KEY ||
      process.env.RESEND_API_KEY ||
      (process.env.SMTP_USER && process.env.SMTP_PASS && !smtpBlockedOnHost)
  );
}

// Branded HTML email (supports RTL automatically when dir === 'rtl')
function layout({ title, body, button, url, footer, dir = "ltr" }) {
  const align = dir === "rtl" ? "right" : "left";
  const paragraphs = String(body || "")
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;line-height:1.55;text-align:${align}">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  return `<!doctype html><html dir="${dir}"><body style="margin:0;background:#f7f6fb;font-family:Inter,'Segoe UI',Tahoma,Arial,sans-serif;color:#211e32;direction:${dir}">
  <div style="max-width:520px;margin:0 auto;padding:28px 16px">
    <div dir="ltr" style="font-size:22px;font-weight:800;letter-spacing:-1px;margin-bottom:18px;text-align:${align}">
      <span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:9px;background:#5b3cc6;color:#fff;font-size:16px">✦</span>
      Perkline<span style="color:#5b3cc6">.</span>
    </div>
    <div style="background:#fff;border:1px solid #e9e4f1;border-radius:17px;padding:26px;text-align:${align}">
      <h1 style="font-size:22px;margin:0 0 14px;letter-spacing:-.5px">${escapeHtml(title)}</h1>
      ${paragraphs}
      ${url ? `<p style="margin:22px 0 6px"><a href="${url}" style="display:inline-block;background:#5b3cc6;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px">${escapeHtml(button || "Open")}</a></p>` : ""}
    </div>
    <p style="color:#797388;font-size:12px;margin-top:16px;text-align:${align}">${escapeHtml(footer || "Sent by Perkline")}</p>
  </div></body></html>`;
}

async function sendViaGmailWebhook(s, { to, subject, text, html, senderName }) {
  const res = await fetch(s.gmailWebhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: s.gmailWebhookSecret, to, subject, text, html, name: senderName }),
    redirect: "follow",
    signal: AbortSignal.timeout(10000),
  });
  const body = await res.text();
  if (!res.ok || !body.includes('"ok":true')) {
    throw new Error(`Gmail webhook error (${res.status}): Make sure 'Who has access' is set to 'Anyone' in Apps Script.`);
  }
  return { sent: true, provider: "gmail-https" };
}

async function sendViaBrevo(s, { to, subject, text, html, senderName, senderEmail }) {
  if (!senderEmail) throw new Error("Set Sender Email (MAIL_FROM or SMTP_USER) for Brevo");
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": s.brevoApiKey, accept: "application/json" },
    body: JSON.stringify({
      sender: { name: senderName, email: senderEmail },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Brevo API (${res.status}): ${(await res.text()).slice(0, 160)}`);
  return { sent: true, provider: "brevo" };
}

async function sendViaResend(s, { to, subject, text, html, senderName, senderEmail }) {
  const fromAddr = senderEmail && !senderEmail.endsWith("@gmail.com") ? senderEmail : "onboarding@resend.dev";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.resendApiKey}` },
    body: JSON.stringify({ from: `${senderName} <${fromAddr}>`, to: [to], subject, html, text }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Resend API (${res.status}): ${(await res.text()).slice(0, 160)}`);
  return { sent: true, provider: "resend" };
}

async function sendViaSmtp(s, { to, subject, text, html, senderName, senderEmail }) {
  const key = `${s.smtpHost}:${s.smtpPort}:${s.smtpUser}`;
  if (!transporter || smtpKey !== key) {
    smtpKey = key;
    transporter = nodemailer.createTransport({
      host: s.smtpHost,
      port: s.smtpPort,
      secure: s.smtpPort === 465,
      auth: { user: s.smtpUser, pass: s.smtpPass },
      connectionTimeout: 3500,
      greetingTimeout: 3500,
      socketTimeout: 5000,
    });
  }
  await transporter.sendMail({
    from: `"${senderName}" <${senderEmail || s.smtpUser}>`,
    to,
    subject,
    text,
    html,
  });
  return { sent: true, provider: "smtp" };
}

async function send({ to, subject, title, body, button, url, footer, fromName, dir }) {
  const s = await getSettings();
  const senderName = String(fromName || s.mailFromName || "Perkline").replace(/"/g, "");
  const senderEmail = s.mailFrom || s.smtpUser;
  const isRtl = dir === "rtl" || /[\u0600-\u06FF]/.test(String(title || subject || ""));
  const html = layout({ title: title || subject, body, button, url, footer, dir: isRtl ? "rtl" : "ltr" });
  const text = `${body || ""}${url ? `\n\n${url}` : ""}`;

  let lastError = null;
  try {
    if (s.gmailWebhookUrl) return await sendViaGmailWebhook(s, { to, subject, text, html, senderName });
    if (s.brevoApiKey) return await sendViaBrevo(s, { to, subject, text, html, senderName, senderEmail });
    if (s.resendApiKey) return await sendViaResend(s, { to, subject, text, html, senderName, senderEmail });
    if (s.smtpUser && s.smtpPass && !smtpBlockedOnHost) {
      return await sendViaSmtp(s, { to, subject, text, html, senderName, senderEmail });
    }
    if (smtpBlockedOnHost) {
      lastError = "SMTP_BLOCKED_BY_HOST";
    }
  } catch (err) {
    lastError = err.message || String(err);
    if (/ETIMEDOUT|ECONNREFUSED|ESOCKET/i.test(lastError)) {
      smtpBlockedOnHost = true;
      lastError = "SMTP_BLOCKED_BY_HOST";
      console.error("[email] Outbound SMTP port is blocked on this host (Render Free plan blocks ports 25/465/587). Configure HTTPS Email in /admin.");
    } else {
      console.error("[email] failed:", lastError);
    }
  }

  if (url && url.includes("/auth/")) {
    console.log(`\n============================================================\n[SIGN-IN LINK] To: ${to}\nOpen this URL to sign in: ${url}\n============================================================\n`);
  } else {
    console.log(`\n[email:not-sent] To: ${to} | Subject: ${subject}\n`);
  }
  return { sent: false, error: lastError };
}

module.exports = { send, configured, getSettings, clearSettingsCache };
