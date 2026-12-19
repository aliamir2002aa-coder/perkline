// Email sending through Gmail (or any SMTP server) using nodemailer.
// Gmail setup: turn on 2-Step Verification, create an "App password",
// then set SMTP_USER=you@gmail.com and SMTP_PASS=<16-letter app password>.
const nodemailer = require("nodemailer");
const { escapeHtml } = require("./util");

let transporter = null;
const configured = () => Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);

function getTransport() {
  if (!transporter && configured()) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port: Number(process.env.SMTP_PORT || 465),
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transporter;
}

// Simple branded HTML email
function layout({ title, body, button, url, footer }) {
  const paragraphs = String(body || "")
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;line-height:1.55">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  return `<!doctype html><html><body style="margin:0;background:#f7f6fb;font-family:Inter,Segoe UI,Arial,sans-serif;color:#211e32">
  <div style="max-width:520px;margin:0 auto;padding:28px 16px">
    <div style="font-size:22px;font-weight:800;letter-spacing:-1px;margin-bottom:18px">
      <span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:9px;background:#5b3cc6;color:#fff;font-size:16px">✦</span>
      Perkline<span style="color:#5b3cc6">.</span>
    </div>
    <div style="background:#fff;border:1px solid #e9e4f1;border-radius:17px;padding:26px">
      <h1 style="font-size:22px;margin:0 0 14px;letter-spacing:-.5px">${escapeHtml(title)}</h1>
      ${paragraphs}
      ${url ? `<p style="margin:22px 0 6px"><a href="${url}" style="display:inline-block;background:#5b3cc6;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px">${escapeHtml(button || "Open")}</a></p>` : ""}
    </div>
    <p style="color:#797388;font-size:12px;margin-top:16px">${escapeHtml(footer || "Sent by Perkline")}</p>
  </div></body></html>`;
}

async function send({ to, subject, title, body, button, url, footer, fromName }) {
  const html = layout({ title: title || subject, body, button, url, footer });
  const text = `${body || ""}${url ? `\n\n${url}` : ""}`;
  const t = getTransport();
  if (!t) {
    console.log(`\n[email:not-configured] To: ${to}\nSubject: ${subject}\n${text}\n`);
    return { sent: false };
  }
  try {
    await t.sendMail({
      from: `"${(fromName || process.env.MAIL_FROM_NAME || "Perkline").replace(/"/g, "")}" <${process.env.MAIL_FROM || process.env.SMTP_USER}>`,
      to,
      subject,
      text,
      html,
    });
    return { sent: true };
  } catch (err) {
    console.error("[email] failed:", err.message);
    return { sent: false, error: err.message };
  }
}

module.exports = { send, configured };
