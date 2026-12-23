// Security middleware & helpers: headers (CSP w/ nonce, HSTS), HTTPS enforcement,
// strict CORS, CSRF protection, rate limiting, suspicious activity logging + admin alerts.
const crypto = require("crypto");
const db = require("../db");
const email = require("./email");

const isProd = () => process.env.NODE_ENV === "production";

function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (fwd || req.ip || (req.socket && req.socket.remoteAddress) || "unknown").slice(0, 64);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sha256(val) {
  return crypto.createHash("sha256").update(String(val || "")).digest("hex");
}

function safeHttpUrl(u) {
  const s = String(u || "").trim().slice(0, 500);
  if (!s) return null;
  if (/^(javascript|data|vbscript|file):/i.test(s)) return null;
  try {
    const parsed = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function safeSameOriginPath(referer, appUrl) {
  if (!referer) return "/";
  try {
    const base = new URL(appUrl);
    const target = new URL(referer, base);
    if (target.origin !== base.origin) return "/";
    return target.pathname + target.search;
  } catch {
    return "/";
  }
}

// ---------- Suspicious activity logging + throttled admin alerts ----------
const alertCooldown = new Map();
const ALERT_TYPES = new Set(["forbidden_access", "csrf_blocked", "rate_limited", "bad_cron_key", "suspicious_input"]);

async function logEvent(req, eventType, details = "") {
  const ip = req ? clientIp(req) : "system";
  const userEmail = req && req.user ? req.user.email : null;
  const reqPath = req ? String(req.originalUrl || req.path || "").slice(0, 200) : "";
  const msg = String(details || "").slice(0, 400);
  console.warn(`[security:${eventType}] ip=${ip} user=${userEmail || "-"} path=${reqPath} ${msg}`);
  try {
    await db.query("INSERT INTO security_events (event_type, ip, user_email, path, details) VALUES ($1,$2,$3,$4,$5)", [
      eventType,
      ip,
      userEmail,
      reqPath,
      msg,
    ]);
  } catch {
    // never crash request if logging fails
  }
  if (ALERT_TYPES.has(eventType) && email.configured()) {
    const now = Date.now();
    const last = alertCooldown.get(eventType) || 0;
    if (now - last > 15 * 60 * 1000) {
      alertCooldown.set(eventType, now);
      const admins = (process.env.ADMIN_EMAILS || "").split(",").map((s) => s.trim()).filter(Boolean);
      for (const to of admins) {
        email
          .send({
            to,
            subject: `[Perkline Security Alert] ${eventType}`,
            title: `Security alert: ${eventType}`,
            body: `Suspicious activity was detected on Perkline.\n\nType: ${eventType}\nIP: ${ip}\nUser: ${userEmail || "anonymous"}\nPath: ${reqPath}\nDetails: ${msg || "—"}`,
            button: "Open Admin",
            url: `${process.env.APP_URL}/admin`,
          })
          .catch(() => {});
      }
    }
  }
}

// ---------- HTTPS enforcement in production ----------
function enforceHttps(req, res, next) {
  if (req.path === "/healthz") return next();
  if (isProd() && req.headers["x-forwarded-proto"] && req.headers["x-forwarded-proto"] !== "https") {
    return res.redirect(301, `https://${req.get("host")}${req.originalUrl}`);
  }
  next();
}

// ---------- Block dotfiles & sensitive paths ----------
function blockExposedFiles(req, res, next) {
  if (/(^|\/)\.(env|git|hg|svn|htaccess)/i.test(req.path) || /\.map$/i.test(req.path)) {
    logEvent(req, "forbidden_access", "Attempted access to hidden/dotfile");
    return res.status(404).send("Not found");
  }
  next();
}

// ---------- Security headers (CSP with per-request nonce, HSTS, X-Frame-Options, etc.) ----------
function securityHeaders(req, res, next) {
  const nonce = crypto.randomBytes(16).toString("base64");
  res.locals.cspNonce = nonce;
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob:",
    "font-src 'self' data: https://fonts.gstatic.com",
    "connect-src 'self'",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
  if (isProd() || req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
}

// ---------- Strict same-origin CORS ----------
function strictCors(appUrl) {
  const allowedOrigin = new URL(appUrl).origin;
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const hostOrigin = `${req.headers["x-forwarded-proto"] || req.protocol}://${req.get("host")}`;
      if (origin === allowedOrigin || origin === hostOrigin) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-CSRF-Token");
        res.setHeader("Access-Control-Allow-Credentials", "true");
      } else if (req.method !== "GET" && req.method !== "HEAD") {
        logEvent(req, "csrf_blocked", `Blocked cross-origin ${req.method} from ${origin}`);
        return res.status(403).send("Cross-origin request blocked");
      }
    }
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  };
}

// ---------- CSRF protection + automatic form/nonce injection ----------
const CSRF_COOKIE = "pl_csrf";

function csrfProtection(req, res, next) {
  let token = req.cookies[CSRF_COOKIE];
  if (!token || token.length < 20) {
    token = crypto.randomBytes(24).toString("base64url");
    res.cookie(CSRF_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: isProd(),
      maxAge: 7 * 86400000,
    });
  }
  res.locals.csrfToken = token;

  // Wrap res.render once to auto-inject hidden _csrf token into every POST form
  // and CSP nonce into every inline <script> tag so no template can miss them.
  const origRender = res.render.bind(res);
  res.render = function (view, locals, cb) {
    if (typeof locals === "function") {
      cb = locals;
      locals = {};
    }
    origRender(view, locals, (err, html) => {
      if (err) return cb ? cb(err) : next(err);
      const safeToken = res.locals.csrfToken;
      const nonce = res.locals.cspNonce;
      let out = html.replace(
        /(<form\b[^>]*\bmethod=["']?post["']?[^>]*>)/gi,
        `$1<input type="hidden" name="_csrf" value="${safeToken}">`
      );
      if (nonce) {
        out = out.replace(/<script(?![^>]*\bsrc=)(?![^>]*\bnonce=)([^>]*)>/gi, `<script nonce="${nonce}"$1>`);
      }
      if (cb) return cb(null, out);
      res.send(out);
    });
  };

  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();

  const submitted = (req.body && req.body._csrf) || req.headers["x-csrf-token"];
  if (!safeEqual(token, submitted)) {
    logEvent(req, "csrf_blocked", "Invalid or missing CSRF token");
    return res.status(403).render("error", {
      title: "403",
      message: "Your session expired or the form token was invalid. Please go back, refresh, and try again.",
    });
  }
  next();
}

// ---------- In-memory sliding-window rate limiter ----------
const buckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets.entries()) {
    if (v.resetAt <= now) buckets.delete(k);
  }
}, 5 * 60 * 1000).unref();

function rateLimit({ windowMs = 15 * 60 * 1000, max = 30, label = "general", keyFn } = {}) {
  return (req, res, next) => {
    const key = `${label}:${keyFn ? keyFn(req) : clientIp(req)}`;
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count++;
    if (entry.count > max) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retrySec));
      logEvent(req, "rate_limited", `Exceeded ${max}/${Math.round(windowMs / 60000)}m on ${label}`);
      return res.status(429).render("error", {
        title: "429",
        message: "Too many requests. Please wait a few minutes and try again.",
      });
    }
    next();
  };
}

module.exports = {
  clientIp,
  safeEqual,
  sha256,
  safeHttpUrl,
  safeSameOriginPath,
  logEvent,
  enforceHttps,
  blockExposedFiles,
  securityHeaders,
  strictCors,
  csrfProtection,
  rateLimit,
};
