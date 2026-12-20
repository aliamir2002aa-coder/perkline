// Perkline server entry point
const path = require("path");
const express = require("express");
const cookieParser = require("cookie-parser");
const db = require("./db");
const auth = require("./lib/auth");
const jobs = require("./lib/jobs");
const security = require("./lib/security");
const { translator, LANGS } = require("./lib/i18n");
const util = require("./lib/util");

const app = express();
app.disable("x-powered-by");
const PORT = process.env.PORT || 3000;
const APP_URL = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
process.env.APP_URL = APP_URL;

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.set("trust proxy", 1);

app.use(security.enforceHttps);
app.use(security.blockExposedFiles);
app.use(security.securityHeaders);
app.use(security.strictCors(APP_URL));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "7d", dotfiles: "deny" }));
app.use(express.urlencoded({ extended: true, limit: "6mb" }));
app.use(express.json({ limit: "6mb" }));
app.use(cookieParser());
app.use(auth.loadUser);

// Shared helpers for every view
app.use((req, res, next) => {
  let lang = req.cookies.lang || (req.user && req.user.lang);
  if (!lang) {
    const al = req.headers["accept-language"] || "";
    lang = /^ar\b/i.test(al) ? "ar" : /^tr\b/i.test(al) ? "tr" : "en";
  }
  if (!LANGS.includes(lang)) lang = "en";
  req.lang = lang;
  const t = translator(lang);
  Object.assign(res.locals, {
    t,
    lang,
    dir: lang === "ar" ? "rtl" : "ltr",
    user: req.user,
    path: req.path,
    appUrl: APP_URL,
    flash: req.query.ok ? t(req.query.ok) : null,
    flashError: req.query.err ? t(req.query.err) : null,
    money: (a, c) => util.money(a, c || (res.locals.business && res.locals.business.currency) || "TRY", lang),
    fmtDate: (d) => util.fmtDate(d, lang),
    fmtDateTime: (d) => util.fmtDateTime(d, lang),
    business: null,
    role: null,
    can: () => false,
  });
  next();
});

app.use(security.csrfProtection);

app.get("/lang/:code", async (req, res) => {
  const code = LANGS.includes(req.params.code) ? req.params.code : "en";
  res.cookie("lang", code, {
    maxAge: 365 * 86400000,
    sameSite: "lax",
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
  });
  if (req.user) await db.query("UPDATE users SET lang=$1 WHERE id=$2", [code, req.user.id]);
  res.redirect(security.safeSameOriginPath(req.get("referer"), APP_URL));
});

app.get("/healthz", (req, res) => res.send("ok"));

// Daily jobs trigger for an external cron service
const cronLimiter = security.rateLimit({ windowMs: 15 * 60 * 1000, max: 20, label: "cron" });
app.get("/cron/run", cronLimiter, async (req, res) => {
  const key = req.query.key || req.headers["x-cron-key"];
  if (!process.env.CRON_SECRET || !security.safeEqual(key, process.env.CRON_SECRET)) {
    security.logEvent(req, "bad_cron_key", "Invalid cron secret key");
    return res.status(403).send("forbidden");
  }
  res.json(await jobs.runAll());
});

app.use(require("./routes/public"));
app.use(require("./routes/business"));
app.use(require("./routes/admin"));

app.use((req, res) => res.status(404).render("error", { title: "404", message: res.locals.t("Page not found") }));
app.use((err, req, res, next) => {
  console.error("[error]", err && err.message ? err.message : err);
  res.status(500).render("error", { title: "500", message: res.locals.t ? res.locals.t("Something went wrong.") : "Error" });
});

db.init()
  .then(() => {
    if (process.env.NODE_ENV === "production") {
      if (!process.env.ADMIN_EMAILS) console.warn("[env] WARNING: ADMIN_EMAILS is not set in production.");
      if (!process.env.CRON_SECRET) console.warn("[env] WARNING: CRON_SECRET is not set in production.");
    }
    app.listen(PORT, () => console.log(`Perkline running at ${APP_URL}`));
    jobs.start();
  })
  .catch((err) => {
    console.error("Failed to start:", err);
    process.exit(1);
  });
