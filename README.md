# Perkline — Loyalty, QR Rewards, Coupons & Marketing Platform

Full-stack loyalty web app built with **Node.js + Express 5 + EJS + Bootstrap 5 + PostgreSQL** (uses embedded PGlite automatically when `DATABASE_URL` is empty for zero-setup local runs, and standard PostgreSQL on Render).

## Features
- **Platform Admin (`/admin`)**: Admin-only business creation, owner assignment, user/admin roles, 1-click sample businesses loader, and 1-click full JSON database backup & restore.
- **Business Control Panel (`/b/:slug`)**:
  - **Roles**: Owner (full + team), Manager (all settings, products, rewards, coupons, marketing), Staff (sales & redemptions only). Single-business owners/staff jump straight into their dashboard on login.
  - **Flexible Point Earning**: Per-product points, per-currency-spent points, or modules-only (0 base points), with custom currency (`TRY`, `USD`, `EUR`, etc.), custom point-to-money value, minimum redemption threshold, and point expiry days.
  - **Sales & Built-in Camera QR Scanner**: Generate single-use customer claim QRs (with live claim status polling) or scan a customer's wallet QR / enter email or card code to award directly.
  - **Smart Checkout on Redeem (`/b/:slug/redeem`)**: Scan customer QR via built-in camera scanner (or native phone camera / email / card code), enter optional bill total to see exact final amount to pay, cap points at bill total, redeem coupons, and optionally award points & rewards on the remaining net paid amount in one step.
  - **Reward Modules (`/b/:slug/rewards`)**: Stamp cards (per visit or specific product), Cashback %, Spend rewards, Onboarding welcome gifts, and Fixed discount coupons.
  - **Birthday & Holiday Coupons (`/b/:slug/coupons`)**: Automated daily birthday coupons + 1-click holiday coupon broadcasts.
  - **Expiry Reminders & Marketing (`/b/:slug/settings`, `/b/:slug/marketing`)**: Configurable expiry reminder timing & message templates + opt-in marketing campaigns.
  - **Statistics (`/b/:slug/stats`)**: Visits, amount paid, new vs returning customers, average basket, discounts given, daily charts, and top customers over 7/30/90/365 days.
  - **Store Listing & Explore Stores (`/b/:slug/location`, `/stores`, `/s/:slug`)**: Public store profile with hours, map/social links, and optional public directory listing, plus printable counter Join QR (`/b/:slug/promo-materials`).
  - **Bilingual**: Full **English (`EN`)** and **Turkish (`TR`)** UI switchable anytime.
- **Frictionless Customer Experience**:
  - Scan sale QR -> enter email once -> points claimed immediately, email remembered for 1-tap future claims, and magic sign-in link emailed automatically on first claim/join.
  - Clicking magic link keeps customer signed in for 1 year so future QR scans auto-claim immediately.
  - Installable mobile PWA card (`/wallet`, `/card`) + optional Google Wallet pass (`GOOGLE_WALLET_ISSUER_ID` + `GOOGLE_WALLET_KEY`).

## Run Locally
```powershell
cd "perkline-app"
$env:ADMIN_EMAILS="you@gmail.com"
npm start
```
Open `http://localhost:3000`. Without Gmail SMTP configured locally, sign-in links are shown right on screen so you can test every role immediately.

## Deploy on Render (100% Free Blueprint)
1. Create a new repository on [GitHub](https://github.com/new) (e.g. `perkline`).
2. Upload the contents of the **`render-upload`** folder (it excludes `node_modules` and `data`) to your GitHub repository and click **Commit changes**.
3. Go to [Render Dashboard](https://dashboard.render.com) -> **New +** -> **Blueprint** -> connect your `perkline` GitHub repository.
4. Render reads `render.yaml`, creates both the **Web Service** (`perkline`) and **PostgreSQL Database** (`perkline-db`), and asks for your secret environment variables:
   - `ADMIN_EMAILS`: Your email address (becomes Platform Admin when you sign in).
   - `SMTP_USER`: Your Gmail address (e.g. `yourname@gmail.com`).
   - `SMTP_PASS`: Your 16-character [Google App Password](https://myaccount.google.com/apppasswords) (requires 2-Step Verification enabled on your Google account).
   - *(Optional)* `GOOGLE_WALLET_ISSUER_ID` & `GOOGLE_WALLET_KEY`: Leave blank unless enabling Google Wallet passes.
5. Click **Apply**. Once live, sign in with your `ADMIN_EMAILS` address, open `/admin`, and create your businesses (or click **Load sample businesses** to test right away).
6. *(Recommended)* Use `/admin` -> **Download backup** periodically (Render's free PostgreSQL expires after 30 days, and your JSON backup can be restored in 1 click anytime), and optionally point a free daily ping from [cron-job.org](https://cron-job.org) to `https://YOUR-APP.onrender.com/cron/run?key=YOUR_CRON_SECRET` so daily birthday coupons and expiry reminders run even when the free server is asleep.
