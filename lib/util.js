const crypto = require("crypto");

const token = (bytes = 24) => crypto.randomBytes(bytes).toString("base64url");

// Short human-friendly code (no confusing characters)
function shortCode(len = 8) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function slugify(text) {
  const map = { ç: "c", ğ: "g", ı: "i", İ: "i", ö: "o", ş: "s", ü: "u", Ç: "c", Ğ: "g", Ö: "o", Ş: "s", Ü: "u" };
  return String(text || "")
    .replace(/[çğıİöşüÇĞÖŞÜ]/g, (c) => map[c])
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50) || "business";
}

const CURRENCIES = ["TRY", "USD", "EUR", "GBP", "SAR", "AED", "EGP", "IQD", "JOD", "KWD", "QAR", "AZN", "RUB", "CHF", "CAD", "AUD"];

const localeFor = (lang) => (lang === "ar" ? "ar" : lang === "tr" ? "tr-TR" : "en-US");

function money(amount, currency = "TRY", lang = "en") {
  const n = Number(amount || 0);
  try {
    return new Intl.NumberFormat(localeFor(lang), { style: "currency", currency }).format(n);
  } catch {
    return `${currency} ${n.toFixed(2)}`;
  }
}

function fmtDate(d, lang = "en") {
  if (!d) return "—";
  return new Date(d).toLocaleDateString(localeFor(lang), { year: "numeric", month: "short", day: "numeric" });
}

function fmtDateTime(d, lang = "en") {
  if (!d) return "—";
  return new Date(d).toLocaleString(localeFor(lang), { dateStyle: "medium", timeStyle: "short" });
}

const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());
const normEmail = (e) => String(e || "").trim().toLowerCase();
const int = (v, d = 0) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const num = (v, d = 0) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : d);

// Fill {placeholders} in a template
const fill = (tpl, vars) => String(tpl || "").replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

module.exports = { token, shortCode, slugify, CURRENCIES, money, fmtDate, fmtDateTime, isEmail, normEmail, int, num, fill, escapeHtml };
