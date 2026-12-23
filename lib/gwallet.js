// Google Wallet "Save to Google Wallet" links (free).
// Setup (one time):
//  1. Create an issuer account at https://pay.google.com/business/console (Google Wallet API).
//  2. In Google Cloud, enable "Google Wallet API", create a service account and a JSON key.
//  3. In the Wallet console, add the service account email as a user of your issuer.
//  4. Set env vars GOOGLE_WALLET_ISSUER_ID and GOOGLE_WALLET_KEY (the JSON key, raw or base64).
const jwt = require("jsonwebtoken");

function credentials() {
  const raw = process.env.GOOGLE_WALLET_KEY;
  if (!raw || !process.env.GOOGLE_WALLET_ISSUER_ID) return null;
  try {
    const json = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    console.error("[gwallet] GOOGLE_WALLET_KEY is not valid JSON");
    return null;
  }
}

const enabled = () => Boolean(credentials());

// One generic pass per user, showing their Perkline profile QR code
function saveUrl(user, appUrl) {
  const creds = credentials();
  if (!creds) return null;
  const issuer = process.env.GOOGLE_WALLET_ISSUER_ID;
  const classId = `${issuer}.perkline_member`;
  const objectId = `${issuer}.member_${user.public_code}`;
  const genericClass = { id: classId };
  const genericObject = {
    id: objectId,
    classId,
    hexBackgroundColor: "#1e6b52",
    logo: { sourceUri: { uri: `${appUrl}/icon-192.png` }, contentDescription: { defaultValue: { language: "en-US", value: "Perkline" } } },
    cardTitle: { defaultValue: { language: "en-US", value: "Perkline" } },
    subheader: { defaultValue: { language: "en-US", value: "Member" } },
    header: { defaultValue: { language: "en-US", value: user.name || user.email } },
    barcode: { type: "QR_CODE", value: `${appUrl}/r/${user.public_code}`, alternateText: user.public_code },
    linksModuleData: { uris: [{ uri: `${appUrl}/wallet`, description: "My rewards", id: "wallet" }] },
  };
  const claims = {
    iss: creds.client_email,
    aud: "google",
    typ: "savetowallet",
    origins: [appUrl],
    payload: { genericClasses: [genericClass], genericObjects: [genericObject] },
  };
  const signed = jwt.sign(claims, creds.private_key, { algorithm: "RS256" });
  return `https://pay.google.com/gp/v/save/${signed}`;
}

module.exports = { enabled, saveUrl };
