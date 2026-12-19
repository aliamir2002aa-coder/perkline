// Perkline server entry point
const path = require("path");
const express = require("express");
const cookieParser = require("cookie-parser");
const db = require("./db");
const auth = require("./lib/auth");
const jobs = require("./lib/jobs");
const { translator, LANGS } = require("./lib/i18n");
const util = require("./lib/util");

const app = express();
const PORT = process.env.PORT || 3000;
const APP_URL = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
process.env.APP_URL = APP_URL;

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.set("trust proxy", 1);

app.use(express.static(path.join(__dirname, "public"), { maxAge: "7d" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.json({ limit: "10mb" }));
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

app.get("/lang/:code", async (req, res) => {
  const code = LANGS.includes(req.params.code) ? req.params.code : "en";
  res.cookie("lang", code, { maxAge: 365 * 86400000, sameSite: "lax" });
  if (req.user) await db.query("UPDATE users SET lang=$1 WHERE id=$2", [code, req.user.id]);
  const back = req.get("referer") || "/";
  res.redirect(back.startsWith(APP_URL) || back.startsWith("/") ? back : "/");
});

app.get("/healthz", (req, res) => res.send("ok"));

// Daily jobs trigger for an external cron service
app.get("/cron/run", async (req, res) => {
  if (!process.env.CRON_SECRET || req.query.key !== process.env.CRON_SECRET) return res.status(403).send("forbidden");
  res.json(await jobs.runAll());
});

app.use(require("./routes/public"));
app.use(require("./routes/business"));
app.use(require("./routes/admin"));

app.use((req, res) => res.status(404).render("error", { title: "404", message: res.locals.t("Page not found") }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render("error", { title: "500", message: res.locals.t ? res.locals.t("Something went wrong.") : "Error" });
});

db.init()
  .then(() => {
    app.listen(PORT, () => console.log(`Perkline running at ${APP_URL}`));
    jobs.start();
  })
  .catch((err) => {
    console.error("Failed to start:", err);
    process.exit(1);
  });
