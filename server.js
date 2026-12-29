const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const https = require("https");
const Razorpay = require("razorpay");
const fetch = require("node-fetch");
const rateLimit = require("express-rate-limit");
const { NodeSSH } = require("node-ssh");

dotenv.config();

async function sendOtpEmail(toEmail, otp) {
  const response = await fetch("https://api.elasticemail.com/v4/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-ElasticEmail-ApiKey": process.env.ELASTIC_EMAIL_API_KEY,
    },
    body: JSON.stringify({
      Recipients: [{ Email: toEmail }],
      Content: {
        Subject: "ServerBazar - Password Reset OTP",
        From: process.env.ELASTIC_EMAIL_FROM,
        Body: [
          {
            ContentType: "HTML",
            Content: `<p>Aapka OTP hai: <b style="font-size:20px">${otp}</b></p><p>Ye 10 minute me expire ho jayega. Agar aapne request nahi ki, ignore karo.</p>`,
          },
        ],
      },
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Elastic Email error: ${errText}`);
  }
}

const { Cashfree, CFEnvironment } = require("cashfree-pg");
let cashfreeClient = new Cashfree(
  process.env.CASHFREE_ENV === "production" ? CFEnvironment.PRODUCTION : CFEnvironment.SANDBOX,
  process.env.CASHFREE_CLIENT_ID,
  process.env.CASHFREE_CLIENT_SECRET
);
const ACTIVE_GATEWAY = (process.env.PAYMENT_GATEWAY || "razorpay").toLowerCase();
// ==================== HOSTHEAVEN CONFIG ====================
const HOSTHEAVEN_BASE = "https://vps.hostheaven.in";
const HOSTHEAVEN_EMAIL = process.env.HOSTHEAVEN_EMAIL;
const HOSTHEAVEN_PASSWORD = process.env.HOSTHEAVEN_PASSWORD;
const RESELLER_DOMAIN = process.env.HOSTHEAVEN_RESELLER_DOMAIN;

let hostHeavenToken = null;
let hostHeavenUserId = null;
let tokenRefreshing = false;
let tokenRefreshPromise = null;

const hhRequestQueue = [];
let hhRequestRunning = false;

async function processHHQueue() {
  if (hhRequestRunning || hhRequestQueue.length === 0) return;
  hhRequestRunning = true;
  const { endpoint, method, body, resolve, reject } = hhRequestQueue.shift();
  try {
    resolve(await hostHeavenAPIDirect(endpoint, method, body));
  } catch (err) {
    reject(err);
  } finally {
    hhRequestRunning = false;
    setTimeout(processHHQueue, 500);
  }
}

async function hostHeavenAPIDirect(endpoint, method = "GET", body = null) {
  if (!hostHeavenToken) await getHostHeavenToken();
  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${hostHeavenToken}`,
    "X-Reseller-Domain": RESELLER_DOMAIN,
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
  };
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${HOSTHEAVEN_BASE}${endpoint}`, opts);
  if (res.status === 401 || res.status === 403) {
    hostHeavenToken = null;
    await getHostHeavenToken();
    const headers2 = { ...headers, Authorization: `Bearer ${hostHeavenToken}` };
    const opts2 = { method, headers: headers2 };
    if (body) opts2.body = JSON.stringify(body);
    return (await fetch(`${HOSTHEAVEN_BASE}${endpoint}`, opts2)).json();
  }
  return res.json();
}

function hostHeavenAPI(endpoint, method = "GET", body = null) {
  return new Promise((resolve, reject) => {
    hhRequestQueue.push({ endpoint, method, body, resolve, reject });
    processHHQueue();
  });
}

async function getHostHeavenToken() {
  if (hostHeavenToken) return hostHeavenToken;
  if (tokenRefreshing) return tokenRefreshPromise;
  tokenRefreshing = true;
  tokenRefreshPromise = (async () => {
    try {
      const res = await fetch(`${HOSTHEAVEN_BASE}/api/login`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-Reseller-Domain": RESELLER_DOMAIN,
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
  },
  body: JSON.stringify({ email: HOSTHEAVEN_EMAIL, password: HOSTHEAVEN_PASSWORD }),
});
      const data = await res.json();
      hostHeavenToken = data.token;
      try {
        const payload = JSON.parse(Buffer.from(data.token.split(".")[1], "base64").toString());
        hostHeavenUserId = payload.userId || payload.id || payload.sub;
      } catch (e) {}
      setTimeout(() => { hostHeavenToken = null; }, 50 * 60 * 1000);
      return hostHeavenToken;
    } finally {
      tokenRefreshing = false;
    }
  })();
  return tokenRefreshPromise;
}

let vmOverviewCache = null;
let vmOverviewCacheTime = 0;
async function getVmOverviewCached() {
  const now = Date.now();
  if (vmOverviewCache && now - vmOverviewCacheTime < 20000) return vmOverviewCache;
  const data = await hostHeavenAPI("/api/users/orders/overview?page=0&size=10000");
  vmOverviewCache = data;
  vmOverviewCacheTime = now;
  return data;
}
// ==================== END HOSTHEAVEN CONFIG ====================
// ==================== METRICSX (Matrix Streamline API v1) ====================
const MX = {
  base: (process.env.METRICSX_BASE || "https://my.matrixstreamline.com").replace(/\/$/, ""),
  key: process.env.METRICSX_API_KEY,
};
let mxChain = Promise.resolve();
let mxOverviewCache = null;
let mxOverviewTime = 0;

const MX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const mxValidId = (id) => MX_UUID_RE.test(String(id || ""));

async function mxDirect(endpoint, method = "GET", body = null) {
  if (!MX.key) throw new Error("METRICSX_API_KEY set nahi hai.");
  const headers = { Authorization: `Bearer ${MX.key}`, "Content-Type": "application/json" };
  if (method !== "GET") headers["Idempotency-Key"] = crypto.randomUUID();
  const res = await fetch(`${MX.base}/api/v1${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  let json;
  try { json = JSON.parse(raw); }
  catch (e) { throw new Error(`MetricsX: JSON nahi aaya (HTTP ${res.status}): ${raw.slice(0, 150)}`); }
  if (!res.ok) {
    const e = json.error || {};
    throw new Error(`MetricsX ${res.status} ${e.code || ""}: ${e.message || "error"}`);
  }
  return json;
}

function mxApi(endpoint, method = "GET", body = null) {
  const run = mxChain.then(() => mxDirect(endpoint, method, body));
  mxChain = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 500)));
  return run;
}

async function mxOverview() {
  const now = Date.now();
  if (mxOverviewCache && now - mxOverviewTime < 20000) return mxOverviewCache;
  let all = [];
  for (let page = 1; page <= 50; page++) {
    const r = await mxApi(`/vms?per_page=100&page=${page}`);
    const list = r.data || [];
    all = all.concat(list);
    if (list.length < 100) break;
  }
  mxOverviewCache = all;
  mxOverviewTime = now;
  return all;
}
// ==================== END METRICSX CLIENT ====================
// ==================== PRIMEVM CLIENT ====================
const MX_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const PV = {
  base: process.env.PRIMEVM_BASE,
  email: process.env.PRIMEVM_EMAIL,
  password: process.env.PRIMEVM_PASSWORD,
  resellerDomain: process.env.PRIMEVM_RESELLER_DOMAIN,
};
let pvToken = null;
let pvUserId = null;
let pvLoginPromise = null;
let pvChain = Promise.resolve();
let pvOverviewCache = null;
let pvOverviewTime = 0;

function pvHeaders() {
  const h = { "Content-Type": "application/json", "User-Agent": MX_UA };
  if (PV.resellerDomain) h["X-Reseller-Domain"] = PV.resellerDomain;
  return h;
}

async function pvLogin() {
  if (pvToken) return pvToken;
  if (pvLoginPromise) return pvLoginPromise;
  pvLoginPromise = (async () => {
    try {
      if (!PV.base || !PV.email || !PV.password) throw new Error("PrimeVM env vars set nahi hain.");
      const res = await fetch(`${PV.base}/api/login`, {
        method: "POST",
        headers: pvHeaders(),
        body: JSON.stringify({ email: PV.email, password: PV.password }),
      });
      const raw = await res.text();
      let data;
      try { data = JSON.parse(raw); }
      catch (e) { throw new Error(`PrimeVM login: JSON nahi aaya (HTTP ${res.status}): ${raw.slice(0, 200)}`); }
      if (!data.token) {
        throw new Error(`PrimeVM login fail (HTTP ${res.status}): ${data.message || data.error || JSON.stringify(data)}`);
      }
      pvToken = data.token;
      try {
        const payload = JSON.parse(Buffer.from(pvToken.split(".")[1], "base64").toString());
        pvUserId = payload.userId || payload.id || payload.sub;
      } catch (e) {}
      setTimeout(() => { pvToken = null; }, 50 * 60 * 1000);
      return pvToken;
    } finally {
      pvLoginPromise = null;
    }
  })();
  return pvLoginPromise;
}

async function pvDirect(endpoint, method, body) {
  await pvLogin();
  const doFetch = () =>
    fetch(`${PV.base}${endpoint}`, {
      method,
      headers: { ...pvHeaders(), Authorization: `Bearer ${pvToken}` },
      body: body ? JSON.stringify(body) : undefined,
    });
  let res = await doFetch();
  if (res.status === 401 || res.status === 403) {
    pvToken = null;
    await pvLogin();
    res = await doFetch();
  }
  const raw = await res.text();
  try { return JSON.parse(raw); }
  catch (e) { throw new Error(`PrimeVM JSON nahi aaya (HTTP ${res.status}): ${raw.slice(0, 200)}`); }
}

// Requests ek-ek karke chalti hain, beech me 500ms gap
function pvApi(endpoint, method = "GET", body = null) {
  const run = pvChain.then(() => pvDirect(endpoint, method, body));
  pvChain = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 500)));
  return run;
}

async function pvOverview() {
  const now = Date.now();
  if (pvOverviewCache && now - pvOverviewTime < 20000) return pvOverviewCache;
  const data = await pvApi("/api/users/orders/overview?page=0&size=10000");
  pvOverviewCache = data;
  pvOverviewTime = now;
  return data;
}
// ==================== END PRIMEVM CLIENT ====================
// ==================== VIRTUALIZOR (SECUREDNSCLOUD) CLIENT ====================
const VZ = {
  base: (process.env.VIRTUALIZOR_BASE || "").replace(/\/$/, ""),
  key: process.env.VIRTUALIZOR_API_KEY,
  pass: process.env.VIRTUALIZOR_API_PASS,
};
const vzAgent = process.env.VIRTUALIZOR_INSECURE === "1" ? new https.Agent({ rejectUnauthorized: false }) : undefined;
let vzChain = Promise.resolve();
let vzOverviewCache = null;
let vzOverviewTime = 0;

// apikey/apipass URL me jaati hain, error message me leak na ho
const vzClean = (s) =>
  String(s || "").split(VZ.pass || "\u0000").join("***").split(VZ.key || "\u0000").join("***");

async function vzDirect(act, params = {}, post = null) {
  if (!VZ.base || !VZ.key || !VZ.pass) throw new Error("Virtualizor env vars set nahi hain.");
  const qs = new URLSearchParams({ act, ...params, api: "json", apikey: VZ.key, apipass: VZ.pass });
  let res, raw;
  try {
    res = await fetch(`${VZ.base}/index.php?${qs}`, {
      method: post ? "POST" : "GET",
      headers: post ? { "Content-Type": "application/x-www-form-urlencoded" } : {},
      body: post ? new URLSearchParams(post).toString() : undefined,
      agent: vzAgent,
      timeout: 30000,
    });
    raw = await res.text();
  } catch (e) {
    throw new Error("Virtualizor connect error: " + vzClean(e.message));
  }
  let json;
  try { json = JSON.parse(raw); }
  catch (e) { throw new Error(`Virtualizor JSON nahi aaya (HTTP ${res.status}): ${vzClean(raw).slice(0, 150)}`); }
  if (json.error) {
    const er = typeof json.error === "string" ? json.error : Object.values(json.error).join(", ");
    throw new Error("Virtualizor: " + vzClean(er));
  }
  return json;
}

// Requests ek-ek karke, beech me 500ms gap
function vzApi(act, params, post) {
  const run = vzChain.then(() => vzDirect(act, params, post));
  vzChain = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 500)));
  return run;
}

async function vzOverview() {
  const now = Date.now();
  if (vzOverviewCache && now - vzOverviewTime < 20000) return vzOverviewCache;
  const r = await vzApi("listvs");
  const list = Object.entries(r.vs || {}).map(([k, v]) => ({
    vmId: Number(v.vpsid || k),
    running: Number(v.status) === 1,
    ip: Object.values(v.ips || {})[0] || "",
    os: v.os_name || "",
    plan: v.hostname || "",
    raw: v,
  }));
  vzOverviewCache = list;
  vzOverviewTime = now;
  return list;
}

// OS list ka structure alag ho sakta hai, isliye flatten karke [{id,name}] banate hain
function vzFlattenOs(oslist) {
  const out = [];
  const walk = (node, key) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.name === "string" && (node.osid != null || /^\d+$/.test(String(key)))) {
      out.push({ id: Number(node.osid != null ? node.osid : key), name: node.name });
      return;
    }
    for (const [k, v] of Object.entries(node)) walk(v, k);
  };
  walk(oslist, "");
  return out;
}
// ==================== END VIRTUALIZOR CLIENT ====================

const app = express();
const isSafeVmPassword = (p) =>
  typeof p === "string" && p.length >= 8 && p.length <= 72 && !/[<>"'`\\&\s]/.test(p);

const isAlnumVmPassword = (p) =>
  typeof p === "string" && /^[A-Za-z0-9]{8,72}$/.test(p);
app.set('trust proxy', 1);

const allowedOrigins = [
  "https://serverbazar.com",
  "https://www.serverbazar.com",
  "https://serverbazar.web.app",
  "https://serverbazar.firebaseapp.com"
];

app.use(cors({
  origin: function (origin, callback) {
    // Postman jaise tools origin nahi bhejte — unhe allow ya block karna tumhari marzi
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("CORS blocked: is domain se access nahi hai."));
  },
  credentials: true,
}));

app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
// ==================== MAINTENANCE MODE ====================
const maintenanceSchema = new mongoose.Schema(
  {
    key: { type: String, default: "site", unique: true },
    enabled: { type: Boolean, default: false },
    message: { type: String, default: "Server under maintenance. Thodi der baad aana." },
  },
  { timestamps: true }
);
const Maintenance = mongoose.model("Maintenance", maintenanceSchema);

let maintCache = { enabled: false, message: "", at: 0 };
async function getMaintenance() {
  if (Date.now() - maintCache.at < 5000) return maintCache;
  try {
    const doc = await Maintenance.findOne({ key: "site" }).lean();
    maintCache = {
      enabled: !!(doc && doc.enabled),
      message: (doc && doc.message) || "Server under maintenance. Thodi der baad aana.",
      at: Date.now(),
    };
  } catch (e) {}
  return maintCache;
}

const MAINT_ALLOWED = [
  "/api/maintenance-status",
  "/api/admin",
  "/api/webhooks",
  "/api/auth/login",
  "/api/auth/me",
];

app.use(async (req, res, next) => {
  if (!req.path.startsWith("/api")) return next();
  if (req.path.includes("/admin")) return next();   // naya: sab admin routes allowed
  if (MAINT_ALLOWED.some((p) => req.path.startsWith(p))) return next();
  const m = await getMaintenance();
  if (!m.enabled) return next();
  return res.status(503).json({ maintenance: true, message: m.message });
});

app.get("/api/maintenance-status", async (req, res) => {
  const m = await getMaintenance();
  res.json({ enabled: m.enabled, message: m.message });
});
// ==================== END MAINTENANCE MODE ====================
// ==================== SECURITY ALERTS (TELEGRAM) ====================
const secThrottle = new Map();
const secCounters = new Map();

function trackFail(key, limit = 5, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const arr = (secCounters.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  secCounters.set(key, arr);
  if (secCounters.size > 5000) {
    for (const [k, v] of secCounters) if (!v.length || now - v[v.length - 1] > windowMs) secCounters.delete(k);
  }
  return arr.length >= limit;
}

async function securityAlert(type, req, userOrId, details = "", opts = {}) {
  try {
    const now = Date.now();
    const key = `${type}:${opts.key || (req && req.ip) || ""}`;
    if (now - (secThrottle.get(key) || 0) < (opts.cooldownMs ?? 120000)) return;
    secThrottle.set(key, now);
    if (secThrottle.size > 5000) {
      for (const [k, t] of secThrottle) if (now - t > 600000) secThrottle.delete(k);
    }

    let u = null;
    if (userOrId && typeof userOrId === "object") u = userOrId;
    else if (userOrId && mongoose.Types.ObjectId.isValid(String(userOrId))) {
      u = await User.findById(userOrId).select("name email phone role").lean();
    }

    const lines = [
      `🚨 <b>SECURITY ALERT</b>`,
      `⚠️ <b>Type:</b> ${escapeHtml(type)}`,
      ``,
      `👤 <b>Naam:</b> ${escapeHtml(u?.name || "Unknown / login nahi")}`,
      `📧 <b>Email:</b> ${escapeHtml(u?.email || opts.email || "-")}`,
      `📱 <b>Mobile:</b> ${escapeHtml(u?.phone || "-")}`,
      `🎭 <b>Role:</b> ${escapeHtml(u?.role || "-")}`,
      `🌐 <b>IP:</b> <code>${escapeHtml(req?.ip || "-")}</code>`,
            `🛰️ <b>Forwarded-For:</b> <code>${escapeHtml(String(req?.headers?.["x-forwarded-for"] || "-").slice(0, 120))}</code>`,
      `🔗 <b>Route:</b> ${escapeHtml(req ? `${req.method} ${req.originalUrl}`.slice(0, 150) : "-")}`,
      `🖥️ <b>Device:</b> ${escapeHtml(String(req?.headers?.["user-agent"] || "-").slice(0, 120))}`,
      `📝 <b>Detail:</b> ${escapeHtml(String(details).slice(0, 400))}`,
      `🕒 ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`,
    ];
    sendTelegramMessage(lines.join("\n"));
  } catch (e) {}
}

const limitHandler = (name) => (req, res, next, options) => {
  securityAlert("rate_limit_hit", req, null, `Limiter: ${name}`, { cooldownMs: 300000, key: `${name}:${req.ip}` });
  res.status((options && options.statusCode) || 429).send((options && options.message) || { message: "Bahut zyada requests. Thodi der baad try karo." });
};
// ==================== END SECURITY ALERTS ====================
// Login/Register ke liye limiter — 15 min me max 30 tries per IP
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  handler: limitHandler("auth"),
  message: { message: "Bahut zyada attempts ho gaye. 15 minute baad try karo." },
});

// Coupon check karne ke liye limiter — thoda loose, kyunki genuine user retry karega
const couponLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  handler: limitHandler("coupon"),
  message: { message: "Bahut zyada coupon attempts. Thodi der baad try karo." },
});
const proxyConnectLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  handler: limitHandler("proxy"),
  message: { message: "Bahut zyada connect attempts. 15 minute baad try karo." },
});
const renewLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  handler: limitHandler("renew"),
  message: { message: "Bahut zyada renewal attempts. Thodi der baad try karo." },
});

// ==================== RAZORPAY INSTANCE ====================
// .env me RAZORPAY_KEY_ID aur RAZORPAY_KEY_SECRET set karo (secret sirf backend me, KABHI frontend me nahi)
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// ==================== DATABASE CONNECT ====================
const connectDB = async () => {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("MongoDB connected successfully ✅");
    await seedAdmin();
  } catch (err) {
    console.error("MongoDB connection error ❌", err.message);
    process.exit(1);
  }
};

// ==================== ADMIN AUTO-SEED ====================
async function seedAdmin() {
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) return;

  try {
    let admin = await User.findOne({ email: adminEmail.toLowerCase() });

    if (!admin) {
      const hashedPassword = await bcrypt.hash(adminPassword, 10);
      admin = await User.create({
        name: "Admin",
        email: adminEmail.toLowerCase(),
        password: hashedPassword,
        role: "admin",
      });
      console.log(`Admin account auto-created ✅ (${adminEmail})`);
    } else {
      let changed = false;

      // .env ka password DB ke hash se match nahi karta to update karo
      const same = await bcrypt.compare(adminPassword, admin.password);
      if (!same) {
        admin.password = await bcrypt.hash(adminPassword, 10);
        changed = true;
        console.log("Admin password .env ke hisaab se update hua ✅");
      }

      if (admin.role !== "admin") {
        admin.role = "admin";
        changed = true;
      }

      if (changed) await admin.save();
    }
  } catch (err) {
    console.error("Admin seed error:", err.message);
  }
}

// ==================== TELEGRAM ORDER ALERTS ====================

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
function cleanText(value, max = 100) {
  return String(value ?? "").replace(/[<>]/g, "").trim().slice(0, max);
}
function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
// ==================== PROXY ENCRYPT/DECRYPT HELPERS ====================
function encryptSecret(text) {
  const key = Buffer.from(process.env.ENCRYPTION_KEY, "hex");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString("base64");
}

function decryptSecret(payload) {
  const key = Buffer.from(process.env.ENCRYPTION_KEY, "hex");
  const data = Buffer.from(payload, "base64");
  const iv = data.subarray(0, 12);
  const authTag = data.subarray(12, 28);
  const encrypted = data.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}
// ==================== PANEL (MANUAL) VPS HELPERS ====================
const PANEL_LINKS = {
  oceanvps: "https://www.oceanvps.in/",
  hosthell: "https://hosthell.com/access-server",
};

function buildPanelFields(body, keepOldPassword = false) {
  const provider = body.panelProvider;
  if (!PANEL_LINKS[provider]) {
    return { panelProvider: "none", panelUsername: "", panelPasswordEnc: "" };
  }
  const fields = {
    panelProvider: provider,
    panelUsername: String(body.panelUsername || "").trim(),
  };
  const pw = String(body.panelPassword || "").trim();
  if (pw) fields.panelPasswordEnc = encryptSecret(pw);
  else if (!keepOldPassword) fields.panelPasswordEnc = "";
  return fields;
}

function serializeOrderForUser(order) {
  const o = order.toObject ? order.toObject() : order;
  if (o.panelProvider && o.panelProvider !== "none") {
    o.panelUrl = PANEL_LINKS[o.panelProvider];
    try {
      o.panelPassword = o.panelPasswordEnc ? decryptSecret(o.panelPasswordEnc) : "";
    } catch (e) {
      o.panelPassword = "";
    }
  }
  delete o.panelPasswordEnc;
  delete o.shareTokenHash;
  delete o.pwSetValueEnc;
  delete o.sbLastError;
  return o;
}

// ==================== USER-SERVER PROXY SETUP (Squid) ====================

// Server par SSH se login karke uska OS pata karta hai (install se pehle)
async function detectServerOS({ ip, username, password }) {
  const ssh = new NodeSSH();
  await ssh.connect({ host: ip, username, password, readyTimeout: 30000 });
  const result = await ssh.execCommand(
    "cat /etc/os-release | grep ^ID= | cut -d'=' -f2 | tr -d '\"'"
  );
  ssh.dispose();
  return { os: (result.stdout || "unknown").trim() || "unknown" };
}

// Ab ye function proxy username/password KHUD generate nahi karta —
// bahar se (user ke chune hue ya random generate hue) le leta hai
async function setupProxyOnServer({ ip, username, password, proxyUsername, proxyPassword, forceReinstall }) {
  const ssh = new NodeSSH();
  await ssh.connect({ host: ip, username, password, readyTimeout: 30000 });

  try {
    const run = (cmd) => ssh.execCommand(cmd);

    if (forceReinstall) {
      await run("command -v squid-uninstall >/dev/null 2>&1 && squid-uninstall || true");
    }

    // wget na ho to pehle install karo
    await run(
      "command -v wget >/dev/null 2>&1 || { " +
      "if command -v apt-get >/dev/null 2>&1; then apt-get update -y >/dev/null 2>&1; apt-get install -y wget >/dev/null 2>&1; " +
      "elif command -v dnf >/dev/null 2>&1; then dnf install -y wget >/dev/null 2>&1; " +
      "elif command -v yum >/dev/null 2>&1; then yum install -y wget >/dev/null 2>&1; fi; }"
    );

    const installResult = await run(
      "wget -q https://raw.githubusercontent.com/serverok/squid-proxy-installer/master/squid3-install.sh -O /root/squid3-install.sh && bash /root/squid3-install.sh"
    );

    const outputText = (installResult.stdout || "") + (installResult.stderr || "");
    if (/already installed/i.test(outputText)) {
      const err = new Error("Squid pehle se installed hai is server par.");
      err.alreadyInstalled = true;
      throw err;
    }
    if (installResult.code !== 0) {
      throw new Error(
        `Squid install fail hua (exit code: ${installResult.code}):\nSTDOUT: ${installResult.stdout || "(khaali)"}\nSTDERR: ${installResult.stderr || "(khaali)"}`
      );
    }

    // htpasswd na ho to install karo
    await run(
      "command -v htpasswd >/dev/null 2>&1 || { " +
      "if command -v apt-get >/dev/null 2>&1; then apt-get install -y apache2-utils >/dev/null 2>&1; " +
      "elif command -v dnf >/dev/null 2>&1; then dnf install -y httpd-tools >/dev/null 2>&1; " +
      "elif command -v yum >/dev/null 2>&1; then yum install -y httpd-tools >/dev/null 2>&1; fi; }"
    );

    const userResult = await run(
      `htpasswd -b -c /etc/squid/passwd ${shq(proxyUsername)} ${shq(proxyPassword)}`
    );
    if (userResult.code !== 0) {
      throw new Error(`User add nahi ho paya:\n${userResult.stderr}`);
    }

    // Firewall me sirf port 3128 kholo (firewall band nahi karte)
    await run(
      "if command -v ufw >/dev/null 2>&1; then ufw allow 3128/tcp >/dev/null 2>&1 || true; fi; " +
      "if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then " +
      "firewall-cmd --permanent --add-port=3128/tcp >/dev/null 2>&1; firewall-cmd --reload >/dev/null 2>&1; fi; " +
      "if command -v iptables >/dev/null 2>&1; then " +
      "iptables -C INPUT -p tcp --dport 3128 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport 3128 -j ACCEPT 2>/dev/null || true; fi"
    );

    // reload ki jagah restart + enable
    await run("systemctl enable squid >/dev/null 2>&1; systemctl restart squid || service squid restart");

    // Check karo ki port 3128 sach me listen kar raha hai
    const check = await run("sleep 3; (ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -E ':3128\\b'");
    if (!check.stdout || !check.stdout.includes("3128")) {
      const why = await run("systemctl status squid --no-pager 2>&1 | tail -n 15; squid -k parse 2>&1 | tail -n 10");
      throw new Error(`Squid chal nahi raha (port 3128 listen nahi kar raha):\n${why.stdout || why.stderr || "(koi detail nahi)"}`);
    }

    return { proxyIp: ip, proxyPort: 3128, proxyUsername, proxyPassword };
  } finally {
    ssh.dispose();
  }
}

// Ek chat id ko ek message bhejta hai (single request)
function sendTelegramMessageToChat(token, chatId, text) {
  const payload = JSON.stringify({
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });

  const options = {
    hostname: "api.telegram.org",
    path: `/bot${token}/sendMessage`,
    method: "POST",
    family: 4,
    timeout: 15000,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
    },
  };

  const req = https.request(options, (res) => {
    let data = "";
    res.on("data", (chunk) => (data += chunk));
    res.on("end", () => {
      if (res.statusCode >= 400) {
        console.error(`Telegram alert failed (chat ${chatId}):`, res.statusCode, data);
      }
    });
  });

  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", (err) =>
    console.error(`Telegram alert error (chat ${chatId}):`, err.code || "", err.message || "", err.errors ? err.errors.map((e) => e.code).join(",") : "")
  );
  req.write(payload);
  req.end();
}

// Saare admins ko ek saath bhejta hai — TELEGRAM_ADMIN_CHAT_ID me jitne bhi
// comma-separated chat ids hon, sabko same message chala jaata hai.
function sendTelegramMessage(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const rawChatIds = process.env.TELEGRAM_ADMIN_CHAT_ID;

  if (!token || !rawChatIds) {
    console.warn("Telegram alert skipped: TELEGRAM_BOT_TOKEN / TELEGRAM_ADMIN_CHAT_ID set nahi hai.");
    return;
  }

  const chatIds = rawChatIds
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  chatIds.forEach((chatId) => sendTelegramMessageToChat(token, chatId, text));
}

// Naya order confirm hote hi admin ko bhejne wala message banata hai
function buildOrderAlertMessage({ user, order, isManual = false }) {
  const categoryLabel = order.category === "linux" ? "🐧 Linux IP" : "🖥️ VPS";

  const lines = [
    isManual ? `🛠️ <b>Manual Order (Admin Created)</b>` : `🛒 <b>Naya Order Mila!</b>`,
    ``,
    `${categoryLabel} <b>Order</b>`,
    `👤 <b>Naam:</b> ${escapeHtml(user?.name)}`,
    `📧 <b>Email:</b> ${escapeHtml(user?.email)}`,
    `🌐 <b>Plan / IP:</b> ${escapeHtml(order.nameOrIp || order.planName)}`,
    `💾 <b>RAM:</b> ${escapeHtml(order.ram || "-")}`,
    `💰 <b>Price:</b> ₹${order.price}`,
  ];

  if (order.couponCode) {
    lines.push(`🏷️ <b>Coupon:</b> ${escapeHtml(order.couponCode)} (−₹${order.discountAmount})`);
  } else {
    lines.push(`🏷️ <b>Coupon:</b> Koi nahi`);
  }

  lines.push(`✅ <b>Final Paid:</b> ₹${order.finalAmount}`);
    if (order.walletUsed > 0) {
    lines.push(`💰 <b>Wallet se kata:</b> ₹${order.walletUsed}`);
    lines.push(`💳 <b>Gateway/QR se aaya:</b> ₹${order.finalAmount - order.walletUsed}`);
  }
  lines.push(``);
  const gatewayLabels = { cashfree: "Cashfree", razorpay: "Razorpay", wallet: "Wallet", manual: "Manual" };
  const gatewayLabel = gatewayLabels[order.paymentGateway] || "Razorpay";
  const paymentId =
    order.paymentGateway === "cashfree" ? order.cfPaymentId :
    order.paymentGateway === "razorpay" ? order.razorpayPaymentId : "";
  lines.push(`💳 <b>Gateway:</b> ${gatewayLabel}`);
  lines.push(`🧾 <b>Payment ID:</b> <code>${escapeHtml(paymentId || "-")}</code>`);
  lines.push(`🆔 <b>Order ID:</b> <code>${escapeHtml(order._id)}</code>`);

  return lines.join("\n");
}
// Wallet recharge hone par admin ko alert message banata hai
function buildWalletRechargeAlertMessage({ user, amount, newBalance, paymentId }) {
  const lines = [
    `💰 <b>Wallet Recharge Hua!</b>`,
    ``,
    `👤 <b>Naam:</b> ${escapeHtml(user?.name)}`,
    `📧 <b>Email:</b> ${escapeHtml(user?.email)}`,
    `➕ <b>Amount Added:</b> ₹${amount}`,
    `💳 <b>Gateway:</b> Razorpay`,
    `🧾 <b>Payment ID:</b> <code>${escapeHtml(paymentId || "-")}</code>`,
    `💰 <b>Naya Wallet Balance:</b> ₹${newBalance}`,
  ];
  return lines.join("\n");
}

// ==================== SCHEMAS ====================
const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true },
    password: { type: String, required: true },
    phone: { type: String },
    role: { type: String, enum: ["user", "seller", "admin"], default: "user" },
        lastLoginAt: { type: Date },
    lastSeenAt: { type: Date },
  },
  { timestamps: true }
);
const User = mongoose.model("User", userSchema);

const orderSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    planName: { type: String, required: true },
    category: { type: String, enum: ["vps", "linux"], default: "vps" }, // vps ya linux
    vpsId: { type: String },
    nameOrIp: { type: String }, // plan ka listed IP/name jo user ne khareeda
    ram: { type: String },
    price: { type: Number, required: true }, // original plan price (before discount)
    // ---- coupon info ----
    couponCode: { type: String },
    discountAmount: { type: Number, default: 0 },
    finalAmount: { type: Number }, // price - discountAmount (jo actually charge hua)
        walletUsed: { type: Number, default: 0 },
    status: { type: String, default: "pending" }, // pending | active | delivered | cancelled
    // ---- payment info ----
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    cfOrderId: { type: String },
cfPaymentId: { type: String },
paymentGateway: { type: String, enum: ["razorpay", "cashfree", "wallet", "manual"], default: "razorpay" },
    paymentStatus: { type: String, default: "paid" }, // order sirf tabhi banta hai jab payment verify ho jaye
    // ---- delivery details (admin fill karega jab VPS actually deliver kare) ----
    deliveryIp: { type: String },
        deliveryPort: { type: String },
    deliveryUsername: { type: String },
    deliveryPassword: { type: String },
    deliveryOS: { type: String },
    deliveredAt: { type: Date },
    validityDays: { type: Number, default: 30 }, // kitne din ka plan hai
    expiresAt: { type: Date }, // deliveredAt + validityDays se calculate hota hai
    // ---- Format/Reinstall request tracking ----
    formatStatus: { type: String, enum: ["none", "pending"], default: "none" },
    formatRequestedAt: { type: Date },
    lastFormattedAt: { type: Date },
    formatReason: { type: String },
formatSolution: { type: String },
formatSeenByUser: { type: Boolean, default: true },
vmId: { type: Number, default: null },
mxVmId: { type: String, default: null },
pvVmId: { type: Number, default: null },
vzVmId: { type: Number, default: null },
panelProvider: { type: String, enum: ["none", "oceanvps", "hosthell"], default: "none" },
panelUsername: { type: String, default: "" },
panelPasswordEnc: { type: String, default: "" },
shareTokenHash: { type: String, index: true, sparse: true },
shareEnabled: { type: Boolean, default: false },
puttyInfo: { type: String, default: "" },
pwSetPending: { type: Boolean, default: false },
pwSetValueEnc: { type: String, default: "" },
pwSetAfter: { type: Date },
pwSetTries: { type: Number, default: 0 },
pwSetProvider: { type: String, enum: ["hh", "pv", ""], default: "" },
sbOrderId: { type: Number, default: null },
sbStatus: { type: String, default: "" },
sbLastError: { type: String, default: "" },
sbNextTry: { type: Date, default: null },
  },
  { timestamps: true }
);
// ==================== PURCHASE RECORD (HISTORY KI ALAG COPY) ====================
// Order delete ho jaye tab bhi ye record bacha rehta hai.
const purchaseRecordSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    purchasedAt: { type: Date },
    category: { type: String, default: "vps" },
    nameOrIp: String,
    planName: String,
    ram: String,
    deliveryIp: { type: String, default: "" },
    price: Number,
    finalAmount: Number,
    status: String,
    expiresAt: { type: Date, default: null },
    paymentGateway: String,
    couponCode: { type: String, default: "" },
    orderDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
  },
  { timestamps: true }
);
const PurchaseRecord = mongoose.model("PurchaseRecord", purchaseRecordSchema);

function purchaseRecordFields(o) {
  return {
    user: o.user,
    purchasedAt: o.createdAt,
    category: o.category,
    nameOrIp: o.nameOrIp,
    planName: o.planName,
    ram: o.ram,
    deliveryIp: o.deliveryIp || "",
    price: o.price,
    finalAmount: o.finalAmount,
    status: o.status,
    expiresAt: o.expiresAt || null,
    paymentGateway: o.paymentGateway,
    couponCode: o.couponCode || "",
  };
}

// Order ko DB se padh kar record update karta hai (order na mile to kuch nahi karta)
async function syncPurchaseRecord(orderId) {
  try {
    const o = await Order.findById(orderId).lean();
    if (!o) return;
    await PurchaseRecord.updateOne(
      { orderId: o._id },
      { $set: purchaseRecordFields(o) },
      { upsert: true }
    );
  } catch (e) {
    console.error("syncPurchaseRecord error:", e.message);
  }
}

// Order banne / badalne par record apne aap update hota hai
orderSchema.post("save", function (doc) {
  setTimeout(() => syncPurchaseRecord(doc._id), 1500);
});
orderSchema.post("findOneAndUpdate", function (doc) {
  if (doc) setTimeout(() => syncPurchaseRecord(doc._id), 500);
});
// Admin order delete kare to record DELETE NAHI hota, sirf "removed" mark hota hai
orderSchema.post("findOneAndDelete", function (doc) {
  if (doc) {
    PurchaseRecord.updateOne(
      { orderId: doc._id },
      { $set: { orderDeleted: true, deletedAt: new Date() } }
    ).catch(() => {});
  }
});

// Server start par jo purane orders abhi tak record me nahi hain, unko add karo
mongoose.connection.once("open", async () => {
  try {
    const orders = await Order.find().lean();
    if (!orders.length) return;
    await PurchaseRecord.bulkWrite(
      orders.map((o) => ({
        updateOne: {
          filter: { orderId: o._id },
          update: { $setOnInsert: purchaseRecordFields(o) },
          upsert: true,
        },
      })),
      { ordered: false }
    );
    console.log("PurchaseRecord backfill done ✅");
  } catch (e) {
    console.error("PurchaseRecord backfill error:", e.message);
  }
});
// ==================== END PURCHASE RECORD ====================
orderSchema.index(
  { razorpayPaymentId: 1 },
  { unique: true, partialFilterExpression: { razorpayPaymentId: { $type: "string" } } }
);
orderSchema.index(
  { cfOrderId: 1 },
  { unique: true, partialFilterExpression: { cfOrderId: { $type: "string" } } }
);
const Order = mongoose.model("Order", orderSchema);
// ==================== REBUILD PASSWORD AUTO-SET ====================
// Sirf letters + numbers (HostHeaven special character accept nahi karta)
function genVmPassword() {
  const U = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const L = "abcdefghijkmnopqrstuvwxyz";
  const D = "23456789";
  const pick = (set, n) => Array.from({ length: n }, () => set[crypto.randomInt(set.length)]);
  const chars = [...pick(U, 3), ...pick(L, 6), ...pick(D, 3)];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join(""); // 12 characters, e.g. "kP7mXq3dTa9w"
}

async function scheduleRebuildPassword(order, provider) {
  order.pwSetPending = true;
  order.pwSetValueEnc = encryptSecret(genVmPassword());
  order.pwSetAfter = new Date(Date.now() + 4 * 60 * 1000); // 3 min baad pehli koshish
  order.pwSetTries = 0;
  order.pwSetProvider = provider;
  await order.save();
}

async function applyVmPassword(order, pw) {
  let data;
  if (order.pwSetProvider === "pv") {
    await pvLogin();
    data = await pvApi(`/api/users/${pvUserId}/vms/${Number(order.pvVmId)}/password`, "PUT", { password: pw });
  } else {
    await getHostHeavenToken();
    data = await hostHeavenAPI(`/api/users/${hostHeavenUserId}/vms/${Number(order.vmId)}/password`, "PUT", { password: pw });
  }
  return /success|updated/i.test(data?.message || "");
}

let pwWorkerRunning = false;
async function processRebuildPasswords() {
  if (pwWorkerRunning || mongoose.connection.readyState !== 1) return;
  pwWorkerRunning = true;
  try {
    const list = await Order.find({ pwSetPending: true, pwSetAfter: { $lte: new Date() } }).limit(20);
    for (const o of list) {
      try {
        const pw = decryptSecret(o.pwSetValueEnc);
        if (!(await applyVmPassword(o, pw))) throw new Error("password set nahi hua");
        o.deliveryPassword = pw;
        o.pwSetPending = false;
        o.pwSetValueEnc = "";
        await o.save();
      } catch (e) {
        o.pwSetTries += 1;
        if (o.pwSetTries >= 16) {
          o.pwSetPending = false;
          o.pwSetValueEnc = "";
          try {
            sendTelegramMessage(`⚠️ <b>Rebuild ke baad password set fail</b>\nOrder: <code>${escapeHtml(o._id)}</code>\nIP: ${escapeHtml(o.deliveryIp || "-")}\nPanel se password dekh ke manually update karo.`);
          } catch (_) {}
        } else {
          o.pwSetAfter = new Date(Date.now() + 30 * 1000);
        }
        await o.save();
      }
    }
  } catch (err) {
    console.error("processRebuildPasswords error:", err.message);
  } finally {
    pwWorkerRunning = false;
  }
}
mongoose.connection.once("open", () => setInterval(processRebuildPasswords, 30 * 1000));
// ==================== END REBUILD PASSWORD AUTO-SET ====================

const vpsPlanSchema = new mongoose.Schema(
  {
    vpsId: { type: String, required: true, unique: true },
    nameOrIp: { type: String, required: true },
    label: { type: String },
    company: { type: String, default: "Manual Delivery" },
    ramOptions: [
      {
        ram: { type: String, required: true },
        price: { type: Number, required: true },
        sellerPrice: { type: Number, default: null }, // seller ke liye special (kam) rate — optional
        available: { type: Boolean, default: true },
        stockQty: { type: Number, default: null },
      },
    ],
    available: { type: Boolean, default: true },
    stockQty: { type: Number, default: null }, // ✅ NAYA — pura plan ka shared stock pool (null = unlimited)
        manualStockQty: { type: Number, default: 0 }, // pool ke bahar, manual delivery ke liye stock
    bestSeller: { type: Boolean, default: false }, // admin manually marks this as "Most Demanded"
    pinnedPosition: { type: Boolean, default: false }, // true = out-of-stock hone par bhi neeche mat bhejo, jahan set kiya hai wahi dikhao
    category: { type: String, enum: ["vps", "linux"], default: "vps" }, // "vps" ya "linux"
    sortOrder: { type: Number, default: 0 },
    isTrial: { type: Boolean, default: false },
    sbPlanId: { type: Number, default: null },
sbOs: { type: [String], default: [] },
sbDisabled: { type: Boolean, default: false },
sbFixedPrice: { type: Number, default: 0 },
sbGroup: { type: String, default: "" },
sbItems: { type: Array, default: [] },
  },
  { timestamps: true }
);
const VpsPlan = mongoose.model("VpsPlan", vpsPlanSchema);

// ---- Coupon codes (admin banata hai) ----
const couponSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    discountType: { type: String, enum: ["flat", "percent"], required: true }, // flat = ₹ off, percent = % off
    discountValue: { type: Number, required: true }, // flat: amount, percent: 1-100
    maxDiscountAmount: { type: Number }, // percent type ke liye upper cap (optional)
    minOrderAmount: { type: Number, default: 0 }, // is amount se kam order pe coupon nahi chalega
    usageLimit: { type: Number }, // total kitni baar use ho sakta hai (null = unlimited)
    usedCount: { type: Number, default: 0 },
    perUserLimit: { type: Number, default: 1 }, // ek user kitni baar use kar sakta hai
    expiresAt: { type: Date }, // null = kabhi expire nahi hoga
    active: { type: Boolean, default: true },
        category: { type: String, enum: ["vps", "linux", "both"], default: "both" },
    allowedRole: { type: String, enum: ["user", "seller", "both"], default: "both" },
    assignedToEmail: { type: String, lowercase: true, trim: true, default: null },
    assignedToVpsId: { type: String, default: null },
        vpsDiscounts: [
      {
        _id: false,
        vpsId: { type: String, required: true },
        discountValue: { type: Number, required: true, min: 1 },
      },
    ],
  },
  { timestamps: true }
);
const Coupon = mongoose.model("Coupon", couponSchema);

// ---- Payment abhi pending hai, ye temporary record hai jab tak Razorpay confirm na kare ----
// 15 min me khud expire ho jayega agar user payment complete nahi karta (TTL index)
const pendingPaymentSchema = new mongoose.Schema(
  {
    razorpayOrderId: { type: String, unique: true, sparse: true },
cfOrderId: { type: String, unique: true, sparse: true },
paymentGateway: { type: String, enum: ["razorpay", "cashfree", "wallet"], default: "razorpay" },
type: { type: String, enum: ["new", "renewal"], default: "new" },
renewOrderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order" },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    vpsId: { type: String, required: true },
    nameOrIp: { type: String },
    planName: { type: String, required: true },
    category: { type: String, enum: ["vps", "linux"], default: "vps" },
    ram: { type: String, required: true },
    price: { type: Number, required: true }, // original price
    couponCode: { type: String },
    discountAmount: { type: Number, default: 0 },
    finalAmount: { type: Number, required: true }, // jo actually charge hua (Razorpay amount)
        walletUsed: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now, expires: 900 }, // 900s = 15 min TTL
  }
);
const PendingPayment = mongoose.model("PendingPayment", pendingPaymentSchema);
// ==================== RENEWAL SCHEMA ====================
const renewalSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true },
    nameOrIp: String,
    deliveryIp: String,
    ram: String,
    category: { type: String, enum: ["vps", "linux"], default: "vps" },
    price: { type: Number, required: true },
    originalPrice: Number,
    couponCode: String,
    discountAmount: { type: Number, default: 0 },
    days: { type: Number, default: 30 },
    paymentGateway: { type: String, enum: ["razorpay", "cashfree", "wallet"] },
    razorpayOrderId: String,
    razorpayPaymentId: String,
    cfOrderId: String,
    cfPaymentId: String,
    status: { type: String, enum: ["pending", "done", "cancelled"], default: "pending" },
    previousExpiresAt: Date,
    newExpiresAt: Date,
    completedAt: Date,
  },
  { timestamps: true }
);
renewalSchema.index({ order: 1 }, { unique: true, partialFilterExpression: { status: "pending" } });
renewalSchema.index({ razorpayPaymentId: 1 }, { unique: true, sparse: true });
renewalSchema.index({ cfOrderId: 1 }, { unique: true, sparse: true });
const Renewal = mongoose.model("Renewal", renewalSchema);
// ==================== PASSWORD RESET OTP SCHEMA ====================
// 10 min me khud delete ho jayega (TTL index) — jaisa PendingPayment karta hai
const passwordResetOtpSchema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true },
  otpHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now, expires: 600 },
});
const PasswordResetOtp = mongoose.model("PasswordResetOtp", passwordResetOtpSchema);
// ==================== NOTICE SCHEMA ====================
const noticeSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    message: { type: String, required: true },
    category: { type: String, enum: ["vps", "linux", "all"], default: "all" },
    active: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);
const Notice = mongoose.model("Notice", noticeSchema);
noticeSchema.index({ active: 1, category: 1, createdAt: -1 });
// ==================== DASHBOARD NOTICE SCHEMA (Personal / Targeted Announcement) ====================
const dashboardNoticeSchema = new mongoose.Schema(
  {
    title: { type: String, required: true },
    message: { type: String, required: true },
    targetEmail: { type: String, lowercase: true, trim: true, default: null },
    active: { type: Boolean, default: true },
    showOnVpsPage: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);
const DashboardNotice = mongoose.model("DashboardNotice", dashboardNoticeSchema);
dashboardNoticeSchema.index({ active: 1, targetEmail: 1, createdAt: -1 });

// ==================== WALLET SCHEMAS ====================
const walletSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    balance: { type: Number, default: 0 },
  },
  { timestamps: true }
);
const Wallet = mongoose.model("Wallet", walletSchema);

const walletTransactionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, enum: ["credit", "debit", "refund"], required: true },
    amount: { type: Number, required: true },
    description: { type: String, default: "" },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order" }, // agar wallet se VPS khareeda
    adminId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null }, // ✅ NAYA
    status: { type: String, enum: ["pending", "completed", "failed"], default: "completed" },
  },
  { timestamps: true }
);
walletTransactionSchema.index({ razorpayPaymentId: 1 }, { unique: true, sparse: true });
const WalletTransaction = mongoose.model("WalletTransaction", walletTransactionSchema);
const proxyServerSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    ip: { type: String, required: true, trim: true },
    sshUsername: { type: String, required: true, trim: true },
    sshPasswordEncrypted: { type: String, required: true },
    proxyPort: { type: Number },
    proxyUsername: { type: String },
    proxyPasswordEncrypted: { type: String },
    status: { type: String, enum: ["connecting", "active", "failed"], default: "connecting" },
    lastError: { type: String },
  },
  { timestamps: true }
);
const ProxyServer = mongoose.model("ProxyServer", proxyServerSchema);
// ==================== PROXY USAGE LOG (24-HOUR AUTO-DELETE) ====================
function getIpSeries(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.x`;
  return ip || "-";
}

const proxyUsageLogSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  ip: { type: String, required: true, trim: true },
  ipSeries: { type: String },
  sshUsername: { type: String, trim: true },
  action: { type: String, enum: ["detect", "install"], required: true },
  status: { type: String, enum: ["success", "failed"], required: true },
  errorMessage: { type: String },
  createdAt: { type: Date, default: Date.now, expires: 86400 }, // 24 hours TTL
});
const ProxyUsageLog = mongoose.model("ProxyUsageLog", proxyUsageLogSchema);
// ==================== PURCHASE ACTIVITY LOG (1-HOUR AUTO-DELETE) ====================
const purchaseActivitySchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  category: { type: String, enum: ["vps", "linux"], default: "vps" },
  vpsId: { type: String },
  nameOrIp: { type: String },
  ram: { type: String },
  gateway: { type: String },
  stage: {
    type: String,
    enum: ["selected", "coupon", "create-payment", "verify-payment", "wallet-recharge"],
    required: true,
  },
  status: { type: String, enum: ["success", "failed"], required: true },
  message: { type: String },
  amount: { type: Number },
  createdAt: { type: Date, default: Date.now, expires: 3600 }, // 1 hour TTL
});
const PurchaseActivity = mongoose.model("PurchaseActivity", purchaseActivitySchema);

function logPurchaseActivity(data) {
  PurchaseActivity.create(data).catch((e) =>
    console.error("Purchase activity log error:", e.message)
  );
}
// ==================== STOCK HOLD ====================
const HOLD_SECONDS = 300; // 3 minute
const stockHoldSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    vpsId: { type: String, required: true },
    category: { type: String, enum: ["vps", "linux"], default: "vps" },
    released: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true, expires: 0 },
  },
  { timestamps: true }
);
const StockHold = mongoose.model("StockHold", stockHoldSchema);

const planLocks = new Map();
function withPlanLock(key, fn) {
  const prev = planLocks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  planLocks.set(key, run.catch(() => {}));
  return run;
}

async function countActiveHolds(vpsId, category, excludeUserId) {
  const holds = await StockHold.find({
    vpsId, category, released: false,
    expiresAt: { $gt: new Date() },
    user: { $ne: excludeUserId },
  });
  let n = 0;
  for (const h of holds) {
    const bought = await Order.exists({ user: h.user, vpsId, createdAt: { $gte: h.createdAt } });
    if (bought) { h.released = true; await h.save(); }
    else n++;
  }
  return n;
}

async function reserveStock(userId, plan, cat) {
  return withPlanLock(`${cat}:${plan.vpsId}`, async () => {
    const fresh = await VpsPlan.findOne({ vpsId: plan.vpsId, category: cat });
    if (!fresh || fresh.stockQty == null) return { ok: true }; // unlimited
    await StockHold.updateMany(
      { user: userId, vpsId: plan.vpsId, category: cat, released: false },
      { released: true }
    );
    const held = await countActiveHolds(plan.vpsId, cat, userId);
    if (fresh.stockQty - held <= 0) return { ok: false };
    await StockHold.create({
      user: userId, vpsId: plan.vpsId, category: cat,
      expiresAt: new Date(Date.now() + HOLD_SECONDS * 1000),
    });
    return { ok: true };
  });
}

// ==================== MIDDLEWARE (auth check) ====================
const seenCache = new Map(); // har user ka last DB-update time (DB pe load kam rakhne ke liye)
const protect = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Login required. Token nahi mila." });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = decoded.id;
        const _last = seenCache.get(decoded.id) || 0;
    if (Date.now() - _last > 120000) {
      seenCache.set(decoded.id, Date.now());
      User.updateOne({ _id: decoded.id }, { lastSeenAt: new Date() }).catch(() => {});
    }
    next();
  } catch (err) {
        if (err.name === "JsonWebTokenError") {
      securityAlert("fake_jwt_token", req, null, err.message, { cooldownMs: 300000 });
    }
    return res.status(401).json({ message: "Token invalid ya expire ho gaya." });
  }
};

// ==================== MIDDLEWARE (admin check) ====================
const isAdmin = async (req, res, next) => {
  try {
    const user = await User.findById(req.userId);
    if (!user || user.role !== "admin") {
            securityAlert("admin_route_access_attempt", req, user || req.userId, "Non-admin ne admin route hit kiya", { key: String(req.userId) });
      return res.status(403).json({ message: "Sirf admin ke liye access hai." });
    }
    next();
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
};
// ==================== VM CONTROL LOCK (ADMIN SWITCH) ====================
const VM_CONTROL_KEYS = ["start", "stop", "reboot", "password", "rebuild", "network"];

const vmControlSettingSchema = new mongoose.Schema(
  {
    key: { type: String, default: "vm_controls", unique: true },
    disabled: { type: mongoose.Schema.Types.Mixed, default: {} },
    notice: { type: String, default: "" },
  },
  { timestamps: true }
);
const VmControlSetting = mongoose.model("VmControlSetting", vmControlSettingSchema);

async function getVmControlSettings() {
  const doc = await VmControlSetting.findOne({ key: "vm_controls" }).lean();
  const disabled = {};
  VM_CONTROL_KEYS.forEach((k) => { disabled[k] = !!(doc && doc.disabled && doc.disabled[k]); });
  return { disabled, notice: (doc && doc.notice) || "" };
}

const guardVm = (feature) => async (req, res, next) => {
  try {
    const key = typeof feature === "function" ? feature(req) : feature;
    if (!VM_CONTROL_KEYS.includes(key)) return next();
    const s = await getVmControlSettings();
    if (s.disabled[key]) {
      return res.status(423).json({
        success: false,
        locked: true,
        message: s.notice || "Ye feature abhi admin ne band kiya hua hai.",
      });
    }
    next();
  } catch (e) {
    next();
  }
};
const actionKey = (req) => req.body && req.body.action;

app.get("/api/vm-controls", protect, async (req, res) => {
  try { res.json(await getVmControlSettings()); }
  catch (e) { res.status(500).json({ message: "Server error" }); }
});

app.get("/api/admin/vm-controls", protect, isAdmin, async (req, res) => {
  try { res.json(await getVmControlSettings()); }
  catch (e) { res.status(500).json({ message: "Server error" }); }
});

app.put("/api/admin/vm-controls", protect, isAdmin, async (req, res) => {
  try {
    const input = req.body.disabled || {};
    const disabled = {};
    VM_CONTROL_KEYS.forEach((k) => { disabled[k] = input[k] === true; });
    const notice = String(req.body.notice || "").trim().slice(0, 500);

    await VmControlSetting.findOneAndUpdate(
      { key: "vm_controls" },
      { disabled, notice },
      { upsert: true, new: true }
    );

    const off = VM_CONTROL_KEYS.filter((k) => disabled[k]);
    try {
      sendTelegramMessage(
        `🔒 <b>VM Controls Updated</b>\n\nBand: ${off.length ? off.join(", ") : "Koi nahi (sab chalu)"}\n📝 Notice: ${escapeHtml(notice || "-")}`
      );
    } catch (e) {}

    res.json({ message: "Settings save ho gayi.", disabled, notice });
  } catch (e) {
    res.status(500).json({ message: "Server error", error: e.message });
  }
});
// ==================== END VM CONTROL LOCK ====================
// ==================== VM AUTO LOCK (DAILY SCHEDULE) ====================
// Roz IST time par VM controls lock aur unlock karta hai
function parseHHMM(value, fallback) {
  const re = /^([01]?\d|2[0-3]):([0-5]\d)$/;
  const m = re.exec(String(value || "").trim()) || re.exec(fallback);
  return {
    mins: Number(m[1]) * 60 + Number(m[2]),
    label: `${m[1].padStart(2, "0")}:${m[2]}`,
  };
}

const VM_AUTO_ENABLED = String(process.env.VM_AUTO_LOCK || "on").toLowerCase() !== "off";
const VM_AUTO_START = parseHHMM(process.env.VM_AUTO_LOCK_START, "09:00");
const VM_AUTO_END = parseHHMM(process.env.VM_AUTO_LOCK_END, "11:15");

// Lock ke time users ko ye message dikhega
const VM_AUTO_NOTICE = `VM controls abhi band hain. ${VM_AUTO_END.label} (IST) ke baad chalu honge.`;

const vmAutoLockSchema = new mongoose.Schema(
  {
    key: { type: String, default: "daily", unique: true },
    active: { type: Boolean, default: false },      // abhi auto lock laga hua hai?
    lastRun: { type: String, default: "" },         // ek din me ek hi baar lock
    prevDisabled: { type: mongoose.Schema.Types.Mixed, default: {} }, // lock se pehle ki setting
    prevNotice: { type: String, default: "" },
  },
  { timestamps: true }
);
const VmAutoLock = mongoose.model("VmAutoLock", vmAutoLockSchema);

// Server kisi bhi country me ho, time hamesha India ka lega
function getIstNow() {
  const ist = new Date(Date.now() + 330 * 60 * 1000); // UTC + 5:30
  return {
    date: ist.toISOString().slice(0, 10),
    mins: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
  };
}

let vmAutoRunning = false;
async function runVmAutoLock() {
  if (vmAutoRunning || mongoose.connection.readyState !== 1) return;
  vmAutoRunning = true;
  try {
    const now = getIstNow();
    const inWindow =
      VM_AUTO_ENABLED && now.mins >= VM_AUTO_START.mins && now.mins < VM_AUTO_END.mins;
    const runId = `${now.date} ${VM_AUTO_START.label}-${VM_AUTO_END.label}`;

    const state = (await VmAutoLock.findOne({ key: "daily" })) || new VmAutoLock({ key: "daily" });
    const timeText = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });

    if (inWindow && state.lastRun !== runId) {
      // ---------- LOCK ----------
      // Pehle purani setting save karo, taaki baad me wapas la sakein
      if (!state.active) {
        const current = await getVmControlSettings();
        state.prevDisabled = current.disabled;
        state.prevNotice = current.notice;
        state.active = true;
        await state.save();
      }

      const disabled = {};
      VM_CONTROL_KEYS.forEach((k) => { disabled[k] = true; });

      await VmControlSetting.findOneAndUpdate(
        { key: "vm_controls" },
        { disabled, notice: VM_AUTO_NOTICE },
        { upsert: true }
      );

      state.lastRun = runId;
      await state.save();

      console.log("VM auto lock ON 🔒");
      sendTelegramMessage(
        `🔒 <b>VM Controls Auto LOCK</b>\n\nBand: ${VM_CONTROL_KEYS.join(", ")}\n⏰ Auto unlock: ${VM_AUTO_END.label} IST\n🕒 ${escapeHtml(timeText)}`
      );
    } else if (!inWindow && state.active) {
      // ---------- UNLOCK (lock se pehle wali setting wapas) ----------
      const disabled = {};
      VM_CONTROL_KEYS.forEach((k) => {
        disabled[k] = !!(state.prevDisabled && state.prevDisabled[k]);
      });

      await VmControlSetting.findOneAndUpdate(
        { key: "vm_controls" },
        { disabled, notice: state.prevNotice || "" },
        { upsert: true }
      );

      state.active = false;
      await state.save();

      const stillOff = VM_CONTROL_KEYS.filter((k) => disabled[k]);
      console.log("VM auto lock OFF 🔓");
      sendTelegramMessage(
        `🔓 <b>VM Controls Auto UNLOCK</b>\n\n${
          stillOff.length
            ? `Ye pehle se manual band the, isliye band hi hain: ${stillOff.join(", ")}`
            : "✅ Sab controls chalu ho gaye."
        }\n🕒 ${escapeHtml(timeText)}`
      );
    }
  } catch (err) {
    console.error("runVmAutoLock error:", err.message);
  } finally {
    vmAutoRunning = false;
  }
}

mongoose.connection.once("open", () => {
  console.log(
    `VM auto lock: ${VM_AUTO_ENABLED ? "ON" : "OFF"} (${VM_AUTO_START.label} - ${VM_AUTO_END.label} IST)`
  );
  runVmAutoLock();
  setInterval(runVmAutoLock, 20 * 1000); // har 20 second me check
});
// ==================== END VM AUTO LOCK ====================
// ==================== PAYMENT GATEWAY LOCK ====================
const GATEWAY_KEYS = ["razorpay", "cashfree"];

const gatewaySettingSchema = new mongoose.Schema(
  {
    key: { type: String, default: "gateways", unique: true },
    disabled: { type: mongoose.Schema.Types.Mixed, default: {} },
    notice: { type: String, default: "" },
  },
  { timestamps: true }
);
const GatewaySetting = mongoose.model("GatewaySetting", gatewaySettingSchema);

async function getGatewaySettings() {
  const doc = await GatewaySetting.findOne({ key: "gateways" }).lean();
  const disabled = {};
  GATEWAY_KEYS.forEach((k) => { disabled[k] = !!(doc && doc.disabled && doc.disabled[k]); });
  return { disabled, notice: (doc && doc.notice) || "" };
}

// Agar gateway band hai to message return karta hai, warna null
async function gatewayBlocked(gateway) {
  if (!GATEWAY_KEYS.includes(gateway)) return null; // wallet ko kabhi mat roko
  const s = await getGatewaySettings();
  return s.disabled[gateway]
    ? (s.notice || "Ye payment method abhi band hai. Dusra method use karo.")
    : null;
}

// PUBLIC: user side ko batane ke liye kaun sa gateway band hai
app.get("/api/payment-gateways", async (req, res) => {
  try { res.json(await getGatewaySettings()); }
  catch (e) { res.status(500).json({ message: "Server error" }); }
});

// ADMIN: settings dekho
app.get("/api/admin/payment-gateways", protect, isAdmin, async (req, res) => {
  try { res.json(await getGatewaySettings()); }
  catch (e) { res.status(500).json({ message: "Server error" }); }
});

// ADMIN: settings save karo
app.put("/api/admin/payment-gateways", protect, isAdmin, async (req, res) => {
  try {
    const input = req.body.disabled || {};
    const disabled = {};
    GATEWAY_KEYS.forEach((k) => { disabled[k] = input[k] === true; });
    const notice = String(req.body.notice || "").trim().slice(0, 300);

    await GatewaySetting.findOneAndUpdate(
      { key: "gateways" },
      { disabled, notice },
      { upsert: true, new: true }
    );

    try {
      const off = GATEWAY_KEYS.filter((k) => disabled[k]);
      sendTelegramMessage(
        `💳 <b>Payment Gateway Lock Updated</b>\n\nBand: ${off.length ? off.join(", ") : "Koi nahi (sab chalu)"}\n📝 Notice: ${escapeHtml(notice || "-")}`
      );
    } catch (e) {}

    res.json({ message: "Save ho gaya.", disabled, notice });
  } catch (e) {
    res.status(500).json({ message: "Server error", error: e.message });
  }
});
// ==================== END PAYMENT GATEWAY LOCK ====================
app.get("/api/admin/maintenance", protect, isAdmin, async (req, res) => {
  maintCache.at = 0;
  const m = await getMaintenance();
  res.json({ enabled: m.enabled, message: m.message });
});

app.put("/api/admin/maintenance", protect, isAdmin, async (req, res) => {
  try {
    const enabled = req.body.enabled === true;
    const message = String(req.body.message || "").trim().slice(0, 300) ||
      "Server under maintenance. Thodi der baad aana.";
    await Maintenance.findOneAndUpdate(
      { key: "site" },
      { enabled, message },
      { upsert: true, new: true }
    );
    maintCache = { enabled, message, at: Date.now() };
    res.json({ message: enabled ? "Maintenance ON" : "Maintenance OFF", enabled, message });
  } catch (e) {
    res.status(500).json({ message: "Server error", error: e.message });
  }
});

// ==================== SECRET (.env) COUPONS ====================
// Ye coupons DATABASE me kabhi save nahi hote — sirf .env se load hote hain.
// Isliye ye admin panel ya /api/admin/coupons se kabhi dikhega nahi, na koi DB
// dekh ke inko dhoond sakta hai. Jitne chaho utne SECRET_COUPON_<n>_CODE /
// SECRET_COUPON_<n>_DISCOUNT pairs .env me daal do (n = 1, 2, 3...).
function loadSecretCoupons() {
  const list = [];
  for (let i = 1; i <= 20; i++) {
    const code = process.env[`SECRET_COUPON_${i}_CODE`];
    const discount = process.env[`SECRET_COUPON_${i}_DISCOUNT`];
    if (code && discount) {
      list.push({ code: code.trim().toUpperCase(), discountValue: Number(discount) });
    }
  }
  return list;
}
const SECRET_COUPONS = loadSecretCoupons();
const SECRET_COUPON_PER_USER_LIMIT = 1; // har user isko sirf 1 baar use kar sakta hai

// ==================== SELLER PRICE HELPER ====================
// User ka role dekh kar sahi price return karta hai.
// Seller ho AUR admin ne is RAM option ke liye sellerPrice set kiya ho, tabhi
// sellerPrice milega — warna hamesha normal price hi milega (fail-safe default).
function getEffectivePrice(ramOption, userRole) {
  if (
    userRole === "seller" &&
    ramOption.sellerPrice != null &&
    Number(ramOption.sellerPrice) > 0
  ) {
    return Number(ramOption.sellerPrice);
  }
  return Number(ramOption.price);
}
// ==================== RENEWAL HELPERS ====================
const RENEW_WINDOW_DAYS = 5;
const RENEWAL_DAYS = 30;

function renewalEligibility(order) {
  if (!["delivered", "active"].includes(order.status)) return "Ye order active nahi hai.";
  if (!order.expiresAt) return "Is order ki expiry set nahi hai.";
  const daysLeft = Math.ceil((new Date(order.expiresAt) - Date.now()) / 86400000);
  if (daysLeft > RENEW_WINDOW_DAYS) return `Renewal expiry se ${RENEW_WINDOW_DAYS} din pehle khulega.`;
  return null;
}

async function getRenewalPrice(order, userRole) {
  let plan = null;
  if (order.vpsId && !String(order.vpsId).startsWith("manual_")) {
    plan = await VpsPlan.findOne({ vpsId: order.vpsId, category: order.category });
  }
  if (!plan && order.nameOrIp) {
    plan = await VpsPlan.findOne({ nameOrIp: order.nameOrIp, category: order.category });
  }
  if (plan?.isTrial) return { error: "Trial plan renew nahi hota." };
  const opt = plan?.ramOptions.find((o) => o.ram === order.ram);
  const price = opt ? getEffectivePrice(opt, userRole) : Number(order.price);
  if (!price || price <= 0) return { error: "Is order ka price set nahi hai. Support se contact karo." };
    return { price, vpsId: plan ? plan.vpsId : null };
}

function buildRenewalAlertMessage({ user, renewal }) {
  return [
    `🔄 <b>Renewal Order Mila!</b>`,
    ``,
    `👤 <b>Naam:</b> ${escapeHtml(user?.name)}`,
    `📧 <b>Email:</b> ${escapeHtml(user?.email)}`,
    `🌐 <b>IP:</b> ${escapeHtml(renewal.deliveryIp || "-")}`,
    `📦 <b>Plan:</b> ${escapeHtml(renewal.nameOrIp)} · ${escapeHtml(renewal.ram || "-")}`,
    renewal.couponCode
      ? `🏷️ <b>Coupon:</b> ${escapeHtml(renewal.couponCode)} (−₹${renewal.discountAmount})`
      : `🏷️ <b>Coupon:</b> Koi nahi`,
    `💰 <b>Paid:</b> ₹${renewal.price} (${escapeHtml(renewal.paymentGateway)})`,
    `🆔 <b>Renewal ID:</b> <code>${escapeHtml(renewal._id)}</code>`,
    ``,
    `⚠️ Provider par renew karke dashboard me "Mark Renewed" dabao.`,
  ].join("\n");
}

async function finalizeRenewal(pending, { gateway, razorpayPaymentId, cfPaymentId }) {
  const orig = await Order.findById(pending.renewOrderId);
  let renewal;
  try {
    renewal = await Renewal.create({
      user: pending.user,
      order: pending.renewOrderId,
      nameOrIp: orig?.nameOrIp || pending.nameOrIp,
      deliveryIp: orig?.deliveryIp,
      ram: pending.ram,
      category: pending.category,
      price: pending.finalAmount,
      originalPrice: pending.price,
      couponCode: pending.couponCode,
      discountAmount: pending.discountAmount || 0,
      days: RENEWAL_DAYS,
      paymentGateway: gateway,
      razorpayOrderId: pending.razorpayOrderId,
      razorpayPaymentId,
      cfOrderId: pending.cfOrderId,
      cfPaymentId,
    });
  } catch (e) {
    if (e.code === 11000) {
      const existing = await Renewal.findOne(
        razorpayPaymentId ? { razorpayPaymentId } : { cfOrderId: pending.cfOrderId }
      );
      if (existing) return existing;

      await Wallet.findOneAndUpdate(
        { user: pending.user },
        { $inc: { balance: pending.finalAmount } },
        { upsert: true }
      );
      await WalletTransaction.create({
        user: pending.user,
        type: "refund",
        amount: pending.finalAmount,
        description: `Duplicate renewal refund (${razorpayPaymentId || pending.cfOrderId})`,
        status: "completed",
      });
      sendTelegramMessage(`⚠️ Duplicate renewal payment wallet me refund hua: ₹${pending.finalAmount}`);
      return null;
    }
    throw e;
  }
    if (pending.couponCode) {
    await Coupon.updateOne({ code: pending.couponCode }, { $inc: { usedCount: 1 } }).catch(() => {});
  }
  try {
    const u = await User.findById(pending.user).select("name email");
    sendTelegramMessage(buildRenewalAlertMessage({ user: u, renewal }));
  } catch (e) {}
  logPurchaseActivity({
    user: pending.user, category: pending.category, vpsId: pending.vpsId,
    nameOrIp: "🔄 Renewal: " + (renewal.nameOrIp || ""), ram: pending.ram,
    gateway, stage: "verify-payment", status: "success",
    message: "Renewal payment confirm ✅", amount: pending.finalAmount,
  });
  return renewal;
}
// ==================== PARTIAL WALLET HELPERS ====================
// Gateway se asli payment aane ke BAAD wallet ka hissa atomically katta hai.
// Wallet me paise kam nikle to gateway wala paisa wallet me refund ho jata hai.
async function chargeWalletPortion(pending) {
  const w = Number(pending.walletUsed) || 0;
  if (w <= 0) return true;

  const charged = await Wallet.findOneAndUpdate(
    { user: pending.user, balance: { $gte: w } },
    { $inc: { balance: -w } },
    { new: true }
  );
  if (charged) return true;

  const paid = pending.finalAmount - w;
  await Wallet.findOneAndUpdate(
    { user: pending.user },
    { $inc: { balance: paid } },
    { upsert: true }
  );
  await WalletTransaction.create({
    user: pending.user,
    type: "refund",
    amount: paid,
    description: "Refund: wallet balance kam pad gaya, partial payment cancel",
    status: "completed",
  });
  try {
    const u = await User.findById(pending.user).select("name email");
    sendTelegramMessage(
      `⚠️ <b>Partial Wallet Payment Fail</b>\n\n👤 ${escapeHtml(u?.name)} (${escapeHtml(u?.email)})\n💳 Gateway se aaya ₹${paid} wallet me refund kar diya.\nWallet portion ₹${w} (balance kam tha). Order nahi bana.`
    );
  } catch (e) {}
  return false;
}

// Order ban jane ke baad wallet debit ki transaction history save karta hai
async function recordWalletPortion(order) {
  if (!order || !(order.walletUsed > 0)) return;
  await WalletTransaction.create({
    user: order.user,
    type: "debit",
    amount: order.walletUsed,
    description: `Purchase (partial wallet): ${order.nameOrIp || order.planName}`,
    orderId: order._id,
    status: "completed",
  });
}
// ==================== END PARTIAL WALLET HELPERS ====================

async function decrementRamStock(vpsId, category, ram) {
  try {
    // Pool wale plans ka stock syncPlanStockFromPool sambhalta hai, yahan mat chhedo
    const hasPool = await StockItem.exists({ vpsId, category });
    if (hasPool) return;

    const plan = await VpsPlan.findOne({ vpsId, category });
    if (!plan || plan.stockQty == null) return; // unlimited — skip

    plan.stockQty = Math.max(0, plan.stockQty - 1);
    if (plan.stockQty === 0) {
      plan.available = false;
      plan.ramOptions.forEach((o) => { o.available = false; });
    }
    await plan.save();
  } catch (err) {
    console.error("decrementRamStock error:", err.message);
  }
}

// Token ho to decode karke role attach karta hai, na ho ya invalid ho to bhi
// aage badhne deta hai (kyunki /api/vps/plans public route hai, login zaroori nahi).
async function optionalAuth(req, res, next) {
  req.userRole = "user";
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    try {
      const token = authHeader.split(" ")[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const user = await User.findById(decoded.id).select("role");
      if (user) req.userRole = user.role;
    } catch (e) {
      // invalid/expired token — chup chaap normal user maan lo, error mat do
    }
  }
  next();
}
function cleanVpsDiscounts(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const item of input) {
    const vpsId = typeof item?.vpsId === "string" ? item.vpsId.trim() : "";
    const val = Number(item?.discountValue);
    if (!vpsId || !isFinite(val) || val <= 0 || seen.has(vpsId)) continue;
    seen.add(vpsId);
    out.push({ vpsId, discountValue: Math.round(val) });
  }
  return out;
}
async function countCouponUsage(userId, code) {
  const [fromOrders, fromRenewals] = await Promise.all([
    Order.countDocuments({ user: userId, couponCode: code, paymentStatus: { $ne: "refunded" } }),
    Renewal.countDocuments({ user: userId, couponCode: code, status: { $ne: "cancelled" } }),
  ]);
  return fromOrders + fromRenewals;
}

// ==================== COUPON HELPER ====================
// Ek coupon code, plan price aur user ke against valid hai ya nahi check karta hai.
// Ye function backend ke andar hi use hota hai (create-payment aur validate dono jagah)
// taaki logic ek hi jagah rahe aur dono kabhi out-of-sync na ho.
async function checkCouponValidity(code, price, userId, category, userEmail, userRole, vpsId) {
  if (!code) {
    return { valid: false, message: "Coupon code do." };
  }

  const normalizedCode = code.trim().toUpperCase();

  // ---- Pehle .env wale secret coupons check karo (DB me nahi hain) ----
  const secretMatch = SECRET_COUPONS.find((c) => c.code === normalizedCode);
  if (secretMatch) {
    if (price < secretMatch.discountValue + 1) {
      return { valid: false, message: "Ye coupon is order par apply nahi hoga." };
    }

    const timesUsedByUser = await countCouponUsage(userId, secretMatch.code);
    if (timesUsedByUser >= SECRET_COUPON_PER_USER_LIMIT) {
      return { valid: false, message: "Aap ye coupon pehle hi use kar chuke ho." };
    }

    const discountAmount = Math.min(secretMatch.discountValue, price - 1);
    const finalAmount = price - discountAmount;

    return {
      valid: true,
      coupon: { code: secretMatch.code },
      discountAmount,
      finalAmount,
      message: "Coupon apply ho gaya!",
    };
  }

  // ---- Warna normal DB wale coupons me dhoondo ----
  const coupon = await Coupon.findOne({ code: normalizedCode });

  if (!coupon || !coupon.active) {
    return { valid: false, message: "Ye coupon code valid nahi hai." };
  }
    if (coupon.category && coupon.category !== "both" && coupon.category !== category) {
    return { valid: false, message: "Ye coupon is category ke liye valid nahi hai." };
  }

  if (coupon.allowedRole && coupon.allowedRole !== "both" && coupon.allowedRole !== userRole) {
    return { valid: false, message: "Ye coupon aapke account type ke liye valid nahi hai." };
  }

  if (coupon.assignedToEmail) {
    if (!userEmail || coupon.assignedToEmail !== userEmail.toLowerCase().trim()) {
      return { valid: false, message: "Ye coupon code valid nahi hai." };
    }
  }
    if (coupon.assignedToVpsId) {
    if (!vpsId || coupon.assignedToVpsId !== vpsId) {
      return { valid: false, message: "Ye coupon code valid nahi hai." };
    }
  }

  if (coupon.expiresAt && new Date() > coupon.expiresAt) {
    return { valid: false, message: "Ye coupon expire ho chuka hai." };
  }

  if (coupon.usageLimit != null && coupon.usedCount >= coupon.usageLimit) {
    return { valid: false, message: "Is coupon ki usage limit khatam ho gayi hai." };
  }

  if (price < coupon.minOrderAmount) {
    return {
      valid: false,
      message: `Ye coupon sirf ₹${coupon.minOrderAmount} ya usse zyada ke order par chalega.`,
    };
  }

  if (coupon.perUserLimit != null) {
    const timesUsedByUser = await countCouponUsage(userId, coupon.code);
    if (timesUsedByUser >= coupon.perUserLimit) {
      return { valid: false, message: "Aap ye coupon pehle hi use kar chuke ho." };
    }
  }

  // ---- plan-wise discount (agar set hai) ----
  let planWiseValue = null;
  if (Array.isArray(coupon.vpsDiscounts) && coupon.vpsDiscounts.length > 0) {
    const entry = coupon.vpsDiscounts.find((d) => d.vpsId === vpsId);
    if (!entry) {
      return { valid: false, message: "Ye coupon is plan par valid nahi hai." };
    }
    planWiseValue = Number(entry.discountValue);
  }

  // ---- discount calculate karo ----
  let discountAmount = 0;
  if (planWiseValue !== null) {
    discountAmount = planWiseValue;
  } else if (coupon.discountType === "flat") {
    discountAmount = coupon.discountValue;
  } else {
    discountAmount = (price * coupon.discountValue) / 100;
    if (coupon.maxDiscountAmount != null) {
      discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
    }
  }

  // discount price se zyada nahi ho sakta, aur final price kam se kam ₹1 rahegi
  discountAmount = Math.min(discountAmount, price - 1);
  discountAmount = Math.max(0, Math.round(discountAmount));

  const finalAmount = price - discountAmount;

  return {
    valid: true,
    coupon,
    discountAmount,
    finalAmount,
    message: "Coupon apply ho gaya!",
  };
}

// ==================== AUTH ROUTES ====================

app.post("/api/auth/register", authLimiter, async (req, res) => {
  try {
    const { name, email, password, phone } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ message: "Sab fields bharo." });
    }
    // ✅ YE LINE ADD KARO
    if (typeof email !== "string" || typeof password !== "string" || typeof name !== "string") {
      return res.status(400).json({ message: "Invalid input format." });
    }
    if (/[<>"'`\s]/.test(email) || email.length > 100 || name.length > 60 || /[<>"'`]/.test(name)) {
  return res.status(400).json({ message: "Naam ya email me galat characters hain." });
}

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: "Ye email pehle se register hai." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const role = email.toLowerCase() === (process.env.ADMIN_EMAIL || "").toLowerCase()
      ? "admin"
      : "user";

    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      phone,
      role,
    });

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, {
  expiresIn: "30m",
});

    res.status(201).json({
      message: "Account ban gaya!",
      token,
      user: { id: user._id, name: user.name, email: user.email, phone: user.phone || "", role: user.role },
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;

    // ✅ NAYA CHECK — sirf text allow karo, object/array nahi
    if (typeof email !== "string" || typeof password !== "string") {
            securityAlert("login_bad_input_type", req, null, "email/password string nahi tha (injection try?)");
      return res.status(400).json({ message: "Email ya password galat format me hai." });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) {
            if (trackFail(`login:${req.ip}:${email}`)) securityAlert("login_bruteforce", req, null, `5+ galat login, email: ${email}`, { email, key: email });
      return res.status(400).json({ message: "Email ya password galat hai." });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
            if (trackFail(`login:${req.ip}:${email}`)) securityAlert("login_bruteforce", req, user, "Is account par 5+ galat password try hue", { key: email });
      return res.status(400).json({ message: "Email ya password galat hai." });
    }

    if (
      email.toLowerCase() === (process.env.ADMIN_EMAIL || "").toLowerCase() &&
      user.role !== "admin"
    ) {
      user.role = "admin";
      await user.save();
    }
        await User.updateOne({ _id: user._id }, { lastLoginAt: new Date(), lastSeenAt: new Date() });

    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, {
  expiresIn: "30m",
});

    res.json({
      message: "Login successful!",
      token,
      user: { id: user._id, name: user.name, email: user.email, phone: user.phone || "", role: user.role },
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- MERA PROFILE (LOGIN REQUIRED) ----------
// Profile page ke liye current user ki fresh details deta hai (naam, email, phone)
app.get("/api/auth/me", protect, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select("-password");
    if (!user) {
      return res.status(404).json({ message: "User nahi mila." });
    }
    res.json({
      id: user._id,
      name: user.name,
      email: user.email,
      phone: user.phone || "",
      role: user.role,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- PASSWORD CHANGE KARO (LOGIN REQUIRED) ----------
// Body: { oldPassword, newPassword }
app.put("/api/auth/change-password", protect, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;

    if (!oldPassword || !newPassword) {
      return res.status(400).json({ message: "Purana aur naya password dono bharo." });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ message: "Naya password kam se kam 6 characters ka hona chahiye." });
    }

    const user = await User.findById(req.userId);
    if (!user) {
      return res.status(404).json({ message: "User nahi mila." });
    }

    const isMatch = await bcrypt.compare(oldPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Purana password galat hai." });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    res.json({ message: "Password successfully change ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- STEP A: OTP BHEJO (email par) ----------
app.post("/api/auth/forgot-password/send-otp", authLimiter, async (req, res) => {
  try {
    const { email, phone } = req.body;

    if (typeof email !== "string" || typeof phone !== "string") {
      return res.status(400).json({ message: "Invalid input format." });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    const genericFail = "Email ya phone number match nahi hua.";

    if (!user || !user.phone) {
      return res.status(400).json({ message: genericFail });
    }

    const normalize = (p) => String(p).replace(/[^0-9]/g, "").slice(-10);
    if (normalize(user.phone) !== normalize(phone)) {
      return res.status(400).json({ message: genericFail });
    }

    // Purana OTP hata do (agar tha), naya banao
    await PasswordResetOtp.deleteMany({ email: user.email });

    const otp = String(crypto.randomInt(100000, 999999)); // 6-digit random OTP
    const otpHash = crypto.createHash("sha256").update(otp).digest("hex");
    await PasswordResetOtp.create({ email: user.email, otpHash });

    try {
      await sendOtpEmail(user.email, otp);
    } catch (mailErr) {
      console.error("OTP email bhejne me error:", mailErr.message);
      return res.status(500).json({ message: "OTP email bhejne me error aaya. Baad me try karo." });
    }

    res.json({ message: "OTP aapke email par bhej diya gaya hai." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- STEP B: OTP VERIFY KARO + NAYA PASSWORD SET KARO ----------
app.post("/api/auth/forgot-password", authLimiter, async (req, res) => {
  try {
    const { email, phone, otp, newPassword } = req.body;

    if (
      typeof email !== "string" ||
      typeof phone !== "string" ||
      typeof otp !== "string" ||
      typeof newPassword !== "string"
    ) {
      return res.status(400).json({ message: "Invalid input format." });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ message: "Naya password kam se kam 6 characters ka hona chahiye." });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    const genericFail = "Email ya phone number match nahi hua.";

    if (!user || !user.phone) {
      return res.status(400).json({ message: genericFail });
    }

    const normalize = (p) => String(p).replace(/[^0-9]/g, "").slice(-10);
    if (normalize(user.phone) !== normalize(phone)) {
      return res.status(400).json({ message: genericFail });
    }

    const record = await PasswordResetOtp.findOne({ email: user.email });
    if (!record) {
      return res.status(400).json({ message: "OTP expire ho gaya ya bheja nahi gaya. Dobara OTP mangwao." });
    }
    if (record.attempts >= 5) {
      await record.deleteOne();
      return res.status(400).json({ message: "Bahut zyada galat attempts. Dobara OTP mangwao." });
    }

    const otpHash = crypto.createHash("sha256").update(otp).digest("hex");
    if (otpHash !== record.otpHash) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ message: "OTP galat hai." });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();
    await record.deleteOne();

    res.json({ message: "Password successfully reset ho gaya! Ab login karo." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ==================== VPS / LINUX PLAN ROUTES ====================
// Dono categories ("vps" aur "linux") same routes use karte hain, sirf ?category= query se filter hota hai.

app.get("/api/vps/plans", optionalAuth, async (req, res) => {
  try {
    const category = req.query.category === "linux" ? "linux" : "vps";
    const plans = await VpsPlan.find({ category, sbDisabled: { $ne: true } }).sort({ sortOrder: 1, createdAt: -1 });

    // Seller login hai to har RAM option ka price sellerPrice se replace karo,
    // baaki sab (available, bestSeller, label) bilkul same rehta hai
        const result = plans.map((plan) => {
      const p = plan.toObject();
      delete p.sbItems;
      delete p.sbGroup;
      p.ramOptions = p.ramOptions.map((o) => {
        const { sellerPrice, ...rest } = o;
        return { ...rest, price: getEffectivePrice(o, req.userRole) };
      });
      return p;
    }).filter((p) => p.ramOptions.length);

    res.json(result);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- USER NE PLAN SELECT KARKE MODAL KHOLA (LOGIN REQUIRED) ----------
app.post("/api/vps/track-selection", protect, async (req, res) => {
  try {
    const { vpsId, nameOrIp, ram, category } = req.body;
    logPurchaseActivity({
      user: req.userId,
      category: category === "linux" ? "linux" : "vps",
      vpsId: cleanText(vpsId, 60),
      nameOrIp: cleanText(nameOrIp, 100),
      ram: cleanText(ram, 30),
      stage: "selected",
      status: "success",
      message: "Plan dekh raha hai",
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false });
  }
});
app.post("/api/vps/release-hold", protect, async (req, res) => {
  try {
    const { vpsId, category } = req.body;
    await StockHold.updateMany(
      { user: req.userId, vpsId: String(vpsId || ""), category: category === "linux" ? "linux" : "vps", released: false },
      { released: true }
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false }); }
});

app.post("/api/vps/hold-ping", protect, async (req, res) => {
  try {
    const { vpsId, category } = req.body;
    await StockHold.updateMany(
      { user: req.userId, vpsId: String(vpsId || ""), category: category === "linux" ? "linux" : "vps", released: false },
      { expiresAt: new Date(Date.now() + HOLD_SECONDS * 1000) }
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false }); }
});

// ---------- COUPON VALIDATE KARO (LOGIN REQUIRED) ----------
// Modal me "Apply" button dabane par ye call hoga — payment shuru karne se pehle
// discount preview dikhane ke liye. Ye order create NAHI karta, sirf check karta hai.
// Body: { code, vpsId, ram, category }
app.post("/api/coupons/validate", couponLimiter, protect, async (req, res) => {
  try {
    const { code, vpsId, ram, category } = req.body;
    const cat = category === "linux" ? "linux" : "vps";

    if (!code) {
      return res.status(400).json({ message: "Coupon code do." });
    }

    const plan = await VpsPlan.findOne({ vpsId, category: cat });
    if (!plan) {
      return res.status(404).json({ message: "Plan nahi mila." });
    }

    const selectedOption = plan.ramOptions.find((o) => o.ram === ram);
    if (!selectedOption) {
      return res.status(400).json({ message: "Ye RAM option is plan me nahi hai." });
    }
    if (selectedOption.available === false) {
      return res.status(400).json({ message: "Ye RAM option abhi out of stock hai." });
    }

        const currentUser = await User.findById(req.userId).select("email role");
    const effectivePrice = getEffectivePrice(selectedOption, currentUser.role);
    const result = await checkCouponValidity(code, effectivePrice, req.userId, cat, currentUser?.email, currentUser?.role, vpsId);

    if (!result.valid) {
      logPurchaseActivity({
        user: req.userId, category: cat, vpsId, ram,
        stage: "coupon", status: "failed", message: result.message,
      });
      return res.status(400).json({ message: result.message });
    }

    res.json({
      message: result.message,
      originalPrice: effectivePrice,
      discountAmount: result.discountAmount,
      finalAmount: result.finalAmount,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- STEP 1: PAYMENT SHURU KARO (LOGIN REQUIRED) ----------
// Body: { vpsId, ram, couponCode (optional), category }
// Ye order KHUD nahi banata — sirf Razorpay order banata hai aur pending record save karta hai
app.post("/api/vps/create-payment", protect, async (req, res) => {
  try {
    const { vpsId, ram, couponCode, category, gateway } = req.body;
    const selectedGateway = ["cashfree", "razorpay", "wallet"].includes(gateway) ? gateway : ACTIVE_GATEWAY;
    const cat = category === "linux" ? "linux" : "vps";
    const blockMsg = await gatewayBlocked(selectedGateway);
if (blockMsg) return res.status(423).json({ message: blockMsg, gatewayLocked: true });

    const plan = await VpsPlan.findOne({ vpsId, category: cat });
    if (!plan) {
      logPurchaseActivity({ user: req.userId, category: cat, vpsId, stage: "create-payment", status: "failed", message: "Plan nahi mila." });
      return res.status(404).json({ message: "Plan nahi mila." });
    }
    if (plan.available === false) {
      logPurchaseActivity({
        user: req.userId,
        category: cat,
        vpsId,
        nameOrIp: plan.nameOrIp,
        stage: "create-payment",
        status: "failed",
        message: "Plan (poora) out of stock tha.",
      });
      return res.status(400).json({ message: "Ye plan abhi out of stock hai." });
    }

    // Price hamesha server se lo, frontend se kabhi trust mat karo
    const selectedOption = plan.ramOptions.find((o) => o.ram === ram);
    if (!selectedOption) {
      logPurchaseActivity({ user: req.userId, category: cat, vpsId, nameOrIp: plan.nameOrIp, stage: "create-payment", status: "failed", message: "Ye RAM option is plan me nahi hai." });
      return res.status(400).json({ message: "Ye RAM option is plan me nahi hai." });
    }
    if (selectedOption.available === false) {
      logPurchaseActivity({ user: req.userId, category: cat, vpsId, nameOrIp: plan.nameOrIp, ram: selectedOption.ram, stage: "create-payment", status: "failed", message: "RAM option out of stock tha." });
      return res.status(400).json({ message: "out of stock" });
    }

    const user = await User.findById(req.userId);
    const effectivePrice = getEffectivePrice(selectedOption, user.role);

    let discountAmount = 0;
    let finalAmount = effectivePrice;
    let appliedCouponCode = undefined;

    // Coupon bheja gaya hai to server khud se dobara validate karega
    // (frontend ka discount kabhi trust nahi karna, warna koi bhi manually price ghata sakta hai)
    
    if (couponCode) {
      const result = await checkCouponValidity(couponCode, effectivePrice, req.userId, cat, user?.email, user?.role, plan.vpsId);
      if (!result.valid) {
        logPurchaseActivity({ user: req.userId, category: cat, vpsId, nameOrIp: plan.nameOrIp, ram: selectedOption.ram, stage: "create-payment", status: "failed", message: result.message });
        return res.status(400).json({ message: result.message });
      }
      discountAmount = result.discountAmount;
      finalAmount = result.finalAmount;
      appliedCouponCode = result.coupon.code;
    }
    const hold = await reserveStock(req.userId, plan, cat);
    if (!hold.ok) {
      logPurchaseActivity({ user: req.userId, category: cat, vpsId, nameOrIp: plan.nameOrIp, stage: "create-payment", status: "failed", message: "Stock kisi aur ke payment me hold tha." });
      return res.status(409).json({ message: "Ye IP abhi kisi aur user ke payment me hold hai. Try krte rho krte rho." });
    }
        if (selectedGateway === "wallet") {
      const session = await mongoose.startSession();
      try {
        session.startTransaction();

        const wallet = await Wallet.findOne({ user: req.userId }).session(session);
        if (!wallet || wallet.balance < finalAmount) {
          await session.abortTransaction();
          session.endSession();
          logPurchaseActivity({ user: req.userId, category: cat, vpsId, nameOrIp: plan.nameOrIp, ram: selectedOption.ram, gateway: "wallet", stage: "create-payment", status: "failed", message: "Wallet me paise kam the." });
          return res.status(400).json({ message: "Wallet kam hain." });
        }

        wallet.balance -= finalAmount;
        await wallet.save({ session });

        const [order] = await Order.create([{
          user: req.userId,
          planName: plan.label || plan.nameOrIp,
          category: cat,
          vpsId: plan.vpsId,
          nameOrIp: plan.nameOrIp,
          ram: selectedOption.ram,
          price: effectivePrice,
          couponCode: appliedCouponCode,
          discountAmount,
          finalAmount,
          status: "pending",
          paymentGateway: "wallet",
          paymentStatus: "paid",
        }], { session });

        await WalletTransaction.create([{
          user: req.userId,
          type: "debit",
          amount: finalAmount,
          description: `VPS Purchase: ${plan.nameOrIp}`,
          orderId: order._id,
          status: "completed",
        }], { session });

        if (appliedCouponCode) {
          await Coupon.updateOne({ code: appliedCouponCode }, { $inc: { usedCount: 1 } }).session(session);
        }

        await session.commitTransaction();
        session.endSession();

        await decrementRamStock(plan.vpsId, cat, selectedOption.ram);

      
        logPurchaseActivity({ user: req.userId, category: cat, vpsId: plan.vpsId, nameOrIp: plan.nameOrIp, ram: selectedOption.ram, gateway: "wallet", stage: "create-payment", status: "success", message: "Order confirm ✅", amount: finalAmount });

        const finalOrder = await deliverAndAlert(order);
        return res.status(201).json({
  gateway: "wallet",
  message: finalOrder && finalOrder.status === "cancelled"
    ? "Stock khatam ho gaya tha, isliye aapka paisa wallet me refund kar diya gaya."
    : "Wallet se payment ho gaya! Order confirm.",
  order: finalOrder,
});
      } catch (err) {
        await session.abortTransaction();
        session.endSession();
        return res.status(500).json({ message: "Wallet payment fail ho gaya.", error: err.message });
      }
    }
        // ---- Partial wallet: wallet ka hissa + baaki gateway se ----
    let walletUsed = 0;
    if (req.body.useWallet === true && selectedGateway !== "wallet") {
      const w = await Wallet.findOne({ user: req.userId });
      const bal = w ? w.balance : 0;
      walletUsed = Math.max(0, Math.floor(Math.min(bal, finalAmount - 1)));
    }
    const payAmount = finalAmount - walletUsed; // gateway se itna hi lena hai

    if (selectedGateway === "cashfree") {
      
      const cfOrderId = `sb_${vpsId}_${Date.now()}`;

      const cfOrder = await cashfreeClient.PGCreateOrder({
        order_id: cfOrderId,
                order_amount: payAmount,
        order_currency: "INR",
        customer_details: {
          customer_id: String(req.userId),
          customer_name: user?.name || "Customer",
          customer_email: user?.email || "test@example.com",
          customer_phone: user?.phone || "9999999999",
        },
      });

      await PendingPayment.create({
        cfOrderId,
        paymentGateway: "cashfree",
        user: req.userId,
        vpsId: plan.vpsId,
        category: cat,
        nameOrIp: plan.nameOrIp,
        planName: plan.label || plan.nameOrIp,
        ram: selectedOption.ram,
        price: effectivePrice,
        couponCode: appliedCouponCode,
        discountAmount,
        finalAmount,
                walletUsed,
      });

      return res.json({
        gateway: "cashfree",
        mode: process.env.CASHFREE_ENV === "production" ? "production" : "sandbox",
        orderId: cfOrderId,
        paymentSessionId: cfOrder.data.payment_session_id,
        discountAmount,
        finalAmount,
        walletUsed,
        payAmount,
      });
    }

    const amountInPaise = payAmount * 100;

    const razorpayOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: "INR",
      receipt: `rcpt_${vpsId}_${Date.now()}`,
    });

    await PendingPayment.create({
      razorpayOrderId: razorpayOrder.id,
      paymentGateway: "razorpay",
      user: req.userId,
      vpsId: plan.vpsId,
      category: cat,
      nameOrIp: plan.nameOrIp,
      planName: plan.label || plan.nameOrIp,
      ram: selectedOption.ram,
      price: effectivePrice,
      couponCode: appliedCouponCode,
      discountAmount,
      finalAmount,
            walletUsed,
    });

    res.json({
      gateway: "razorpay",
      razorpayOrderId: razorpayOrder.id,
      amount: amountInPaise,
      currency: "INR",
      keyId: process.env.RAZORPAY_KEY_ID,
      discountAmount,
      finalAmount,
            walletUsed,
      payAmount,
    });
  } catch (err) {
    res.status(500).json({ message: "Payment order banane me error", error: err.message });
  }
});

// ---------- STEP 2: PAYMENT VERIFY KARO (LOGIN REQUIRED) ----------
// Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
// Signature valid hone par hi asli Order banega
app.post("/api/vps/verify-payment", protect, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: "Payment details incomplete hain." });
    }

    // ---- Signature verify: HMAC-SHA256(order_id + "|" + payment_id, key_secret) ----
    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
      logPurchaseActivity({ user: req.userId, gateway: "razorpay", stage: "verify-payment", status: "failed", message: "Signature match nahi hui." });
            securityAlert("FAKE_PAYMENT_signature_mismatch", req, req.userId, `Razorpay order: ${razorpay_order_id}, payment: ${razorpay_payment_id}`, { key: String(req.userId) });
      return res.status(400).json({ message: "Payment verify nahi ho paya. Signature match nahi hui." });
    }

    // Pending record dhundo jo humne create-payment step me banaya tha
    const pending = await PendingPayment.findOne({ razorpayOrderId: razorpay_order_id, user: req.userId });
    if (!pending) {
      const alreadyDone =
        (await Order.exists({ razorpayOrderId: razorpay_order_id, user: req.userId })) ||
        (await Renewal.exists({ razorpayOrderId: razorpay_order_id, user: req.userId }));
      if (!alreadyDone) {
        securityAlert("payment_record_not_found_or_replay", req, req.userId, `Razorpay order: ${razorpay_order_id}`, { key: String(req.userId) });
      }
      return res.status(404).json({ message: "Payment record nahi mila ya already process ho chuka hai." });
    }

    // Security: jisne payment shuru ki thi, wahi verify kar sakta hai
    if (pending.user.toString() !== req.userId) {
      return res.status(403).json({ message: "Ye payment aapki nahi hai." });
    }
        // ✅ EXTRA CHECK — Razorpay ke apne server se seedha confirm karo
    // ki ye payment sach me successful hai aur sahi amount ka hai
    let razorpayPaymentDetails;
    try {
      razorpayPaymentDetails = await razorpay.payments.fetch(razorpay_payment_id);
    } catch (fetchErr) {
      return res.status(400).json({ message: "Payment details Razorpay se verify nahi ho paye." });
    }

    if (razorpayPaymentDetails.status !== "captured") {
            securityAlert("payment_not_captured", req, req.userId, `Status: ${razorpayPaymentDetails.status}, payment: ${razorpay_payment_id}`, { key: String(req.userId) });
      return res.status(400).json({ message: `Payment abhi captured nahi hua (status: ${razorpayPaymentDetails.status}).` });
    }

    if (razorpayPaymentDetails.order_id !== razorpay_order_id) {
            securityAlert("FAKE_PAYMENT_order_mismatch", req, req.userId, `Payment ${razorpay_payment_id} kisi aur order ka tha`, { key: String(req.userId) });
      return res.status(400).json({ message: "Payment kisi aur order ka hai." });
    }

        const expectedAmountInPaise = Math.round((pending.finalAmount - (pending.walletUsed || 0)) * 100);
    if (razorpayPaymentDetails.amount !== expectedAmountInPaise) {
            securityAlert("FAKE_PAYMENT_amount_mismatch", req, req.userId, `Expected paise: ${expectedAmountInPaise}, mila: ${razorpayPaymentDetails.amount}`, { key: String(req.userId) });
      return res.status(400).json({ message: "Payment amount match nahi hua." });
    }

    const claimed = await PendingPayment.findOneAndDelete({ _id: pending._id });
    if (!claimed) {
      return res.status(200).json({ message: "Payment already process ho chuka hai. My Orders check karo." });
    }

    if (pending.type === "renewal") {
      const renewal = await finalizeRenewal(pending, { gateway: "razorpay", razorpayPaymentId: razorpay_payment_id });
      if (!renewal) {
        return res.status(200).json({ message: "Is order ka renewal pehle se process ho raha tha, aapka paisa wallet me refund kar diya gaya." });
      }
      return res.status(201).json({ message: "Renewal payment successful!", renewal });
    }

    // Ab jaake asli Order banega — payment success confirm hone ke baad
        if (!(await chargeWalletPortion(pending))) {
      return res.status(200).json({ message: "Wallet balance kam pad gaya, aapka gateway wala paisa wallet me refund kar diya gaya." });
    }
    const order = await Order.create({
      user: pending.user,
      planName: pending.planName,
      category: pending.category,
      vpsId: pending.vpsId,
      nameOrIp: pending.nameOrIp,
      ram: pending.ram,
      price: pending.price,
      couponCode: pending.couponCode,
      discountAmount: pending.discountAmount,
      finalAmount: pending.finalAmount,
            walletUsed: pending.walletUsed || 0,
      status: "pending", // fulfillment status - admin isko update karega
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      paymentStatus: "paid",
    });

    await decrementRamStock(order.vpsId, order.category, order.ram);
        await recordWalletPortion(order);

    // Coupon ka usedCount badhao (agar coupon use hua tha)
    if (pending.couponCode) {
      await Coupon.updateOne({ code: pending.couponCode }, { $inc: { usedCount: 1 } });
    }
        logPurchaseActivity({ user: pending.user, category: pending.category, vpsId: pending.vpsId, nameOrIp: pending.nameOrIp, ram: pending.ram, gateway: "razorpay", stage: "verify-payment", status: "success", message: "Payment confirm ✅", amount: pending.finalAmount });


    const finalOrder = await deliverAndAlert(order);
    res.status(201).json({
  message: finalOrder && finalOrder.status === "cancelled"
    ? "Stock khatam ho gaya tha, isliye aapka paisa wallet me refund kar diya gaya."
    : "Payment successful! Order confirm ho gaya.",
  order: finalOrder,
});
  } catch (err) {
    res.status(500).json({ message: "Payment verify karte waqt error", error: err.message });
  }
});
// ---------- CASHFREE VERIFY (LOGIN REQUIRED) ----------
app.post("/api/vps/verify-payment-cashfree", protect, async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) {
      return res.status(400).json({ message: "orderId zaroori hai." });
    }

    const cfOrder = await cashfreeClient.PGFetchOrder(orderId);
    if (cfOrder.data.order_status !== "PAID") {
            securityAlert("payment_not_paid_cashfree", req, req.userId, `orderId: ${orderId}, status: ${cfOrder.data.order_status}`, { key: String(req.userId) });
      logPurchaseActivity({ user: req.userId, gateway: "cashfree", stage: "verify-payment", status: "failed", message: `Payment status: ${cfOrder.data.order_status}` });
      return res.status(400).json({ message: `Payment abhi confirm nahi hua (status: ${cfOrder.data.order_status}).` });
    }

    const pending = await PendingPayment.findOne({ cfOrderId: orderId, user: req.userId });
    if (!pending) {
      const alreadyDone =
        (await Order.exists({ cfOrderId: orderId, user: req.userId })) ||
        (await Renewal.exists({ cfOrderId: orderId, user: req.userId }));
      if (!alreadyDone) {
        securityAlert("payment_record_not_found_or_replay", req, req.userId, `Cashfree orderId: ${orderId}`, { key: String(req.userId) });
      }
      return res.status(404).json({ message: "Payment record nahi mila ya already process ho chuka hai." });
    }

    // ✅ EXTRA CHECK — amount match karo
    if (Number(cfOrder.data.order_amount) !== Number(pending.finalAmount - (pending.walletUsed || 0))) {
            securityAlert("FAKE_PAYMENT_amount_mismatch_cashfree", req, req.userId, `orderId: ${orderId}, cashfree amount: ${cfOrder.data.order_amount}`, { key: String(req.userId) });
      return res.status(400).json({ message: "Payment amount match nahi hua." });
    }

    if (pending.user.toString() !== req.userId) {
      return res.status(403).json({ message: "Ye payment aapki nahi hai." });
    }
        if (pending.user.toString() !== req.userId) {
      return res.status(403).json({ message: "Ye payment aapki nahi hai." });
    }

    const claimed = await PendingPayment.findOneAndDelete({ _id: pending._id });
    if (!claimed) {
      return res.status(200).json({ message: "Payment already process ho chuka hai. My Orders check karo." });
    }

    let cfPaymentId;
    try {
      const payments = await cashfreeClient.PGOrderFetchPayments(orderId);
      const success = payments.data?.find((p) => p.payment_status === "SUCCESS");
      cfPaymentId = success?.cf_payment_id;
    } catch (e) {
      console.warn("Cashfree payment id fetch nahi ho paya:", e.message);
    }
    if (pending.type === "renewal") {
      const renewal = await finalizeRenewal(pending, { gateway: "cashfree", cfPaymentId });
      if (!renewal) {
        return res.status(200).json({ message: "Is order ka renewal pehle se process ho raha tha, aapka paisa wallet me refund kar diya gaya." });
      }
      return res.status(201).json({ message: "Renewal payment successful!", renewal });
    }
        if (!(await chargeWalletPortion(pending))) {
      return res.status(200).json({ message: "Wallet balance kam pad gaya, aapka gateway wala paisa wallet me refund kar diya gaya." });
    }

    const order = await Order.create({
      user: pending.user,
      planName: pending.planName,
      category: pending.category,
      vpsId: pending.vpsId,
      nameOrIp: pending.nameOrIp,
      ram: pending.ram,
      price: pending.price,
      couponCode: pending.couponCode,
      discountAmount: pending.discountAmount,
      finalAmount: pending.finalAmount,
            walletUsed: pending.walletUsed || 0,
      status: "pending",
      cfOrderId: orderId,
      cfPaymentId,
      paymentGateway: "cashfree",
      paymentStatus: "paid",
    });

    await decrementRamStock(order.vpsId, order.category, order.ram);
        await recordWalletPortion(order);

    if (pending.couponCode) {
      await Coupon.updateOne({ code: pending.couponCode }, { $inc: { usedCount: 1 } });
    }

    logPurchaseActivity({ user: pending.user, category: pending.category, vpsId: pending.vpsId, nameOrIp: pending.nameOrIp, ram: pending.ram, gateway: "cashfree", stage: "verify-payment", status: "success", message: "Payment confirm ✅", amount: pending.finalAmount });
    
   
    const finalOrder = await deliverAndAlert(order);
    res.status(201).json({
      message: finalOrder && finalOrder.status === "cancelled"
        ? "Stock khatam ho gaya tha, isliye aapka paisa wallet me refund kar diya gaya."
        : "Payment successful! Order confirm ho gaya.",
      order: finalOrder,
    });
  } catch (err) {
    res.status(500).json({ message: "Payment verify karte waqt error", error: err.message });
  }
});

// ---------- MERE ORDERS (LOGIN REQUIRED) ----------
// Optional ?category=vps|linux se filter kar sakte ho
app.get("/api/vps/my-orders", protect, async (req, res) => {
  try {
    const filter = { user: req.userId };
    if (req.query.category === "vps" || req.query.category === "linux") {
      filter.category = req.query.category;
    }
    const orders = await Order.find(filter).sort({ createdAt: -1 });
const pend = await Renewal.find({ order: { $in: orders.map((o) => o._id) }, status: "pending" }).select("order");
const pendSet = new Set(pend.map((r) => String(r.order)));
res.json(orders.map((o) => ({ ...serializeOrderForUser(o), renewalPending: pendSet.has(String(o._id)) })));
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== PURCHASE HISTORY (NAYA) ====================
const RENEWAL_HISTORY_FIELDS =
  "createdAt category nameOrIp ram deliveryIp price status newExpiresAt paymentGateway couponCode";

function historyStatus(rec) {
  if (rec.orderDeleted) return "removed";
  if (["delivered", "active"].includes(rec.status) && rec.expiresAt && new Date(rec.expiresAt) < new Date()) {
    return "expired";
  }
  return rec.status;
}

function buildHistoryRows(records, renewals) {
  const rows = [];
  records.forEach((o) => rows.push({
    id: o.orderId,
    type: "purchase",
    date: o.purchasedAt,
    category: o.category,
    plan: o.nameOrIp || o.planName || "-",
    ram: o.ram || "-",
    ip: o.deliveryIp || "",
    amount: o.finalAmount != null ? o.finalAmount : o.price,
    status: historyStatus(o),
    expiresAt: o.expiresAt || null,
    gateway: o.paymentGateway || "",
    coupon: o.couponCode || "",
  }));
  renewals.forEach((r) => rows.push({
    id: r._id,
    type: "renewal",
    date: r.createdAt,
    category: r.category,
    plan: r.nameOrIp || "-",
    ram: r.ram || "-",
    ip: r.deliveryIp || "",
    amount: r.price,
    status: r.status === "done" ? "renewed" : "renewal pending",
    expiresAt: r.newExpiresAt || null,
    gateway: r.paymentGateway || "",
    coupon: r.couponCode || "",
  }));
  rows.sort((a, b) => new Date(b.date) - new Date(a.date));
  return rows;
}

// USER: apni purchase history (password kabhi nahi bhejte)
app.get("/api/vps/purchase-history", protect, async (req, res) => {
  try {
    const [records, renewals] = await Promise.all([
      PurchaseRecord.find({ user: req.userId }).sort({ purchasedAt: -1 }).lean(),
      Renewal.find({ user: req.userId, status: { $ne: "cancelled" } })
        .select(RENEWAL_HISTORY_FIELDS).sort({ createdAt: -1 }).lean(),
    ]);
    res.json({ rows: buildHistoryRows(records, renewals) });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// ADMIN: users ki list (naam + email), search ke saath
app.get("/api/admin/purchase-history-users", protect, isAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 100);
    const filter = {};
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ email: rx }, { name: rx }];
    }
    const users = await User.find(filter).select("name email phone").sort({ name: 1 }).limit(200).lean();
    const counts = await PurchaseRecord.aggregate([
      { $match: { user: { $in: users.map((u) => u._id) } } },
      { $group: { _id: "$user", n: { $sum: 1 } } },
    ]);
    const cMap = {};
    counts.forEach((c) => { cMap[String(c._id)] = c.n; });
    res.json(users.map((u) => ({ ...u, orderCount: cMap[String(u._id)] || 0 })));
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// ADMIN: ek user ki poori history
app.get("/api/admin/purchase-history/:userId", protect, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId))
      return res.status(400).json({ message: "Invalid user." });
    const user = await User.findById(req.params.userId).select("name email phone").lean();
    if (!user) return res.status(404).json({ message: "User nahi mila." });
    const [records, renewals] = await Promise.all([
      PurchaseRecord.find({ user: user._id }).sort({ purchasedAt: -1 }).lean(),
      Renewal.find({ user: user._id, status: { $ne: "cancelled" } })
        .select(RENEWAL_HISTORY_FIELDS).sort({ createdAt: -1 }).lean(),
    ]);
    res.json({ user, rows: buildHistoryRows(records, renewals) });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});
// ==================== END PURCHASE HISTORY ====================
// ==================== RENEWAL ROUTES ====================
app.post("/api/vps/renew/validate-coupon", couponLimiter, protect, async (req, res) => {
  try {
    const { orderId, code } = req.body;
    if (typeof orderId !== "string" || !mongoose.Types.ObjectId.isValid(orderId))
      return res.status(400).json({ message: "Invalid order." });
    if (typeof code !== "string" || !code.trim() || code.length > 50)
      return res.status(400).json({ message: "Coupon code do." });

    const order = await Order.findOne({ _id: orderId, user: req.userId });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });

    const eligErr = renewalEligibility(order);
    if (eligErr) return res.status(400).json({ message: eligErr });

    const user = await User.findById(req.userId).select("email role");
    const q = await getRenewalPrice(order, user.role);
    if (q.error) return res.status(400).json({ message: q.error });

    const result = await checkCouponValidity(code, q.price, req.userId, order.category, user.email, user.role, q.vpsId);
    if (!result.valid) return res.status(400).json({ message: result.message });

    res.json({
      message: result.message,
      originalPrice: q.price,
      discountAmount: result.discountAmount,
      finalAmount: result.finalAmount,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});
app.get("/api/vps/renew/quote/:orderId", protect, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.orderId))
      return res.status(400).json({ message: "Invalid order." });
    const order = await Order.findOne({ _id: req.params.orderId, user: req.userId });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });

    const err = renewalEligibility(order);
    if (err) return res.status(400).json({ message: err });
    if (await Renewal.exists({ order: order._id, status: "pending" }))
      return res.status(400).json({ message: "Is order ka renewal pehle se process ho raha hai." });

    const user = await User.findById(req.userId).select("role");
    const q = await getRenewalPrice(order, user.role);
    if (q.error) return res.status(400).json({ message: q.error });

    const wallet = await Wallet.findOne({ user: req.userId });
    const base = new Date(order.expiresAt) > new Date() ? new Date(order.expiresAt) : new Date();
    res.json({
      nameOrIp: order.nameOrIp || order.planName,
      ram: order.ram,
      price: q.price,
      days: RENEWAL_DAYS,
      currentExpiry: order.expiresAt,
      newExpiry: new Date(base.getTime() + RENEWAL_DAYS * 86400000),
      walletBalance: wallet ? wallet.balance : 0,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/vps/renew/create-payment", protect, renewLimiter, async (req, res) => {
  try {
    const { orderId, gateway, couponCode } = req.body;
    const selectedGateway = ["cashfree", "razorpay", "wallet"].includes(gateway) ? gateway : ACTIVE_GATEWAY;
    const blockMsg = await gatewayBlocked(selectedGateway);
if (blockMsg) return res.status(423).json({ message: blockMsg, gatewayLocked: true });
    if (typeof orderId !== "string" || !mongoose.Types.ObjectId.isValid(orderId))
      return res.status(400).json({ message: "Invalid order." });

    const order = await Order.findOne({ _id: orderId, user: req.userId });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });

    const err = renewalEligibility(order);
    if (err) return res.status(400).json({ message: err });
    if (await Renewal.exists({ order: order._id, status: "pending" }))
      return res.status(400).json({ message: "Is order ka renewal pehle se process ho raha hai." });

    const user = await User.findById(req.userId);
    const q = await getRenewalPrice(order, user.role);
    if (q.error) return res.status(400).json({ message: q.error });

    let discountAmount = 0;
    let finalAmount = q.price;
    let appliedCouponCode = undefined;

    if (couponCode) {
      if (typeof couponCode !== "string" || couponCode.length > 50)
        return res.status(400).json({ message: "Coupon code galat hai." });
      const result = await checkCouponValidity(
        couponCode, q.price, req.userId, order.category, user.email, user.role, q.vpsId
      );
      if (!result.valid) return res.status(400).json({ message: result.message });
      discountAmount = result.discountAmount;
      finalAmount = result.finalAmount;
      appliedCouponCode = result.coupon.code;
    }

    const pendingBase = {
      type: "renewal",
      renewOrderId: order._id,
      user: req.userId,
      vpsId: order.vpsId || "-",
      category: order.category,
      nameOrIp: order.nameOrIp,
      planName: order.planName,
      ram: order.ram || "-",
      price: q.price,
      couponCode: appliedCouponCode,
      discountAmount,
      finalAmount,
    };

    if (selectedGateway === "wallet") {
      const session = await mongoose.startSession();
      try {
        session.startTransaction();
        const wallet = await Wallet.findOne({ user: req.userId }).session(session);
        if (!wallet || wallet.balance < finalAmount) {
          await session.abortTransaction();
          session.endSession();
          return res.status(400).json({ message: "Wallet me paise kam hain." });
        }
        wallet.balance -= finalAmount;
        await wallet.save({ session });

        const [renewal] = await Renewal.create([{
          user: req.userId, order: order._id, nameOrIp: order.nameOrIp,
          deliveryIp: order.deliveryIp, ram: order.ram, category: order.category,
          price: finalAmount, originalPrice: q.price,
          couponCode: appliedCouponCode, discountAmount,
          days: RENEWAL_DAYS, paymentGateway: "wallet",
        }], { session });

        await WalletTransaction.create([{
          user: req.userId, type: "debit", amount: finalAmount,
          description: `Renewal: ${order.nameOrIp} (${order.deliveryIp || ""})`,
          orderId: order._id, status: "completed",
        }], { session });

        if (appliedCouponCode) {
          await Coupon.updateOne({ code: appliedCouponCode }, { $inc: { usedCount: 1 } }).session(session);
        }

        await session.commitTransaction();
        session.endSession();

        try {
          sendTelegramMessage(buildRenewalAlertMessage({ user, renewal }));
        } catch (e) {}
        return res.status(201).json({ gateway: "wallet", message: "Renewal payment ho gaya!", renewal });
      } catch (e) {
        await session.abortTransaction().catch(() => {});
        session.endSession();
        return res.status(500).json({ message: "Wallet payment fail ho gaya.", error: e.message });
      }
    }

    if (selectedGateway === "cashfree") {
      const cfOrderId = `sbr_${Date.now()}`;
      const cfOrder = await cashfreeClient.PGCreateOrder({
        order_id: cfOrderId,
        order_amount: finalAmount,
        order_currency: "INR",
        customer_details: {
          customer_id: String(req.userId),
          customer_name: user?.name || "Customer",
          customer_email: user?.email || "test@example.com",
          customer_phone: user?.phone || "9999999999",
        },
      });
      await PendingPayment.create({ ...pendingBase, cfOrderId, paymentGateway: "cashfree" });
      return res.json({
        gateway: "cashfree",
        mode: process.env.CASHFREE_ENV === "production" ? "production" : "sandbox",
        orderId: cfOrderId,
        paymentSessionId: cfOrder.data.payment_session_id,
        discountAmount,
        finalAmount,
      });
    }

    const amountInPaise = Math.round(finalAmount * 100);
    const razorpayOrder = await razorpay.orders.create({
      amount: amountInPaise,
      currency: "INR",
      receipt: `renew_${order._id}_${Date.now()}`.slice(0, 40),
    });
    await PendingPayment.create({ ...pendingBase, razorpayOrderId: razorpayOrder.id, paymentGateway: "razorpay" });
    res.json({
      gateway: "razorpay",
      razorpayOrderId: razorpayOrder.id,
      amount: amountInPaise,
      currency: "INR",
      keyId: process.env.RAZORPAY_KEY_ID,
      discountAmount,
      finalAmount,
    });
  } catch (err) {
    res.status(500).json({ message: "Renewal payment shuru karne me error", error: err.message });
  }
});

app.get("/api/admin/renewals", protect, isAdmin, async (req, res) => {
  try {
    const filter = req.query.status ? { status: req.query.status } : {};
    const renewals = await Renewal.find(filter)
      .populate("user", "name email phone")
      .populate("order", "deliveryIp deliveryUsername expiresAt nameOrIp")
      .sort({ createdAt: -1 })
      .limit(300);
    res.json(renewals);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.put("/api/admin/renewals/:id/complete", protect, isAdmin, async (req, res) => {
  try {
    const renewal = await Renewal.findOneAndUpdate(
      { _id: req.params.id, status: "pending" },
      { status: "done", completedAt: new Date() },
      { new: true }
    );
    if (!renewal) return res.status(404).json({ message: "Renewal nahi mila ya pehle hi complete ho chuka hai." });

    const order = await Order.findById(renewal.order);
    if (!order) {
      renewal.status = "pending"; renewal.completedAt = undefined;
      await renewal.save();
      return res.status(404).json({ message: "Original order nahi mila." });
    }

    const base = order.expiresAt && new Date(order.expiresAt) > new Date() ? new Date(order.expiresAt) : new Date();
    const newExpiry = new Date(base.getTime() + (renewal.days || RENEWAL_DAYS) * 86400000);
    renewal.previousExpiresAt = order.expiresAt;
    renewal.newExpiresAt = newExpiry;
    await renewal.save();

    order.expiresAt = newExpiry;
    if (order.status === "cancelled") order.status = "delivered";
    await order.save();

    res.json({ message: "Renewal complete! Expiry badh gayi.", renewal });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ADMIN: renewal cancel / delete (optional wallet refund)
// Body: { refund: true|false }
app.put("/api/admin/renewals/:id/cancel", protect, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id))
      return res.status(400).json({ message: "Invalid renewal." });

    // atomic: sirf pending wala hi cancel hoga, double cancel/refund nahi hoga
    const renewal = await Renewal.findOneAndUpdate(
      { _id: req.params.id, status: "pending" },
      { $set: { status: "cancelled", completedAt: new Date() } },
      { new: true }
    );
    if (!renewal) {
      return res.status(404).json({ message: "Renewal nahi mila ya pehle hi process ho chuka hai." });
    }

    const refund = req.body.refund === true;
    const amt = Number(renewal.price) || 0;

    if (refund && amt > 0) {
      await Wallet.findOneAndUpdate(
        { user: renewal.user },
        { $inc: { balance: amt } },
        { upsert: true }
      );
      await WalletTransaction.create({
        user: renewal.user,
        type: "refund",
        amount: amt,
        description: `Renewal cancel refund: ${renewal.nameOrIp || ""} (${renewal.deliveryIp || ""})`,
        orderId: renewal.order,
        adminId: req.userId,
        status: "completed",
      });
    }

    // coupon use wapas
    if (renewal.couponCode) {
      await Coupon.updateOne({ code: renewal.couponCode }, { $inc: { usedCount: -1 } }).catch(() => {});
    }

    try {
      const u = await User.findById(renewal.user).select("name email");
      sendTelegramMessage(
        `❌ <b>Renewal Cancel Hua</b>\n\n👤 ${escapeHtml(u?.name)} (${escapeHtml(u?.email)})\n🌐 ${escapeHtml(renewal.deliveryIp || "-")}\n💰 ₹${amt} — ${refund ? "wallet me refund kiya" : "refund NAHI kiya"}`
      );
    } catch (e) {}

    res.json({
      message: refund ? "Renewal cancel ho gaya, paisa wallet me refund hua." : "Renewal cancel ho gaya (refund nahi).",
      renewal,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== END RENEWAL ROUTES ====================
// ==================== ADMIN: MANUAL ORDER CREATE ====================
app.post("/api/admin/orders/manual-create", protect, isAdmin, async (req, res) => {
  try {
    const {
      email, category, nameOrIp, ram, price, paymentMethod,
      deliveryIp, deliveryPort, deliveryUsername, deliveryPassword,
      deliveryOS, validityDays, vmId,
    } = req.body;

    if (!email || !nameOrIp || !deliveryIp || !deliveryUsername || !deliveryPassword || !deliveryOS) {
      return res.status(400).json({ message: "Email, Plan/IP, Server IP, Username, Password, OS — sab zaroori hai." });
    }
    if (!["wallet", "none"].includes(paymentMethod)) {
      return res.status(400).json({ message: "Payment method 'wallet' ya 'none' hona chahiye." });
    }

    const targetUser = await User.findOne({ email: String(email).toLowerCase().trim() });
    if (!targetUser) {
      return res.status(404).json({ message: "Is email ka user nahi mila." });
    }

    const numPrice = Number(price) || 0;
    const cat = category === "linux" ? "linux" : "vps";
    const days = Number(validityDays) > 0 ? Number(validityDays) : 30;
    const deliveredAt = new Date();
    const expiresAt = new Date(deliveredAt.getTime() + days * 24 * 60 * 60 * 1000);

    if (paymentMethod === "wallet") {
      if (numPrice <= 0) {
        return res.status(400).json({ message: "Wallet payment ke liye price 0 se zyada hona chahiye." });
      }
      const session = await mongoose.startSession();
      try {
        session.startTransaction();
        const wallet = await Wallet.findOne({ user: targetUser._id }).session(session);
        if (!wallet || wallet.balance < numPrice) {
          await session.abortTransaction();
          session.endSession();
          return res.status(400).json({ message: `User ka wallet balance sirf ₹${wallet ? wallet.balance : 0} hai.` });
        }
        wallet.balance -= numPrice;
        await wallet.save({ session });

        const [order] = await Order.create([{
          user: targetUser._id, planName: nameOrIp, category: cat,
          vpsId: `manual_${Date.now()}`, nameOrIp, ram: ram || "-",
          price: numPrice, finalAmount: numPrice, status: "delivered",
          paymentGateway: "wallet", paymentStatus: "paid",
          deliveryIp, deliveryPort, deliveryUsername, deliveryPassword, deliveryOS,
          deliveredAt, validityDays: days, expiresAt,
          vmId: vmId ? Number(vmId) : null,
          pvVmId: req.body.pvVmId ? Number(req.body.pvVmId) : null,
          vzVmId: req.body.vzVmId ? Number(req.body.vzVmId) : null,
          ...buildPanelFields(req.body),
        }], { session });

        await WalletTransaction.create([{
          user: targetUser._id, type: "debit", amount: numPrice,
          description: `Manual Admin Order: ${nameOrIp}`,
          orderId: order._id, adminId: req.userId, status: "completed",
        }], { session });

        await session.commitTransaction();
        session.endSession();

        try { sendTelegramMessage(buildOrderAlertMessage({ user: targetUser, order, isManual: true })); } catch (e) {}

        return res.status(201).json({ message: "Order manually create ho gaya (wallet se paisa kat gaya).", order });
      } catch (err) {
        await session.abortTransaction();
        session.endSession();
        return res.status(500).json({ message: "Wallet deduct karte waqt error.", error: err.message });
      }
    }

    const order = await Order.create({
      user: targetUser._id, planName: nameOrIp, category: cat,
      vpsId: `manual_${Date.now()}`, nameOrIp, ram: ram || "-",
      price: numPrice, finalAmount: numPrice, status: "delivered",
      paymentGateway: "manual", paymentStatus: "paid",
      deliveryIp, deliveryPort, deliveryUsername, deliveryPassword, deliveryOS,
      deliveredAt, validityDays: days, expiresAt,
      vmId: vmId ? Number(vmId) : null,
      pvVmId: req.body.pvVmId ? Number(req.body.pvVmId) : null,
      vzVmId: req.body.vzVmId ? Number(req.body.vzVmId) : null,
      ...buildPanelFields(req.body),
    });

    try { sendTelegramMessage(buildOrderAlertMessage({ user: targetUser, order, isManual: true })); } catch (e) {}

    res.status(201).json({ message: "Order manually create ho gaya (bina payment ke).", order });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- ADMIN: EMAIL SUGGESTION KE LIYE USER SEARCH ----------
app.get("/api/admin/users/search", protect, isAdmin, async (req, res) => {
  try {
    const q = (req.query.email || "").trim();
    if (!q) return res.json([]);
    const users = await User.find({ email: { $regex: q, $options: "i" } })
      .select("name email phone role")
      .limit(8);
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: SAME IP PEHLE KISI AUR KO DIYA HUA HAI KYA? ----------
app.get("/api/admin/orders/check-ip", protect, isAdmin, async (req, res) => {
  try {
    const ip = String(req.query.ip || "").trim();
    if (!ip) return res.json({ duplicates: [] });

    const filter = { deliveryIp: ip, status: { $in: ["delivered", "active"] } };
    const ex = req.query.excludeOrderId;
    if (ex && mongoose.Types.ObjectId.isValid(ex)) {
      filter._id = { $ne: ex };
    }

    const duplicates = await Order.find(filter)
      .select("nameOrIp deliveryIp deliveredAt expiresAt user")
      .populate("user", "name email")
      .limit(5);

    res.json({ duplicates });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- FORMAT REQUEST BHEJO (LOGIN REQUIRED) ----------
// User apne active/delivered VPS ke liye format/reinstall request bhejta hai
app.post("/api/vps/request-format", protect, async (req, res) => {
  try {
    const { orderId, reason } = req.body;
    if (!orderId) {
      return res.status(400).json({ message: "Order ID zaroori hai." });
    }
    if (!reason || !reason.trim()) {
      return res.status(400).json({ message: "Problem likhna zaroori hai." });
    }

    const order = await Order.findOne({ _id: orderId, user: req.userId });
    if (!order) {
      return res.status(404).json({ message: "Order nahi mila." });
    }

    if (order.status !== "delivered" && order.status !== "active") {
      return res.status(400).json({ message: "Ye order abhi active nahi hai." });
    }

    if (order.formatStatus === "pending") {
      return res.status(400).json({ message: "Aapka pichla format request already pending hai. Admin approve karne ka wait karo." });
    }

    order.formatStatus = "pending";
    order.formatRequestedAt = new Date();
    order.formatReason = reason.trim();
    order.formatSeenByUser = true;
    await order.save();

    try {
      const user = await User.findById(req.userId);
      const msg = [
        `🔄 <b>Naya Format Request!</b>`,
        ``,
        `👤 <b>User:</b> ${user?.name || "Unknown"}`,
        `📧 <b>Email:</b> ${user?.email || "Unknown"}`,
        `🌐 <b>Plan/IP:</b> ${order.nameOrIp || order.planName}`,
        `🆔 <b>Order ID:</b> <code>${order._id}</code>`,
        `📝 <b>Problem:</b> ${escapeHtml(reason.trim())}`,
        ``,
        `⚠️ <b>Admin Action Required:</b> Format karke Approve karo.`
      ].join("\n");
      sendTelegramMessage(msg);
    } catch (alertErr) {
      console.error("Telegram alert error:", alertErr.message);
    }

    res.json({ message: "Format request bheji gayi! Admin jald hi process karega." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== USER-SERVER PROXY ROUTES ====================

// ---------- STEP A: CONNECT + OS DETECT KARO (install nahi) ----------
app.post("/api/proxy/detect", protect, proxyConnectLimiter, async (req, res) => {
  const { ip, sshUsername, sshPassword } = req.body;
  if (!ip || !sshUsername || !sshPassword) {
    return res.status(400).json({ message: "IP, SSH username aur password sab zaroori hai." });
  }
  try {
    const result = await detectServerOS({ ip, username: sshUsername, password: sshPassword });
    ProxyUsageLog.create({
      user: req.userId, ip, ipSeries: getIpSeries(ip), sshUsername,
      action: "detect", status: "success",
    }).catch((e) => console.error("Proxy log error:", e.message));
    res.json({ success: true, os: result.os, port: 3128 });
  } catch (err) {
    ProxyUsageLog.create({
      user: req.userId, ip, ipSeries: getIpSeries(ip), sshUsername,
      action: "detect", status: "failed", errorMessage: err.message,
    }).catch((e) => console.error("Proxy log error:", e.message));
    res.status(500).json({ success: false, message: "Server se connect nahi ho paya.", error: err.message });
  }
});

// ---------- STEP B: ACTUAL PROXY INSTALL KARO ----------
// Body: { ip, sshUsername, sshPassword, proxyUsername, proxyPassword }
app.post("/api/proxy/install", protect, proxyConnectLimiter, async (req, res) => {
  const { ip, sshUsername, sshPassword, proxyUsername, proxyPassword, forceReinstall } = req.body;
  if (!ip || !sshUsername || !sshPassword || !proxyUsername || !proxyPassword) {
    return res.status(400).json({ message: "Sab fields zaroori hain." });
  }

  const serverDoc = await ProxyServer.create({
    user: req.userId,
    ip,
    sshUsername,
    sshPasswordEncrypted: encryptSecret(sshPassword),
    status: "connecting",
  });

  try {
    const result = await setupProxyOnServer({
      ip, username: sshUsername, password: sshPassword, proxyUsername, proxyPassword,
      forceReinstall: !!forceReinstall,
    });

    serverDoc.status = "active";
    serverDoc.proxyPort = result.proxyPort;
    serverDoc.proxyUsername = result.proxyUsername;
    serverDoc.proxyPasswordEncrypted = encryptSecret(result.proxyPassword);
    await serverDoc.save();

    ProxyUsageLog.create({
      user: req.userId, ip, ipSeries: getIpSeries(ip), sshUsername,
      action: "install", status: "success",
    }).catch((e) => console.error("Proxy log error:", e.message));

    res.json({ message: "Proxy install ho gaya!", proxy: result });
  } catch (err) {
    serverDoc.status = "failed";
    serverDoc.lastError = err.message;
    await serverDoc.save();

    ProxyUsageLog.create({
      user: req.userId, ip, ipSeries: getIpSeries(ip), sshUsername,
      action: "install", status: "failed", errorMessage: err.message,
    }).catch((e) => console.error("Proxy log error:", e.message));

    if (err.alreadyInstalled) {
      return res.status(409).json({
        alreadyInstalled: true,
        message: "Squid proxy is server par pehle se installed hai.",
      });
    }

    res.status(500).json({ message: "Install nahi ho paya.", error: err.message });
  }
});

// ---------- MERE SAARE CONNECTED PROXY SERVERS (LOGIN REQUIRED) ----------
app.get("/api/proxy/my-servers", protect, async (req, res) => {
  try {
    const servers = await ProxyServer.find({ user: req.userId })
      .select("-sshPasswordEncrypted -proxyPasswordEncrypted")
      .sort({ createdAt: -1 });
    res.json(servers);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: PROXY CONNECT USAGE (LAST 24 HOURS, AUTO-DELETES) ----------
app.get("/api/admin/proxy-usage", protect, isAdmin, async (req, res) => {
  try {
    const logs = await ProxyUsageLog.find()
      .populate("user", "name email phone")
      .sort({ createdAt: -1 })
      .limit(500);

    const uniqueUsers = new Set(logs.map((l) => String(l.user?._id || l.user)));

    res.json({
      logs,
      totalAttempts: logs.length,
      uniqueUsersCount: uniqueUsers.size,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: LIVE PURCHASE ACTIVITY (LAST 1 HOUR, AUTO-DELETES) ----------
app.get("/api/admin/purchase-activity", protect, isAdmin, async (req, res) => {
  try {
    const logs = await PurchaseActivity.find()
      .populate("user", "name email phone")
      .sort({ createdAt: -1 })
      .limit(500);
    res.json({
      logs,
      total: logs.length,
      successCount: logs.filter((l) => l.status === "success").length,
      failedCount: logs.filter((l) => l.status === "failed").length,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== HOSTHEAVEN ROUTES (USER) ====================
async function findOwnedOrderByVmId(userId, vmId) {
  return Order.findOne({ user: userId, vmId: Number(vmId) });
}

app.get("/api/vps/my-hostheaven-vps", protect, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.userId, vmId: { $ne: null } });
    if (!orders.length) return res.json({ success: true, vms: [] });
    const allVms = await getVmOverviewCached();
    const orderVmIds = orders.map(o => Number(o.vmId));
    const vms = (allVms.orders || [])
      .filter(v => orderVmIds.includes(Number(v.vmId)))
      .map(v => {
        const o = orders.find(x => Number(x.vmId) === Number(v.vmId));
        return { ...v, deliveryPassword: o.deliveryPassword, orderId: o._id, planName: o.nameOrIp || o.planName };
      });
    res.json({ success: true, vms });
  } catch (err) {
    res.json({ success: false, vms: [], message: err.message });
  }
});

app.post("/api/vps/hostheaven-control", protect, guardVm(actionKey), async (req, res) => {
  try {
    const { vmId, action } = req.body;
    if (!["start", "stop", "reboot"].includes(action)) {
  return res.status(400).json({ success: false, message: "Invalid action." });
}
       const order = await findOwnedOrderByVmId(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const data = await hostHeavenAPI(`/api/users/${hostHeavenUserId}/vms/${vmId}/control?action=${action}`, "POST", {});
    res.json({ success: true, data });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

app.post("/api/vps/hostheaven-change-password", protect, guardVm("password"), async (req, res) => {
  try {
    const { vmId, newPassword } = req.body;
    if (!isAlnumVmPassword(newPassword)) {
  return res.json({ success: false, message: "Password 8-72 characters ka ho, sirf letters aur numbers (special character nahi)." });
}
    const order = await findOwnedOrderByVmId(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const tok = await getHostHeavenToken();
    const result = await fetch(`${HOSTHEAVEN_BASE}/api/users/${hostHeavenUserId}/vms/${vmId}/password`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}`, "X-Reseller-Domain": RESELLER_DOMAIN },
      body: JSON.stringify({ password: newPassword }),
    });
    const data = await result.json();
if (!/success|updated/i.test(data?.message || "")) {
  return res.json({ success: false, message: data?.message || data?.error || "Password change nahi hua." });
}
order.deliveryPassword = newPassword;
order.pwSetPending = false;     // pending auto-password ko cancel karo
order.pwSetValueEnc = "";
await order.save();
    res.json({ success: true, data });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

app.get("/api/vps/hostheaven-isos/:vmId", protect, async (req, res) => {
  try {
    const { vmId } = req.params;
    const order = await findOwnedOrderByVmId(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const vmDetails = await hostHeavenAPI(`/api/users/orders/${vmId}/details`);
    const zoneId = vmDetails.zoneId;
    const isos = await hostHeavenAPI(`/api/users/zones/${zoneId}/isos`);
    res.json({ success: true, isos, zoneId });
  } catch (err) {
    res.json({ success: false, isos: [], message: err.message });
  }
});

const rebuildInProgress = new Set();
app.post("/api/vps/hostheaven-rebuild", protect, guardVm("rebuild"), async (req, res) => {
  try {
    const { vmId, isoId } = req.body;
    const order = await findOwnedOrderByVmId(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    if (rebuildInProgress.has(String(vmId))) {
      return res.json({ success: false, message: "Rebuild already chal rahi hai, thodi der wait karo." });
    }
    rebuildInProgress.add(String(vmId));
    const vmDetails = await hostHeavenAPI(`/api/users/orders/${vmId}/details`);
    const zoneId = vmDetails.zoneId;
    const zoneIsos = await hostHeavenAPI(`/api/users/zones/${zoneId}/isos`);
    const validIso = zoneIsos.find(iso => iso.id === Number(isoId));
    if (!validIso) {
      rebuildInProgress.delete(String(vmId));
      return res.json({ success: false, message: `Selected OS zone ke liye valid nahi. Valid: ${zoneIsos.map(i => i.name).join(", ")}` });
    }
    const tok = await getHostHeavenToken();
    const result = await fetch(`${HOSTHEAVEN_BASE}/api/users/${hostHeavenUserId}/vms/${vmId}/rebuild?isoId=${validIso.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}`, "X-Reseller-Domain": RESELLER_DOMAIN },
      body: JSON.stringify({}),
    });
    const data = await result.json();
    setTimeout(() => rebuildInProgress.delete(String(vmId)), 3 * 60 * 1000);
    if (data.message === "Rebuild initiated.") {
  await scheduleRebuildPassword(order, "hh");
  res.json({ success: true, data });
} else {
      rebuildInProgress.delete(String(vmId));
      res.json({ success: false, message: data.message || "Failed" });
    }
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

app.get("/api/vps/hostheaven-lock-status/:vmId", protect, async (req, res) => {
  try {
    const owned = await findOwnedOrderByVmId(req.userId, req.params.vmId);
if (!owned) return res.json({ success: false, isLocked: false });
    const data = await hostHeavenAPI(`/api/vms/${req.params.vmId}/lock-status`);
    const isLocked = data.isLocked || ["SUSPENDED", "LOCKED", "ERROR"].includes(data.status);
    res.json({ success: true, isLocked, status: data.status || "" });
  } catch (err) {
    res.json({ success: false, isLocked: false });
  }
});

app.get("/api/admin/hostheaven-live-vms", protect, isAdmin, async (req, res) => {
  try {
    const data = await getVmOverviewCached();
    const vms = (data.orders || []).map(v => ({
      vmId: v.vmId, ip: v.ipAddress, os: v.os || "", plan: v.serverPlan || "", status: v.liveState || "",
    }));
    res.json({ success: true, vms });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});
// ==================== END HOSTHEAVEN ROUTES ====================
// ==================== METRICSX ROUTES ====================
async function mxFindOwned(userId, vmId) {
  if (!mxValidId(vmId)) return null;
  return Order.findOne({ user: userId, mxVmId: String(vmId) });
}

app.get("/api/mx/my-vps", protect, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.userId, mxVmId: { $ne: null } });
    if (!orders.length) return res.json({ success: true, vms: [] });
    const all = await mxOverview();
    const ids = orders.map((o) => String(o.mxVmId));
    const vms = all
      .filter((v) => ids.includes(String(v.id)))
      .map((v) => ({ vmId: v.id, liveState: v.power_state || "" }));
    res.json({ success: true, vms });
  } catch (err) {
    res.json({ success: false, vms: [], message: err.message });
  }
});

app.post("/api/mx/control", protect, guardVm(actionKey), async (req, res) => {
  try {
    const { vmId, action } = req.body;
    if (!["start", "stop", "reboot"].includes(action)) {
      return res.status(400).json({ success: false, message: "Invalid action." });
    }
    const order = await mxFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const r = await mxApi(`/vms/${vmId}/power`, "POST", { action });
    mxOverviewCache = null;
    res.json({ success: true, data: r.data });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

app.post("/api/mx/change-password", protect, guardVm("password"), async (req, res) => {
  try {
    const { vmId, newPassword } = req.body;
    if (!isSafeVmPassword(newPassword)) {
      return res.json({ success: false, message: "Password 8-72 characters ka ho, aur space ya < > \" ' ` \\ & use na karo." });
    }
    const order = await mxFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const r = await mxApi(`/vms/${vmId}/password`, "POST", { password: newPassword });
    order.deliveryPassword = newPassword;
    await order.save();
    res.json({ success: true, data: r.data });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

app.get("/api/mx/isos/:vmId", protect, async (req, res) => {
  try {
    const order = await mxFindOwned(req.userId, req.params.vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const r = await mxApi(`/vms/${req.params.vmId}/os-options`);
    res.json({ success: true, isos: r.data || [] });
  } catch (err) {
    res.json({ success: false, isos: [], message: err.message });
  }
});

const mxRebuildInProgress = new Set();
app.post("/api/mx/rebuild", protect, guardVm("rebuild"), async (req, res) => {
  const { vmId, isoId } = req.body;
  const lockKey = String(vmId);
  try {
    const order = await mxFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    if (mxRebuildInProgress.has(lockKey)) {
      return res.json({ success: false, message: "Rebuild already chal rahi hai, thodi der wait karo." });
    }
    mxRebuildInProgress.add(lockKey);

    const opts = (await mxApi(`/vms/${vmId}/os-options`)).data || [];
    const validOs = opts.find((o) => o.id === Number(isoId));
    if (!validOs) {
      mxRebuildInProgress.delete(lockKey);
      return res.json({ success: false, message: "Selected OS valid nahi hai." });
    }

    const vm = (await mxApi(`/vms/${vmId}`)).data;
    const newPassword = crypto.randomBytes(9).toString("base64").replace(/[+/=]/g, "x") + "!9a";
    await mxApi(`/vms/${vmId}/rebuild`, "POST", {
      os_id: validOs.id,
      confirm: vm.hostname,
      password: newPassword,
    });

    order.deliveryPassword = newPassword;
    order.deliveryOS = validOs.name;
    await order.save();
    mxOverviewCache = null;

    setTimeout(() => mxRebuildInProgress.delete(lockKey), 3 * 60 * 1000);
    res.json({ success: true, data: { message: "Rebuild initiated." } });
  } catch (err) {
    mxRebuildInProgress.delete(lockKey);
    res.json({ success: false, message: err.message });
  }
});

app.get("/api/mx/admin/live-vms", protect, isAdmin, async (req, res) => {
  try {
    const all = await mxOverview();
    const vms = all.map((v) => ({
      vmId: v.id,
      ip: v.primary_ip || "",
      os: v.os?.name || "",
      plan: v.plan?.name || "",
      status: v.power_state || v.status || "",
    }));
    res.json({ success: true, vms });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

app.get("/api/mx/admin/test", protect, isAdmin, async (req, res) => {
  try {
    const ping = await mxApi("/ping");
    const all = await mxOverview();
    res.json({ success: true, loggedIn: true, yourIp: ping.data.ip, keyAccess: ping.data.key?.access, vmCount: all.length });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

app.put("/api/mx/admin/link/:orderId", protect, isAdmin, async (req, res) => {
  try {
    const mxVmId = String(req.body.mxVmId || "").trim();
    if (!mxValidId(mxVmId)) return res.status(400).json({ message: "mxVmId valid UUID hona chahiye." });
    const order = await Order.findByIdAndUpdate(req.params.orderId, { mxVmId }, { new: true });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });
    res.json({ message: "MetricsX VM link ho gaya.", order });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/mx/admin/link-latest", protect, isAdmin, async (req, res) => {
  try {
    const mxVmId = String(req.body.mxVmId || "").trim();
    const email = String(req.body.email || "").toLowerCase().trim();
    if (!mxValidId(mxVmId) || !email) return res.status(400).json({ message: "email aur valid mxVmId (UUID) zaroori hai." });
    const user = await User.findOne({ email });
    if (!user) return res.status(404).json({ message: "User nahi mila." });
    const order = await Order.findOne({ user: user._id }).sort({ createdAt: -1 });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });
    order.mxVmId = mxVmId;
    await order.save();
    res.json({ message: "MetricsX VM link ho gaya.", order });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== END METRICSX ROUTES ====================
// ==================== PRIMEVM ROUTES ====================
async function pvFindOwned(userId, vmId) {
  return Order.findOne({ user: userId, pvVmId: Number(vmId) });
}

// ---- User: apne PrimeVM VMs ki live state ----
app.get("/api/pv/my-vps", protect, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.userId, pvVmId: { $ne: null } });
    if (!orders.length) return res.json({ success: true, vms: [] });
    const all = await pvOverview();
    const ids = orders.map((o) => Number(o.pvVmId));
    const vms = (all.orders || [])
      .filter((v) => ids.includes(Number(v.vmId)))
      .map((v) => ({ vmId: v.vmId, liveState: v.liveState || "" }));
    res.json({ success: true, vms });
  } catch (err) {
    res.json({ success: false, vms: [], message: err.message });
  }
});

// ---- User: start / stop / reboot ----
app.post("/api/pv/control", protect, guardVm(actionKey), async (req, res) => {
  try {
    const { vmId, action } = req.body;
    if (!["start", "stop", "reboot"].includes(action)) {
      return res.status(400).json({ success: false, message: "Invalid action." });
    }
    const order = await pvFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    await pvLogin();
    const data = await pvApi(`/api/users/${pvUserId}/vms/${Number(vmId)}/control?action=${action}`, "POST", {});
    res.json({ success: true, data });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- User: password change ----
app.post("/api/pv/change-password", protect, guardVm("password"), async (req, res) => {
  try {
    const { vmId, newPassword } = req.body;
    if (!isSafeVmPassword(newPassword)) {
      return res.json({ success: false, message: "Password 8-72 characters ka ho, aur space ya < > \" ' ` \\ & use na karo." });
    }
    const order = await pvFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    await pvLogin();
    const data = await pvApi(`/api/users/${pvUserId}/vms/${Number(vmId)}/password`, "PUT", { password: newPassword });
    if (!/success|updated/i.test(data?.message || "")) {
      return res.json({ success: false, message: data?.message || data?.error || "Password change nahi hua." });
    }
    order.deliveryPassword = newPassword;
    order.pwSetPending = false;
order.pwSetValueEnc = "";
    await order.save();
    res.json({ success: true, data });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- User: OS list (rebuild ke liye) ----
app.get("/api/pv/isos/:vmId", protect, async (req, res) => {
  try {
    const { vmId } = req.params;
    const order = await pvFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const details = await pvApi(`/api/users/orders/${Number(vmId)}/details`);
    const isos = await pvApi(`/api/users/zones/${details.zoneId}/isos`);
    res.json({ success: true, isos, zoneId: details.zoneId });
  } catch (err) {
    res.json({ success: false, isos: [], message: err.message });
  }
});

// ---- User: rebuild ----
const pvRebuildInProgress = new Set();
app.post("/api/pv/rebuild", protect, guardVm("rebuild"), async (req, res) => {
  const { vmId, isoId } = req.body;
  const lockKey = String(vmId);
  try {
    const order = await pvFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    if (pvRebuildInProgress.has(lockKey)) {
      return res.json({ success: false, message: "Rebuild already chal rahi hai, thodi der wait karo." });
    }
    pvRebuildInProgress.add(lockKey);

    const details = await pvApi(`/api/users/orders/${Number(vmId)}/details`);
    const zoneIsos = await pvApi(`/api/users/zones/${details.zoneId}/isos`);
    const validIso = zoneIsos.find((i) => i.id === Number(isoId));
    if (!validIso) {
      pvRebuildInProgress.delete(lockKey);
      return res.json({ success: false, message: "Selected OS valid nahi hai." });
    }
    await pvLogin();
    const data = await pvApi(`/api/users/${pvUserId}/vms/${Number(vmId)}/rebuild?isoId=${validIso.id}`, "POST", {});
    setTimeout(() => pvRebuildInProgress.delete(lockKey), 3 * 60 * 1000);
    if (data.message === "Rebuild initiated.") {
  await scheduleRebuildPassword(order, "pv");
  res.json({ success: true, data });
} else {
      pvRebuildInProgress.delete(lockKey);
      res.json({ success: false, message: data.message || "Failed" });
    }
  } catch (err) {
    pvRebuildInProgress.delete(lockKey);
    res.json({ success: false, message: err.message });
  }
});

// ---- Admin: PrimeVM ke saare VMs (Find VM ke liye) ----
app.get("/api/pv/admin/live-vms", protect, isAdmin, async (req, res) => {
  try {
    const data = await pvOverview();
    const vms = (data.orders || []).map((v) => ({
      vmId: v.vmId, ip: v.ipAddress || "", os: v.os || "", plan: v.serverPlan || "", status: v.liveState || "",
    }));
    res.json({ success: true, vms });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- Admin: connection test ----
app.get("/api/pv/admin/test", protect, isAdmin, async (req, res) => {
  try {
    await pvLogin();
    const data = await pvOverview();
    res.json({ success: true, loggedIn: true, vmCount: (data.orders || []).length });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- Admin: kisi order ko PrimeVM VM se jodo ----
app.put("/api/pv/admin/link/:orderId", protect, isAdmin, async (req, res) => {
  try {
    const pvVmId = Number(req.body.pvVmId);
    if (!pvVmId) return res.status(400).json({ message: "pvVmId zaroori hai." });
    const order = await Order.findByIdAndUpdate(req.params.orderId, { pvVmId }, { new: true });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });
    res.json({ message: "PrimeVM VM link ho gaya.", order });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== END PRIMEVM ROUTES ====================
// ==================== VIRTUALIZOR ROUTES ====================
async function vzFindOwned(userId, vmId) {
  const n = Number(vmId);
  if (!n) return null;
  return Order.findOne({ user: userId, vzVmId: n });
}

// ---- User: apne VMs ki live state ----
app.get("/api/vz/my-vps", protect, async (req, res) => {
  try {
    const orders = await Order.find({ user: req.userId, vzVmId: { $ne: null } });
    if (!orders.length) return res.json({ success: true, vms: [] });
    const all = await vzOverview();
    const ids = orders.map((o) => Number(o.vzVmId));
    const vms = all
      .filter((v) => ids.includes(v.vmId))
      .map((v) => ({ vmId: v.vmId, liveState: v.running ? "running" : "stopped" }));
    res.json({ success: true, vms });
  } catch (err) {
    res.json({ success: false, vms: [], message: err.message });
  }
});

// ---- User: start / stop / reboot ----
app.post("/api/vz/control", protect, guardVm(actionKey), async (req, res) => {
  try {
    const { vmId, action } = req.body;
    if (!["start", "stop", "reboot"].includes(action)) {
      return res.status(400).json({ success: false, message: "Invalid action." });
    }
    const order = await vzFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const act = action === "reboot" ? "restart" : action;
    const r = await vzApi(act, { svs: Number(vmId), do: 1 });
    if (!r.done) return res.json({ success: false, message: "Action nahi hua." });
    vzOverviewCache = null;
    res.json({ success: true, data: { message: r.done.msg || "ok" } });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- User: password change ----
app.post("/api/vz/change-password", protect, guardVm("password"), async (req, res) => {
  try {
    const { vmId, newPassword } = req.body;
    if (!isSafeVmPassword(newPassword)) {
      return res.json({ success: false, message: "Password 8-72 characters ka ho, aur space ya < > \" ' ` \\ & use na karo." });
    }
    const order = await vzFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const r = await vzApi(
      "changepassword",
      { svs: Number(vmId), do: 1 },
      { changepass: 1, newpass: newPassword, conf: newPassword }
    );
    if (!r.done) return res.json({ success: false, message: "Password change nahi hua." });
    order.deliveryPassword = newPassword;
    await order.save();
    res.json({ success: true, data: { message: r.done.msg || "Password changed" } });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- User: OS list (rebuild ke liye) ----
app.get("/api/vz/isos/:vmId", protect, async (req, res) => {
  try {
    const order = await vzFindOwned(req.userId, req.params.vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    const r = await vzApi("ostemplate", { svs: Number(req.params.vmId) });
    res.json({ success: true, isos: vzFlattenOs(r.oslist) });
  } catch (err) {
    res.json({ success: false, isos: [], message: err.message });
  }
});

// ---- User: rebuild ----
const vzRebuildInProgress = new Set();
app.post("/api/vz/rebuild", protect, guardVm("rebuild"), async (req, res) => {
  const { vmId, isoId } = req.body;
  const lockKey = String(vmId);
  try {
    const order = await vzFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    if (vzRebuildInProgress.has(lockKey)) {
      return res.json({ success: false, message: "Rebuild already chal rahi hai, thodi der wait karo." });
    }
    vzRebuildInProgress.add(lockKey);

    const r0 = await vzApi("ostemplate", { svs: Number(vmId) });
    const validOs = vzFlattenOs(r0.oslist).find((o) => o.id === Number(isoId));
    if (!validOs) {
      vzRebuildInProgress.delete(lockKey);
      return res.json({ success: false, message: "Selected OS valid nahi hai." });
    }

    const newPassword = crypto.randomBytes(9).toString("base64").replace(/[+/=]/g, "x") + "!9a";
    const r = await vzApi(
      "ostemplate",
      { svs: Number(vmId) },
      { reinsos: 1, newos: validOs.id, newpass: newPassword, conf: newPassword, vid: Number(vmId) }
    );
    if (!r.done) {
      vzRebuildInProgress.delete(lockKey);
      return res.json({ success: false, message: "Rebuild shuru nahi hua." });
    }

    order.deliveryPassword = newPassword;
    order.deliveryOS = validOs.name;
    await order.save();
    vzOverviewCache = null;

    setTimeout(() => vzRebuildInProgress.delete(lockKey), 3 * 60 * 1000);
    res.json({ success: true, data: { message: "Rebuild initiated." } });
  } catch (err) {
    vzRebuildInProgress.delete(lockKey);
    res.json({ success: false, message: err.message });
  }
});

// ---- Admin: panel ke saare VMs (Find VM ke liye) ----
app.get("/api/vz/admin/live-vms", protect, isAdmin, async (req, res) => {
  try {
    const all = await vzOverview();
    res.json({
      success: true,
      vms: all.map((v) => ({ vmId: v.vmId, ip: v.ip, os: v.os, plan: v.plan, status: v.running ? "running" : "stopped" })),
    });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- Admin: connection test (sample me panel ka asli response dikhega) ----
app.get("/api/vz/admin/test", protect, isAdmin, async (req, res) => {
  try {
    const all = await vzOverview();
    res.json({ success: true, vmCount: all.length, sample: all[0] ? all[0].raw : null });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- Admin: order ko VM se jodo ----
app.put("/api/vz/admin/link/:orderId", protect, isAdmin, async (req, res) => {
  try {
    const vzVmId = Number(req.body.vzVmId);
    if (!vzVmId) return res.status(400).json({ message: "vzVmId zaroori hai." });
    const order = await Order.findByIdAndUpdate(req.params.orderId, { vzVmId }, { new: true });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });
    res.json({ message: "Virtualizor VM link ho gaya.", order });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== END VIRTUALIZOR ROUTES ====================
// ==================== NETWORK REPAIR (NAYA) ====================
// Ye route VM ka network dobara configure karta hai. Dhyan: VM reboot hota hai.
// Abuse na ho isliye har VM par 5 minute ka cooldown hai.
const networkRepairCooldown = new Map();
const NETWORK_REPAIR_COOLDOWN_MS = 5 * 60 * 1000;

function networkRepairWaitSeconds(key) {
  const left = NETWORK_REPAIR_COOLDOWN_MS - (Date.now() - (networkRepairCooldown.get(key) || 0));
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

// ---- HostHeaven VM ke liye ----
app.post("/api/vps/hostheaven-network-repair", protect, guardVm("network"), async (req, res) => {
  try {
    const { vmId } = req.body;
    const order = await findOwnedOrderByVmId(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    if (!["delivered", "active"].includes(order.status)) {
      return res.json({ success: false, message: "Ye order abhi active nahi hai." });
    }

    const key = `hh_${Number(vmId)}`;
    const wait = networkRepairWaitSeconds(key);
    if (wait > 0) {
      return res.json({ success: false, message: `${wait} second baad dobara try karo.` });
    }

    const data = await hostHeavenAPI(`/api/users/vms/${Number(vmId)}/reconfigure-network`, "POST", {});
    if (!/initiated|success/i.test(data?.message || "")) {
      return res.json({ success: false, message: data?.message || data?.error || "Network repair nahi ho paya." });
    }

    networkRepairCooldown.set(key, Date.now());
    res.json({ success: true, message: data.message });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});

// ---- PrimeVM VM ke liye ----
app.post("/api/pv/network-repair", protect, guardVm("network"), async (req, res) => {
  try {
    const { vmId } = req.body;
    const order = await pvFindOwned(req.userId, vmId);
    if (!order) return res.status(403).json({ success: false, message: "Ye VM aapka nahi hai." });
    if (!["delivered", "active"].includes(order.status)) {
      return res.json({ success: false, message: "Ye order abhi active nahi hai." });
    }

    const key = `pv_${Number(vmId)}`;
    const wait = networkRepairWaitSeconds(key);
    if (wait > 0) {
      return res.json({ success: false, message: `${wait} second baad dobara try karo.` });
    }

    const data = await pvApi(`/api/users/vms/${Number(vmId)}/reconfigure-network`, "POST", {});
    if (!/initiated|success/i.test(data?.message || "")) {
      return res.json({ success: false, message: data?.message || data?.error || "Network repair nahi ho paya." });
    }

    networkRepairCooldown.set(key, Date.now());
    res.json({ success: true, message: data.message });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});
// ==================== END NETWORK REPAIR ====================
// ==================== CUSTOMER SHARE LINK ====================
const shareLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60,
  message: { message: "Bahut zyada requests. Thodi der baad try karo." },
});
const sha256 = (t) => crypto.createHash("sha256").update(t).digest("hex");

async function findOrderByShareToken(token) {
  if (typeof token !== "string" || !/^[0-9a-f]{48}$/.test(token)) return null;
  return Order.findOne({
    shareTokenHash: sha256(token),
    shareEnabled: true,
    status: { $in: ["delivered", "active"] },
  });
}

// Link banao — sirf order ka malik (seller) bana sakta hai
app.post("/api/vps/orders/:id/share", protect, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id))
      return res.status(400).json({ message: "Invalid order." });
    const order = await Order.findOne({ _id: req.params.id, user: req.userId });
    if (!order) return res.status(404).json({ message: "Order nahi mila." });
    if (!order.vmId && !order.mxVmId && !order.pvVmId && !order.vzVmId)
      return res.status(400).json({ message: "Is order me VM linked nahi hai." });

    const token = crypto.randomBytes(24).toString("hex"); // 48 hex chars
    order.shareTokenHash = sha256(token);
    order.shareEnabled = true;
    await order.save();
    res.json({ url: `https://serverbazar.com/share.html?t=${token}` });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// Link band karo
app.delete("/api/vps/orders/:id/share", protect, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id))
      return res.status(400).json({ message: "Invalid order." });
    const order = await Order.findOneAndUpdate(
      { _id: req.params.id, user: req.userId },
      { shareEnabled: false, $unset: { shareTokenHash: 1 } }
    );
    if (!order) return res.status(404).json({ message: "Order nahi mila." });
    res.json({ message: "Link band ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// PUBLIC: customer apna VM dekhe
app.get("/api/share/:token", shareLimiter, async (req, res) => {
  try {
    const o = await findOrderByShareToken(req.params.token);
    if (!o) return res.status(404).json({ message: "Link invalid ya band hai." });

    let liveState = "";
    try {
      if (o.pvVmId) liveState = ((await pvOverview()).orders || []).find(v => Number(v.vmId) === Number(o.pvVmId))?.liveState || "";
      else if (o.mxVmId) liveState = (await mxOverview()).find(v => String(v.id) === String(o.mxVmId))?.power_state || "";
      else if (o.vmId) liveState = ((await getVmOverviewCached()).orders || []).find(v => Number(v.vmId) === Number(o.vmId))?.liveState || "";
            else if (o.vzVmId) { const vz = (await vzOverview()).find(v => v.vmId === Number(o.vzVmId)); liveState = vz ? (vz.running ? "running" : "stopped") : ""; }
    } catch (e) {}

    res.json({
      plan: o.nameOrIp || o.planName,
      ram: o.ram,
      ip: o.deliveryIp,
      port: o.deliveryPort,
      username: o.deliveryUsername || "root",
      password: o.deliveryPassword,
      os: o.deliveryOS,
            expiresAt: o.expiresAt,
      pwSetPending: !!o.pwSetPending,
      liveState,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
});

// PUBLIC: start / stop / reboot
const shareCooldown = new Map();
app.post("/api/share/:token/control", shareLimiter, guardVm(actionKey), async (req, res) => {
  try {
    const { action } = req.body;
    if (!["start", "stop", "reboot"].includes(action))
      return res.status(400).json({ success: false, message: "Invalid action." });

    const o = await findOrderByShareToken(req.params.token);
    if (!o) return res.status(404).json({ success: false, message: "Link invalid ya band hai." });

    const key = String(o._id);
    if (Date.now() - (shareCooldown.get(key) || 0) < 60000)
      return res.status(429).json({ success: false, message: "1 minute baad dobara try karo." });

    if (o.pvVmId) {
      await pvLogin();
      await pvApi(`/api/users/${pvUserId}/vms/${Number(o.pvVmId)}/control?action=${action}`, "POST", {});
    } else if (o.mxVmId) {
      await mxApi(`/vms/${o.mxVmId}/power`, "POST", { action });
      mxOverviewCache = null;
    } else if (o.vmId) {
      await getHostHeavenToken();
      await hostHeavenAPI(`/api/users/${hostHeavenUserId}/vms/${Number(o.vmId)}/control?action=${action}`, "POST", {});
    } else if (o.vzVmId) {
      const act = action === "reboot" ? "restart" : action;
      const r = await vzApi(act, { svs: Number(o.vzVmId), do: 1 });
      if (!r.done) throw new Error("Action nahi hua.");
      vzOverviewCache = null;
    } else {
      return res.status(400).json({ success: false, message: "VM linked nahi hai." });
    }
    shareCooldown.set(key, Date.now());
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, message: err.message });
  }
});
// PUBLIC: customer ke liye OS list
app.get("/api/share/:token/isos", shareLimiter, async (req, res) => {
  try {
    const o = await findOrderByShareToken(req.params.token);
    if (!o) return res.status(404).json({ success: false, isos: [], message: "Link invalid ya band hai." });
    let isos = [];
    if (o.pvVmId) {
      const d = await pvApi(`/api/users/orders/${Number(o.pvVmId)}/details`);
      isos = await pvApi(`/api/users/zones/${d.zoneId}/isos`);
    } else if (o.mxVmId) {
      isos = (await mxApi(`/vms/${o.mxVmId}/os-options`)).data || [];
    } else if (o.vmId) {
      const d = await hostHeavenAPI(`/api/users/orders/${Number(o.vmId)}/details`);
      isos = await hostHeavenAPI(`/api/users/zones/${d.zoneId}/isos`);
    } else if (o.vzVmId) {
      const r = await vzApi("ostemplate", { svs: Number(o.vzVmId) });
      isos = vzFlattenOs(r.oslist);
    }
    const list = (Array.isArray(isos) ? isos : []).map(i => ({
      id: i.id, name: i.name, windows: i.osType === "WINDOWS" || i.family === "windows" || /windows/i.test(i.name || ""),
    }));
    res.json({ success: true, isos: list });
  } catch (err) {
    res.json({ success: false, isos: [], message: err.message });
  }
});

// PUBLIC: customer Format / Rebuild
app.post("/api/share/:token/rebuild", shareLimiter, guardVm("rebuild"), async (req, res) => {
  let lockSet = null, lock = null;
  try {
    const o = await findOrderByShareToken(req.params.token);
    if (!o) return res.status(404).json({ success: false, message: "Link invalid ya band hai." });
    const isoId = Number(req.body.isoId);
    if (!isoId) return res.status(400).json({ success: false, message: "OS select karo." });

    if (o.pvVmId) { lockSet = pvRebuildInProgress; lock = String(o.pvVmId); }
    else if (o.mxVmId) { lockSet = mxRebuildInProgress; lock = String(o.mxVmId); }
    else if (o.vmId) { lockSet = rebuildInProgress; lock = String(o.vmId); }
        else if (o.vzVmId) { lockSet = vzRebuildInProgress; lock = String(o.vzVmId); }
    else return res.status(400).json({ success: false, message: "VM linked nahi hai." });

    if (lockSet.has(lock)) return res.json({ success: false, message: "Rebuild already chal rahi hai, thodi der wait karo." });
    lockSet.add(lock);
    const _set = lockSet, _lock = lock;
    setTimeout(() => _set.delete(_lock), 3 * 60 * 1000);

    if (o.pvVmId) {
      const d = await pvApi(`/api/users/orders/${Number(o.pvVmId)}/details`);
      const zoneIsos = await pvApi(`/api/users/zones/${d.zoneId}/isos`);
      const valid = zoneIsos.find(i => i.id === isoId);
      if (!valid) throw new Error("Selected OS valid nahi hai.");
      await pvLogin();
      const data = await pvApi(`/api/users/${pvUserId}/vms/${Number(o.pvVmId)}/rebuild?isoId=${valid.id}`, "POST", {});
      if (data.message !== "Rebuild initiated.") throw new Error(data.message || "Failed");
      await scheduleRebuildPassword(o, "pv");
    } else if (o.mxVmId) {
      const opts = (await mxApi(`/vms/${o.mxVmId}/os-options`)).data || [];
      const valid = opts.find(x => x.id === isoId);
      if (!valid) throw new Error("Selected OS valid nahi hai.");
      const vm = (await mxApi(`/vms/${o.mxVmId}`)).data;
      const newPassword = crypto.randomBytes(9).toString("base64").replace(/[+/=]/g, "x") + "!9a";
      await mxApi(`/vms/${o.mxVmId}/rebuild`, "POST", { os_id: valid.id, confirm: vm.hostname, password: newPassword });
      o.deliveryPassword = newPassword;
      o.deliveryOS = valid.name;
      await o.save();
      mxOverviewCache = null;
    } else if (o.vzVmId) {
      const r0 = await vzApi("ostemplate", { svs: Number(o.vzVmId) });
      const valid = vzFlattenOs(r0.oslist).find(x => x.id === isoId);
      if (!valid) throw new Error("Selected OS valid nahi hai.");
      const newPassword = crypto.randomBytes(9).toString("base64").replace(/[+/=]/g, "x") + "!9a";
      const r = await vzApi(
        "ostemplate",
        { svs: Number(o.vzVmId) },
        { reinsos: 1, newos: valid.id, newpass: newPassword, conf: newPassword, vid: Number(o.vzVmId) }
      );
      if (!r.done) throw new Error("Rebuild shuru nahi hua.");
      o.deliveryPassword = newPassword;
      o.deliveryOS = valid.name;
      await o.save();
      vzOverviewCache = null;
    } else {
      const d = await hostHeavenAPI(`/api/users/orders/${Number(o.vmId)}/details`);
      const zoneIsos = await hostHeavenAPI(`/api/users/zones/${d.zoneId}/isos`);
      const valid = zoneIsos.find(i => i.id === isoId);
      if (!valid) throw new Error("Selected OS valid nahi hai.");
      await getHostHeavenToken();
      const data = await hostHeavenAPI(`/api/users/${hostHeavenUserId}/vms/${Number(o.vmId)}/rebuild?isoId=${valid.id}`, "POST", {});
      if (data.message !== "Rebuild initiated.") throw new Error(data.message || "Failed");
      await scheduleRebuildPassword(o, "hh");
    }
    res.json({ success: true });
  } catch (err) {
    if (lockSet && lock) lockSet.delete(lock);
    res.json({ success: false, message: err.message });
  }
});
// ==================== END CUSTOMER SHARE LINK ====================
// ==================== WALLET ROUTES ====================

// ---------- BALANCE DEKHO ----------
app.get("/api/wallet/balance", protect, async (req, res) => {
  try {
    const wallet = await Wallet.findOne({ user: req.userId });
    res.json({ balance: wallet ? wallet.balance : 0 });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ==================== ADMIN WALLET ROUTES ====================

// Rate limit — galti se ya kisi script se bulk balance edit na ho paye
const adminWalletLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { message: "Bahut zyada wallet actions ho gaye. Thodi der baad try karo." },
});

// ---------- SAARE USERS KA WALLET BALANCE (LIST) ----------
app.get("/api/admin/wallets", protect, isAdmin, async (req, res) => {
  try {
    const users = await User.find().select("name email phone").sort({ name: 1 });
    const wallets = await Wallet.find();

    const walletMap = {};
    wallets.forEach((w) => { walletMap[w.user.toString()] = w.balance; });

    const result = users.map((u) => ({
      userId: u._id,
      name: u.name,
      email: u.email,
      phone: u.phone || "",
      balance: walletMap[u._id.toString()] || 0,
    }));

    res.json(result);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- KISI EK USER KI TRANSACTION HISTORY ----------
app.get("/api/admin/wallets/:userId/transactions", protect, isAdmin, async (req, res) => {
  try {
    const transactions = await WalletTransaction.find({ user: req.params.userId })
      .populate("adminId", "name email")
      .sort({ createdAt: -1 })
      .limit(200);
    res.json(transactions);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- WALLET BALANCE MANUALLY ADJUST KARO (CREDIT / DEBIT) ----------
// Body: { amount, type: "credit"|"debit", reason }
// Security:
//  - Amount hamesha positive number, type explicit "credit"/"debit" (sign-flip galti se na ho)
//  - Reason MANDATORY hai — har admin action ka audit trail rahega
//  - Debit tabhi hoga jab balance sufficient ho (negative balance allowed nahi)
//  - Mongo transaction se balance update + log ek saath atomic hote hain
//  - adminId save hota hai — pata chalega kis admin ne kab kya kiya
app.put("/api/admin/wallets/:userId", protect, isAdmin, adminWalletLimiter, async (req, res) => {
  try {
    const { amount, type, reason } = req.body;
    const numAmount = Number(amount);

    if (!numAmount || numAmount <= 0 || !isFinite(numAmount)) {
      return res.status(400).json({ message: "Amount ek valid positive number hona chahiye." });
    }
    if (!["credit", "debit"].includes(type)) {
      return res.status(400).json({ message: "Type 'credit' ya 'debit' hi ho sakta hai." });
    }
    if (!reason || !reason.trim()) {
      return res.status(400).json({ message: "Reason likhna zaroori hai (audit ke liye)." });
    }

    const targetUser = await User.findById(req.params.userId);
    if (!targetUser) {
      return res.status(404).json({ message: "User nahi mila." });
    }

    const session = await mongoose.startSession();
    try {
      session.startTransaction();

      let wallet = await Wallet.findOne({ user: req.params.userId }).session(session);
      if (!wallet) {
        const created = await Wallet.create([{ user: req.params.userId, balance: 0 }], { session });
        wallet = created[0];
      }

      if (type === "debit" && wallet.balance < numAmount) {
        await session.abortTransaction();
        session.endSession();
        return res.status(400).json({ message: `User ka balance sirf ₹${wallet.balance} hai, itna debit nahi ho sakta.` });
      }

      wallet.balance += type === "credit" ? numAmount : -numAmount;
      await wallet.save({ session });

      await WalletTransaction.create([{
        user: req.params.userId,
        type,
        amount: numAmount,
        description: `Admin Adjustment: ${reason.trim()}`,
        adminId: req.userId,
        status: "completed",
      }], { session });

      await session.commitTransaction();
      session.endSession();

      // Fire-and-forget Telegram alert — koi bhi manual wallet edit turant log ho
      try {
        const admin = await User.findById(req.userId).select("name email");
        sendTelegramMessage(
          [
            `⚙️ <b>Admin Wallet Adjustment</b>`,
            ``,
            `👤 <b>User:</b> ${escapeHtml(targetUser.name)} (${escapeHtml(targetUser.email)})`,
            `🛠️ <b>Admin:</b> ${escapeHtml(admin?.name)} (${escapeHtml(admin?.email)})`,
            `${type === "credit" ? "➕" : "➖"} <b>${type.toUpperCase()}:</b> ₹${numAmount}`,
            `📝 <b>Reason:</b> ${escapeHtml(reason.trim())}`,
            `💰 <b>Naya Balance:</b> ₹${wallet.balance}`,
          ].join("\n")
        );
      } catch (e) {}

      res.json({ message: "Wallet update ho gaya.", balance: wallet.balance });
    } catch (err) {
      await session.abortTransaction();
      session.endSession();
      throw err;
    }
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== END ADMIN WALLET ROUTES ====================

// ---------- TRANSACTION HISTORY ----------
app.get("/api/wallet/transactions", protect, async (req, res) => {
  try {
    const transactions = await WalletTransaction.find({ user: req.userId })
      .sort({ createdAt: -1 })
      .limit(100);
    res.json(transactions);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- STEP 1: WALLET RECHARGE ORDER BANAO (Razorpay) ----------
app.post("/api/wallet/create-recharge-order", protect, async (req, res) => {
  try {
    const blockMsg = await gatewayBlocked("razorpay");
if (blockMsg) return res.status(423).json({ message: blockMsg, gatewayLocked: true });
    const { amount } = req.body;
    const amt = Number(amount);

    if (!amt || amt < 10) {
      return res.status(400).json({ message: "Minimum ₹10 recharge karna hoga." });
    }

    const razorpayOrder = await razorpay.orders.create({
      amount: Math.round(amt * 100),
      currency: "INR",
      receipt: `w_${Date.now()}`,
      notes: { type: "wallet_recharge", userId: String(req.userId) },
    });

    res.json({
      razorpayOrderId: razorpayOrder.id,
      amount: razorpayOrder.amount,
      currency: "INR",
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (err) {
    res.status(500).json({ message: "Recharge order banane me error", error: err.message });
  }
});

// ---------- STEP 2: PAYMENT VERIFY + BALANCE ADD ----------
app.post("/api/wallet/verify-recharge", protect, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, amount } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !amount) {
      return res.status(400).json({ message: "Payment details incomplete hain." });
    }

    // Signature verify
    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expectedSignature !== razorpay_signature) {
            securityAlert("FAKE_WALLET_RECHARGE_signature", req, req.userId, `order: ${razorpay_order_id}, payment: ${razorpay_payment_id}`, { key: String(req.userId) });
      return res.status(400).json({ message: "Signature match nahi hui." });
    }
        // Check karo ki ye order isi user ke wallet recharge ka hai
    const rzOrder = await razorpay.orders.fetch(razorpay_order_id);
    if (
      rzOrder.notes?.type !== "wallet_recharge" ||
      rzOrder.notes?.userId !== String(req.userId)
    ) {
      securityAlert("FAKE_WALLET_RECHARGE_wrong_order", req, req.userId, `order: ${razorpay_order_id}`);
      return res.status(400).json({ message: "Ye wallet recharge ka order nahi hai." });
    }

    // Isi payment ID se pehle koi transaction already ban chuka to duplicate credit rok do
    const alreadyDone = await WalletTransaction.findOne({ razorpayPaymentId: razorpay_payment_id });
    if (alreadyDone) {
      return res.status(400).json({ message: "Ye payment already process ho chuka hai." });
    }

    // Razorpay se direct confirm karo — amount aur status
    let paymentDetails;
    try {
      paymentDetails = await razorpay.payments.fetch(razorpay_payment_id);
    } catch (e) {
      return res.status(400).json({ message: "Payment Razorpay se verify nahi ho paya." });
    }

    if (paymentDetails.status !== "captured") {
      return res.status(400).json({ message: `Payment abhi captured nahi hua (status: ${paymentDetails.status}).` });
    }
    if (paymentDetails.order_id !== razorpay_order_id) {
      return res.status(400).json({ message: "Payment kisi aur order ka hai." });
    }

    const expectedPaise = Math.round(Number(amount) * 100);
    if (paymentDetails.amount !== expectedPaise) {
            securityAlert("FAKE_WALLET_RECHARGE_amount", req, req.userId, `Claim: ₹${amount}, asli paise: ${paymentDetails.amount}`, { key: String(req.userId) });
      return res.status(400).json({ message: "Amount match nahi hua." });
    }

    // Pehle transaction record banao — unique index isko atomically duplicate hone se rokega.
    // Agar ye create fail ho gaya (kyunki dusri request already same payment id use kar chuki hai),
    // to balance ko haath mat lagao — isse double-credit fraud nahi ho sakta.
    let transactionRecord;
    try {
      transactionRecord = await WalletTransaction.create({
        user: req.userId,
        type: "credit",
        amount: Number(amount),
        description: "Wallet Recharge",
        razorpayOrderId: razorpay_order_id,
        razorpayPaymentId: razorpay_payment_id,
        status: "completed",
      });
    } catch (dupErr) {
      if (dupErr.code === 11000) {
        return res.status(400).json({ message: "Ye payment already process ho chuka hai." });
      }
      throw dupErr;
    }

        // Transaction record safal bana, ab hi balance add karo
    const wallet = await Wallet.findOneAndUpdate(
      { user: req.userId },
      { $inc: { balance: Number(amount) } },
      { new: true, upsert: true }
    );

    // ---- Admin dashboard "Live Purchase Activity" me dikhane ke liye log karo ----
    logPurchaseActivity({
      user: req.userId,
      nameOrIp: "💰 Wallet Recharge",
      gateway: "razorpay",
      stage: "wallet-recharge",
      status: "success",
      message: "Wallet recharge confirm ✅",
      amount: Number(amount),
    });

    // ---- Telegram alert: admin ko turant wallet recharge notify karo ----
    try {
      const rechargedByUser = await User.findById(req.userId).select("name email");
      sendTelegramMessage(
        buildWalletRechargeAlertMessage({
          user: rechargedByUser,
          amount: Number(amount),
          newBalance: wallet.balance,
          paymentId: razorpay_payment_id,
        })
      );
    } catch (alertErr) {
      console.error("Wallet recharge Telegram alert error:", alertErr.message);
    }

    res.json({ message: "Wallet recharge ho gaya!", balance: wallet.balance });
  } catch (err) {
    res.status(500).json({ message: "Verify karte waqt error", error: err.message });
  }
});

// ==================== ADMIN ROUTES ====================


app.get("/api/admin/users", protect, isAdmin, async (req, res) => {
  try {
    const users = await User.find().select("-password").sort({ createdAt: -1 });
    res.json(users);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
app.get("/api/admin/user-activity", protect, isAdmin, async (req, res) => {
  try {
    const now = Date.now();
    const [online, newToday, onlineUsers, recentLogins, newUsers] = await Promise.all([
      User.countDocuments({ lastSeenAt: { $gte: new Date(now - 5 * 60 * 1000) } }),
      User.countDocuments({ createdAt: { $gte: new Date(now - 24 * 3600 * 1000) } }),
      User.find({ lastSeenAt: { $gte: new Date(now - 5 * 60 * 1000) } }).select("name lastSeenAt").sort({ lastSeenAt: -1 }).limit(30),
      User.find({ lastLoginAt: { $exists: true } }).select("name lastLoginAt").sort({ lastLoginAt: -1 }).limit(20),
      User.find({ createdAt: { $gte: new Date(now - 24 * 3600 * 1000) } }).select("name createdAt").sort({ createdAt: -1 }).limit(50),
    ]);
    res.json({ online, newToday, onlineUsers, recentLogins, newUsers });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: TOP BUYERS (sirf active, non-expired, non-trial) ----------
app.get("/api/admin/top-buyers", protect, isAdmin, async (req, res) => {
  try {
    // Trial plans ke vpsId nikalo, inko count nahi karna
    const trialIds = await VpsPlan.find({ isTrial: true }).distinct("vpsId");

    const rows = await Order.aggregate([
      {
        $match: {
          status: { $in: ["delivered", "active"] },
          expiresAt: { $gt: new Date() },        // expire wale nahi
          vpsId: { $nin: trialIds },             // trial wale nahi
          user: { $ne: null },
        },
      },
      {
        $group: {
          _id: "$user",
          vpsCount: { $sum: { $cond: [{ $eq: ["$category", "vps"] }, 1, 0] } },
          linuxCount: { $sum: { $cond: [{ $eq: ["$category", "linux"] }, 1, 0] } },
          total: { $sum: 1 },
        },
      },
      { $sort: { total: -1 } },
      { $limit: 50 },
      { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "u" } },
      { $unwind: "$u" },
      {
        $project: {
          _id: 0,
          userId: "$_id",
          name: "$u.name",
          email: "$u.email",
          phone: "$u.phone",
          vpsCount: 1,
          linuxCount: 1,
          total: 1,
        },
      },
    ]);

    res.json({ rows });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: USER KA ROLE CHANGE KARO (sirf user / seller — admin is route se KABHI nahi ban sakta) ----------
app.put("/api/admin/users/:id/role", protect, isAdmin, async (req, res) => {
  try {
    const { role } = req.body;
    if (!["user", "seller"].includes(role)) {
      return res.status(400).json({ message: "Is route se sirf 'user' ya 'seller' role set kar sakte ho." });
    }
    const targetUser = await User.findById(req.params.id);
    if (!targetUser) {
      return res.status(404).json({ message: "User nahi mila." });
    }
    // Kisi existing admin ka role bhi is route se change nahi hone dena
    if (targetUser.role === "admin") {
      return res.status(403).json({ message: "Admin ka role is route se change nahi ho sakta." });
    }
    targetUser.role = role;
    await targetUser.save();
    const user = await User.findById(targetUser._id).select("-password");
    res.json({ message: "Role update ho gaya.", user });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.get("/api/admin/orders", protect, isAdmin, async (req, res) => {
  try {
    const orders = await Order.find()
  .select("-panelPasswordEnc -shareTokenHash -pwSetValueEnc")
  .populate("user", "name email phone")
  .sort({ createdAt: -1 });
    res.json(orders);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: DATE-WISE REVENUE REPORT ----------
app.get("/api/admin/reports/revenue", protect, isAdmin, async (req, res) => {
  try {
    const { from, to, category } = req.query;

    const match = { paymentStatus: "paid" };
    if (category === "vps" || category === "linux") match.category = category;
    if (from || to) {
      match.createdAt = {};
      if (from) match.createdAt.$gte = new Date(`${from}T00:00:00.000Z`);
      if (to) match.createdAt.$lte = new Date(`${to}T23:59:59.999Z`);
    }

    const rows = await Order.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
          totalOrders: { $sum: 1 },
          totalOriginal: { $sum: "$price" },
          totalDiscount: { $sum: { $ifNull: ["$discountAmount", 0] } },
          totalCollected: { $sum: { $ifNull: ["$finalAmount", "$price"] } },
          couponOrders: { $sum: { $cond: [{ $ifNull: ["$couponCode", false] }, 1, 0] } },
        },
      },
      { $sort: { _id: -1 } },
    ]);

    const summary = rows.reduce(
      (acc, r) => {
        acc.totalOrders += r.totalOrders;
        acc.totalCollected += r.totalCollected;
        acc.totalDiscount += r.totalDiscount;
        return acc;
      },
      { totalOrders: 0, totalCollected: 0, totalDiscount: 0 }
    );

    res.json({ rows, summary });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: EK DIN KA FULL ORDER DETAIL (date pe click karne par) ----------
app.get("/api/admin/reports/revenue/day", protect, isAdmin, async (req, res) => {
  try {
    const { date, category } = req.query; // date = "2026-08-22"
    if (!date) {
      return res.status(400).json({ message: "Date zaroori hai." });
    }

    const start = new Date(`${date}T00:00:00.000Z`);
    const end = new Date(`${date}T23:59:59.999Z`);

    const filter = {
      paymentStatus: "paid",
      createdAt: { $gte: start, $lte: end },
    };
    if (category === "vps" || category === "linux") filter.category = category;

    const orders = await Order.find(filter)
  .select("-panelPasswordEnc -shareTokenHash -pwSetValueEnc")
  .populate("user", "name email phone")
  .sort({ createdAt: -1 });

    res.json({ orders });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.put("/api/admin/orders/:id", protect, isAdmin, async (req, res) => {
  try {
    const { status, deliveryIp, deliveryPort, deliveryUsername, deliveryPassword, deliveryOS, validityDays } = req.body;

    const existingOrder = await Order.findById(req.params.id);
    if (!existingOrder) {
      return res.status(404).json({ message: "Order nahi mila." });
    }

    const updateFields = {};
    if (req.body.vmId !== undefined) updateFields.vmId = Number(req.body.vmId) || null;
    if (req.body.pvVmId !== undefined) updateFields.pvVmId = Number(req.body.pvVmId) || null;
    if (req.body.vzVmId !== undefined) updateFields.vzVmId = Number(req.body.vzVmId) || null;
    if (req.body.mxVmId !== undefined) updateFields.mxVmId = String(req.body.mxVmId || "").trim() || null;
    if (req.body.panelProvider !== undefined) {
  Object.assign(updateFields, buildPanelFields(req.body, true));
}
    if (status !== undefined) updateFields.status = status;
    if (deliveryIp !== undefined) updateFields.deliveryIp = deliveryIp;
        if (deliveryPort !== undefined) updateFields.deliveryPort = deliveryPort;
    if (deliveryUsername !== undefined) updateFields.deliveryUsername = deliveryUsername;
    if (deliveryPassword !== undefined) updateFields.deliveryPassword = deliveryPassword;
    if (deliveryOS !== undefined) updateFields.deliveryOS = deliveryOS;
    if (req.body.puttyInfo !== undefined) updateFields.puttyInfo = cleanText(req.body.puttyInfo, 300);

    if (status === "delivered") {
      // Order pehle se delivered/active tha aur expiry set thi?
      const wasAlreadyDelivered =
        ["delivered", "active"].includes(existingOrder.status) && !!existingOrder.expiresAt;

      const requestedDays = Number(validityDays);
      const hasValidDays = requestedDays > 0;

      if (!wasAlreadyDelivered) {
        // Pehli baar deliver ho raha hai (pending/cancelled se) -> pehle jaisa hi
        const days = hasValidDays ? requestedDays : (Number(existingOrder.validityDays) || 30);
        const deliveredAt = existingOrder.deliveredAt || new Date();
        updateFields.deliveredAt = deliveredAt;
        updateFields.validityDays = days;
        updateFields.expiresAt = new Date(deliveredAt.getTime() + days * 24 * 60 * 60 * 1000);
      } else if (hasValidDays && requestedDays !== Number(existingOrder.validityDays)) {
        // Admin ne jaanbujh kar validity badli -> CURRENT expiry me se difference adjust karo
        const diffDays = requestedDays - (Number(existingOrder.validityDays) || 30);
        updateFields.validityDays = requestedDays;
        updateFields.expiresAt = new Date(
          new Date(existingOrder.expiresAt).getTime() + diffDays * 24 * 60 * 60 * 1000
        );
      }
      // Warna (sirf IP/password/OS edit) -> expiresAt ko haath nahi lagana
    }

    const order = await Order.findByIdAndUpdate(
      req.params.id,
      updateFields,
      { new: true }
    );

    res.json({ message: "Order update ho gaya.", order });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- ORDER DELETE KARO (ADMIN ONLY) ----------
app.delete("/api/admin/orders/:id", protect, isAdmin, async (req, res) => {
  try {
    const order = await Order.findByIdAndDelete(req.params.id);
    if (!order) {
      return res.status(404).json({ message: "Order nahi mila." });
    }
    res.json({ message: "Order delete ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: SAARE PENDING FORMAT REQUESTS DEKHO ----------
app.get("/api/admin/format-requests", protect, isAdmin, async (req, res) => {
  try {
    const requests = await Order.find({ formatStatus: "pending" })
  .select("-panelPasswordEnc -shareTokenHash -pwSetValueEnc")
  .populate("user", "name email phone")
  .sort({ formatRequestedAt: -1 });
    res.json(requests);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- ADMIN: FORMAT REQUEST APPROVE KARO ----------
app.put("/api/admin/format-requests/:id/approve", protect, isAdmin, async (req, res) => {
  try {
    const { solution, deliveryIp, deliveryPort, deliveryUsername, deliveryPassword, deliveryOS } = req.body;
    if (!solution || !solution.trim()) {
      return res.status(400).json({ message: "Solution likhna zaroori hai." });
    }

    const updateFields = {
      formatStatus: "none",
      lastFormattedAt: new Date(),
      formatSolution: solution.trim(),
      formatSeenByUser: false,
    };
    if (deliveryIp !== undefined && deliveryIp.trim()) updateFields.deliveryIp = deliveryIp.trim();
        if (deliveryPort !== undefined && deliveryPort.trim()) updateFields.deliveryPort = deliveryPort.trim();
    if (deliveryUsername !== undefined && deliveryUsername.trim()) updateFields.deliveryUsername = deliveryUsername.trim();
    if (deliveryPassword !== undefined && deliveryPassword.trim()) updateFields.deliveryPassword = deliveryPassword.trim();
    if (deliveryOS !== undefined && deliveryOS.trim()) updateFields.deliveryOS = deliveryOS.trim();

    const order = await Order.findByIdAndUpdate(
      req.params.id,
      updateFields,
      { new: true }
    );
    if (!order) {
      return res.status(404).json({ message: "Order nahi mila." });
    }
    res.json({ message: "Format request approve ho gayi!", order });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
app.put("/api/vps/orders/:id/ack-format", protect, async (req, res) => {
  try {
    const order = await Order.findOne({ _id: req.params.id, user: req.userId });
    if (!order) {
      return res.status(404).json({ message: "Order nahi mila." });
    }
    order.formatSeenByUser = true;
    await order.save();
    res.json({ message: "ok" });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// Optional ?category=vps|linux — agar diya hai to sirf usi category ke plans aayenge,
// warna (jaise purane admin panel calls) sab plans aa jayenge.
app.get("/api/admin/vps-plans", protect, isAdmin, async (req, res) => {
  try {
    const filter = {};
    if (req.query.category === "vps" || req.query.category === "linux") {
      filter.category = req.query.category;
    }
    const plans = await VpsPlan.find(filter).sort({ sortOrder: 1, createdAt: -1 });
    res.json(plans);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/admin/vps-plans", protect, isAdmin, async (req, res) => {
  try {
    const { vpsId, nameOrIp, label, company, ramOptions, bestSeller, category, isTrial } = req.body;

    if (!vpsId || !nameOrIp || !ramOptions || ramOptions.length === 0) {
      return res.status(400).json({ message: "VPS ID, Name/IP aur kam se kam ek RAM option zaroori hai." });
    }

    const existing = await VpsPlan.findOne({ vpsId });
    if (existing) {
      return res.status(400).json({ message: "Ye VPS ID pehle se add hai." });
    }

    const plan = await VpsPlan.create({
      vpsId,
      nameOrIp,
      label,
      company,
      ramOptions,
      bestSeller: !!bestSeller,
      category: category === "linux" ? "linux" : "vps",
      isTrial: !!isTrial,
    });
    res.status(201).json({ message: "Plan add ho gaya!", plan });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.put("/api/admin/vps-plans/reorder", protect, isAdmin, async (req, res) => {
  try {
    const { order } = req.body;
    if (!Array.isArray(order) || order.length === 0) {
      return res.status(400).json({ message: "Order list zaroori hai." });
    }
    const bulkOps = order.map((item) => ({
      updateOne: {
        filter: { _id: item.id },
        update: { $set: { sortOrder: Number(item.sortOrder) } },
      },
    }));
    await VpsPlan.bulkWrite(bulkOps);
    res.json({ message: "Order save ho gaya!" });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
})

app.put("/api/admin/vps-plans/:id", protect, isAdmin, async (req, res) => {
  try {
    const { nameOrIp, label, company, ramOptions, available, bestSeller, category, isTrial, pinnedPosition, stockQty } = req.body;

    const plan = await VpsPlan.findById(req.params.id);
    if (!plan) {
      return res.status(404).json({ message: "Plan nahi mila." });
    }

    if (nameOrIp !== undefined) plan.nameOrIp = nameOrIp;
    if (label !== undefined) plan.label = label;
    if (company !== undefined) plan.company = company;
    if (ramOptions !== undefined) plan.ramOptions = ramOptions;
    if (bestSeller !== undefined) plan.bestSeller = bestSeller;
    if (category !== undefined) plan.category = category === "linux" ? "linux" : "vps";
    if (isTrial !== undefined) plan.isTrial = !!isTrial;
    if (pinnedPosition !== undefined) plan.pinnedPosition = !!pinnedPosition;

    if (available !== undefined) {
      plan.available = available;

      if (available === true) {
        if (stockQty !== undefined && stockQty !== null) {
          const num = Number(stockQty);
          plan.stockQty = num > 0 ? num : null;
          // pool me jitne available server hain, unko total me se ghatao, bacha hua = manual stock
          const poolAvail = await StockItem.countDocuments({
            vpsId: plan.vpsId, category: plan.category, status: "available",
          });
          plan.manualStockQty = num > 0 ? Math.max(0, num - poolAvail) : 0;
        }
        plan.ramOptions.forEach((o) => { o.available = true; });
      } else {
        plan.stockQty = 0;
        plan.manualStockQty = 0;
        plan.ramOptions.forEach((o) => { o.available = false; });
      }
    }

    await plan.save();
        if (available === true) await syncPlanStockFromPool(plan.vpsId, plan.category);

    res.json({ message: "Plan update ho gaya.", plan });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.delete("/api/admin/vps-plans/:id", protect, isAdmin, async (req, res) => {
  try {
    const plan = await VpsPlan.findByIdAndDelete(req.params.id);
    if (!plan) {
      return res.status(404).json({ message: "Plan nahi mila." });
    }
    res.json({ message: "Plan delete ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});


// ---------- ADMIN: EK SPECIFIC RAM OPTION KA STOCK TOGGLE KARO ----------
app.put("/api/admin/vps-plans/:id/ram-stock", protect, isAdmin, async (req, res) => {
  try {
    const { ram, available } = req.body;
    if (!ram || typeof available !== "boolean") {
      return res.status(400).json({ message: "ram aur available (true/false) dono zaroori hai." });
    }

    const plan = await VpsPlan.findById(req.params.id);
    if (!plan) {
      return res.status(404).json({ message: "Plan nahi mila." });
    }

    const option = plan.ramOptions.find((o) => o.ram === ram);
    if (!option) {
      return res.status(404).json({ message: "Ye RAM option is plan me nahi hai." });
    }

    option.available = available;
    await plan.save();

    res.json({ message: "RAM stock update ho gaya.", plan });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- ADMIN COUPON ROUTES ----------
app.get("/api/admin/coupons", protect, isAdmin, async (req, res) => {
  try {
    const coupons = await Coupon.find().sort({ createdAt: -1 });
    res.json(coupons);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/admin/coupons", protect, isAdmin, async (req, res) => {
  try {
    const {
      code, discountType, discountValue, maxDiscountAmount,
      minOrderAmount, usageLimit, perUserLimit, expiresAt, active,
      category, assignedToEmail, allowedRole, assignedToVpsId, vpsDiscounts,
    } = req.body;

    const cleanedPlanWise = cleanVpsDiscounts(vpsDiscounts);

    if (!code || !discountType || (!discountValue && cleanedPlanWise.length === 0)) {
      return res.status(400).json({ message: "Code, discount type aur discount value zaroori hai." });
    }

    const existing = await Coupon.findOne({ code: code.trim().toUpperCase() });
    if (existing) {
      return res.status(400).json({ message: "Ye coupon code pehle se hai." });
    }

    const coupon = await Coupon.create({
      code: code.trim().toUpperCase(),
      discountType,
      discountValue: discountValue || cleanedPlanWise[0].discountValue,
      maxDiscountAmount,
      minOrderAmount,
      usageLimit,
      perUserLimit,
      expiresAt,
      active: active !== undefined ? !!active : true,
      category: (category === "vps" || category === "linux") ? category : "both",
      allowedRole: (allowedRole === "user" || allowedRole === "seller") ? allowedRole : "both",
      assignedToEmail: assignedToEmail ? assignedToEmail.trim().toLowerCase() : null,
      assignedToVpsId: assignedToVpsId || null,
      vpsDiscounts: cleanedPlanWise,
    });

    res.status(201).json({ message: "Coupon add ho gaya!", coupon });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.put("/api/admin/coupons/:id", protect, isAdmin, async (req, res) => {
  try {
    const {
      discountType, discountValue, maxDiscountAmount,
      minOrderAmount, usageLimit, perUserLimit, expiresAt, active,
      category, assignedToEmail, allowedRole, assignedToVpsId, vpsDiscounts,
    } = req.body;

    const updateFields = {};
    if (discountType !== undefined) updateFields.discountType = discountType;
    if (discountValue !== undefined) updateFields.discountValue = discountValue;
    if (maxDiscountAmount !== undefined) updateFields.maxDiscountAmount = maxDiscountAmount;
    if (minOrderAmount !== undefined) updateFields.minOrderAmount = minOrderAmount;
    if (usageLimit !== undefined) updateFields.usageLimit = usageLimit;
    if (perUserLimit !== undefined) updateFields.perUserLimit = perUserLimit;
    if (expiresAt !== undefined) updateFields.expiresAt = expiresAt;
    if (active !== undefined) updateFields.active = active;
    if (category !== undefined) updateFields.category = (category === "vps" || category === "linux") ? category : "both";
    if (allowedRole !== undefined) updateFields.allowedRole = (allowedRole === "user" || allowedRole === "seller") ? allowedRole : "both";
    if (assignedToEmail !== undefined) updateFields.assignedToEmail = assignedToEmail ? assignedToEmail.trim().toLowerCase() : null;
    if (assignedToVpsId !== undefined) updateFields.assignedToVpsId = assignedToVpsId || null;
    if (vpsDiscounts !== undefined) updateFields.vpsDiscounts = cleanVpsDiscounts(vpsDiscounts);

    const coupon = await Coupon.findByIdAndUpdate(req.params.id, updateFields, { new: true });
    if (!coupon) {
      return res.status(404).json({ message: "Coupon nahi mila." });
    }

    res.json({ message: "Coupon update ho gaya.", coupon });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.delete("/api/admin/coupons/:id", protect, isAdmin, async (req, res) => {
  try {
    const coupon = await Coupon.findByIdAndDelete(req.params.id);
    if (!coupon) {
      return res.status(404).json({ message: "Coupon nahi mila." });
    }
    res.json({ message: "Coupon delete ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== NOTICE ROUTES (PUBLIC) ====================
app.get("/api/notices", async (req, res) => {
  try {
    const { category } = req.query;
    const filter = { active: true };
    
    if (category === "vps" || category === "linux") {
      filter.$or = [
        { category: category },
        { category: "all" }
      ];
    }
    
    const notices = await Notice.find(filter)
      .sort({ createdAt: -1 })
      .limit(10).lean();
    
    res.json(notices);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ==================== NOTICE ROUTES (ADMIN) ====================
app.get("/api/admin/notices", protect, isAdmin, async (req, res) => {
  try {
    const notices = await Notice.find()
      .populate("createdBy", "name email")
      .sort({ createdAt: -1 });
    res.json(notices);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/admin/notices", protect, isAdmin, async (req, res) => {
  try {
    const { title, message, category } = req.body;
    
    if (!title || !message) {
      return res.status(400).json({ message: "Title aur message dono bharo." });
    }
    
    const notice = await Notice.create({
      title,
      message,
      category: category || "all",
      createdBy: req.userId,
    });
    
    res.status(201).json({ message: "Notice create ho gaya!", notice });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.delete("/api/admin/notices/:id", protect, isAdmin, async (req, res) => {
  try {
    const notice = await Notice.findByIdAndDelete(req.params.id);
    if (!notice) {
      return res.status(404).json({ message: "Notice nahi mila." });
    }
    res.json({ message: "Notice delete ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.put("/api/admin/notices/:id", protect, isAdmin, async (req, res) => {
  try {
    const { active } = req.body;
    const notice = await Notice.findByIdAndUpdate(
      req.params.id,
      { active },
      { new: true }
    );
    if (!notice) {
      return res.status(404).json({ message: "Notice nahi mila." });
    }
    res.json({ message: "Notice update ho gaya.", notice });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== DASHBOARD NOTICE ROUTES (USER — MY ORDERS PAGE) ====================
app.get("/api/dashboard-notices", protect, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select("email");
    if (!user) return res.status(404).json({ message: "User nahi mila." });

    const notices = await DashboardNotice.find({
      active: true,
      $or: [{ targetEmail: null }, { targetEmail: user.email.toLowerCase() }],
    })
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();

    res.json(notices);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ==================== DASHBOARD NOTICE ROUTES (ADMIN) ====================
app.get("/api/admin/dashboard-notices", protect, isAdmin, async (req, res) => {
  try {
    const notices = await DashboardNotice.find()
      .populate("createdBy", "name email")
      .sort({ createdAt: -1 });
    res.json(notices);
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/admin/dashboard-notices", protect, isAdmin, async (req, res) => {
  try {
    const { title, message, targetEmail, showOnVpsPage } = req.body;
    if (!title || !message) {
      return res.status(400).json({ message: "Title aur message dono bharo." });
    }
    const notice = await DashboardNotice.create({
      title,
      message,
      targetEmail: targetEmail ? targetEmail.trim().toLowerCase() : null,
      showOnVpsPage: !!showOnVpsPage,
      createdBy: req.userId,
    });
    res.status(201).json({ message: "Announcement bhej diya gaya!", notice });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.put("/api/admin/dashboard-notices/:id", protect, isAdmin, async (req, res) => {
  try {
    const { active } = req.body;
    const notice = await DashboardNotice.findByIdAndUpdate(req.params.id, { active }, { new: true });
    if (!notice) return res.status(404).json({ message: "Notice nahi mila." });
    res.json({ message: "Notice update ho gaya.", notice });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.delete("/api/admin/dashboard-notices/:id", protect, isAdmin, async (req, res) => {
  try {
    const notice = await DashboardNotice.findByIdAndDelete(req.params.id);
    if (!notice) return res.status(404).json({ message: "Notice nahi mila." });
    res.json({ message: "Notice delete ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ==================== RAZORPAY WEBHOOK (SERVER-TO-SERVER CONFIRMATION) ====================
app.post("/api/webhooks/razorpay", async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers["x-razorpay-signature"];

    if (!webhookSecret || !signature || !req.rawBody) {
      return res.status(400).json({ message: "Webhook signature missing." });
    }

    const expectedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(req.rawBody)
      .digest("hex");

    if (expectedSignature !== signature) {
      console.error("Razorpay webhook: signature mismatch, ignore kar rahe hain.");
            securityAlert("FAKE_WEBHOOK_razorpay_invalid_signature", req, null, "Webhook signature galat", { cooldownMs: 60000 });
      return res.status(400).json({ message: "Invalid signature." });
    }

    const event = req.body.event;
    if (event !== "payment.captured") {
      return res.status(200).json({ message: "Event ignored." });
    }

    const paymentEntity = req.body.payload?.payment?.entity;
    if (!paymentEntity) {
      return res.status(200).json({ message: "No payment entity." });
    }

    const razorpay_order_id = paymentEntity.order_id;
    const razorpay_payment_id = paymentEntity.id;

    const alreadyExists = await Order.findOne({ razorpayPaymentId: razorpay_payment_id });
    if (alreadyExists) {
      return res.status(200).json({ message: "Order already exists." });
    }
        if (await Renewal.findOne({ razorpayPaymentId: razorpay_payment_id })) {
      return res.status(200).json({ message: "Renewal already exists." });
    }

    const pending = await PendingPayment.findOneAndDelete({ razorpayOrderId: razorpay_order_id });
    if (!pending) {
      console.warn(`Webhook: pending record nahi mila order ${razorpay_order_id} ke liye. Manual check karo.`);
      return res.status(200).json({ message: "Pending record not found." });
    }

        const expectedAmountInPaise = Math.round((pending.finalAmount - (pending.walletUsed || 0)) * 100);
    if (paymentEntity.amount !== expectedAmountInPaise) {
      console.error(`Webhook: amount mismatch order ${razorpay_order_id} ke liye.`);
      return res.status(200).json({ message: "Amount mismatch." });
    }
        if (pending.type === "renewal") {
      await finalizeRenewal(pending, { gateway: "razorpay", razorpayPaymentId: razorpay_payment_id });
      return res.status(200).json({ message: "Renewal created via webhook." });
    }
        if (!(await chargeWalletPortion(pending))) {
      return res.status(200).json({ message: "Wallet insufficient, refunded." });
    }

    const order = await Order.create({
      user: pending.user,
      planName: pending.planName,
      category: pending.category,
      vpsId: pending.vpsId,
      nameOrIp: pending.nameOrIp,
      ram: pending.ram,
      price: pending.price,
      couponCode: pending.couponCode,
      discountAmount: pending.discountAmount,
      finalAmount: pending.finalAmount,
            walletUsed: pending.walletUsed || 0,
      status: "pending",
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      paymentStatus: "paid",
    });

    await decrementRamStock(order.vpsId, order.category, order.ram);
        await recordWalletPortion(order);

    if (pending.couponCode) {
      await Coupon.updateOne({ code: pending.couponCode }, { $inc: { usedCount: 1 } });
    }

    logPurchaseActivity({
      user: pending.user, category: pending.category, vpsId: pending.vpsId,
      nameOrIp: pending.nameOrIp, ram: pending.ram, gateway: "razorpay",
      stage: "verify-payment", status: "success",
      message: "Payment confirm ✅ (webhook se)", amount: pending.finalAmount,
    });

    await deliverAndAlert(order);
    res.status(200).json({ message: "Order created via webhook." });
  } catch (err) {
    console.error("Razorpay webhook error:", err.message);
    res.status(500).json({ message: "Webhook processing error." });
  }
});
// ==================== CASHFREE WEBHOOK (SERVER-TO-SERVER CONFIRMATION) ====================
app.post("/api/webhooks/cashfree", async (req, res) => {
  try {
    const signature = req.headers["x-webhook-signature"];
    const timestamp = req.headers["x-webhook-timestamp"];

    if (!signature || !timestamp || !req.rawBody) {
      return res.status(400).json({ message: "Webhook signature missing." });
    }

    try {
      cashfreeClient.PGVerifyWebhookSignature(signature, req.rawBody.toString(), timestamp);
    } catch (sigErr) {
      console.error("Cashfree webhook: signature mismatch, ignore kar rahe hain.", sigErr.message);
            securityAlert("FAKE_WEBHOOK_cashfree_invalid_signature", req, null, "Webhook signature galat", { cooldownMs: 60000 });
      return res.status(400).json({ message: "Invalid signature." });
    }

    if (req.body.type !== "PAYMENT_SUCCESS_WEBHOOK") {
      return res.status(200).json({ message: "Event ignored." });
    }

    const orderData = req.body.data?.order;
    const paymentData = req.body.data?.payment;
    if (!orderData || !paymentData) {
      return res.status(200).json({ message: "No order/payment data." });
    }

    const cfOrderId = orderData.order_id;
    const cfPaymentId = paymentData.cf_payment_id;

    const alreadyExists = await Order.findOne({ cfOrderId });
    if (alreadyExists) {
      return res.status(200).json({ message: "Order already exists." });
    }
        if (await Renewal.findOne({ cfOrderId })) {
      return res.status(200).json({ message: "Renewal already exists." });
    }

    const pending = await PendingPayment.findOneAndDelete({ cfOrderId });
    if (!pending) {
      console.warn(`Cashfree webhook: pending record nahi mila order ${cfOrderId} ke liye. Manual check karo.`);
      return res.status(200).json({ message: "Pending record not found." });
    }

    if (Number(orderData.order_amount) !== Number(pending.finalAmount - (pending.walletUsed || 0))) {
      console.error(`Cashfree webhook: amount mismatch order ${cfOrderId} ke liye.`);
      return res.status(200).json({ message: "Amount mismatch." });
    }
        if (pending.type === "renewal") {
      await finalizeRenewal(pending, { gateway: "cashfree", cfPaymentId });
      return res.status(200).json({ message: "Renewal created via webhook." });
    }
        if (!(await chargeWalletPortion(pending))) {
      return res.status(200).json({ message: "Wallet insufficient, refunded." });
    }

    const order = await Order.create({
      user: pending.user,
      planName: pending.planName,
      category: pending.category,
      vpsId: pending.vpsId,
      nameOrIp: pending.nameOrIp,
      ram: pending.ram,
      price: pending.price,
      couponCode: pending.couponCode,
      discountAmount: pending.discountAmount,
      finalAmount: pending.finalAmount,
            walletUsed: pending.walletUsed || 0,
      status: "pending",
      cfOrderId,
      cfPaymentId,
      paymentGateway: "cashfree",
      paymentStatus: "paid",
    });

    await decrementRamStock(order.vpsId, order.category, order.ram);
        await recordWalletPortion(order);

    if (pending.couponCode) {
      await Coupon.updateOne({ code: pending.couponCode }, { $inc: { usedCount: 1 } });
    }

    logPurchaseActivity({
      user: pending.user, category: pending.category, vpsId: pending.vpsId,
      nameOrIp: pending.nameOrIp, ram: pending.ram, gateway: "cashfree",
      stage: "verify-payment", status: "success",
      message: "Payment confirm ✅ (webhook se)", amount: pending.finalAmount,
    });

    await deliverAndAlert(order);
    res.status(200).json({ message: "Order created via webhook." });
  } catch (err) {
    console.error("Cashfree webhook error:", err.message);
    res.status(500).json({ message: "Webhook processing error." });
  }
});
// ==================== AUTO-DELIVERY STOCK (READY SERVERS POOL) ====================
const stockItemSchema = new mongoose.Schema(
  {
    vpsId: { type: String, required: true, index: true },
    category: { type: String, enum: ["vps", "linux"], default: "vps" },
    ram: { type: String, required: true },
    ip: { type: String, required: true, trim: true },
    port: { type: String, default: "" },
    username: { type: String, default: "root" },
    passwordEnc: { type: String, required: true },
    os: { type: String, default: "" },
    vmId: { type: Number, default: null },
    pvVmId: { type: Number, default: null },
    mxVmId: { type: String, default: null },
    status: { type: String, enum: ["available", "sold"], default: "available" },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order" },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    soldAt: { type: Date },
  },
  { timestamps: true }
);
stockItemSchema.index({ orderId: 1 }, { unique: true, sparse: true });
stockItemSchema.index({ vpsId: 1, category: 1, ram: 1, status: 1, createdAt: 1 });
const StockItem = mongoose.model("StockItem", stockItemSchema);
async function syncPlanStockFromPool(vpsId, category) {
  if (!vpsId || String(vpsId).startsWith("manual_")) return;
  return withPlanLock(`${category}:${vpsId}`, async () => {
    try {
      const hasPool = await StockItem.exists({ vpsId, category });
      if (!hasPool) return;

      const rows = await StockItem.aggregate([
        { $match: { vpsId, category, status: "available" } },
        { $group: { _id: "$ram", n: { $sum: 1 } } },
      ]);
      const byRam = {};
      let poolTotal = 0;
      rows.forEach((r) => { byRam[r._id] = r.n; poolTotal += r.n; });

      const plan = await VpsPlan.findOne({ vpsId, category });
      if (!plan) return;

      // Plan out of stock hai to ready stock add hone par bhi khud in-stock mat karo.
      // Admin "Mark In Stock" dabayega tabhi chalu hoga.
      if (plan.available === false) return;

      const manual = Math.max(0, Number(plan.manualStockQty) || 0);
      const total = poolTotal + manual;

      plan.stockQty = total;
      plan.available = total > 0;
      // manual stock bacha hai to saare RAM chalu, warna sirf wahi RAM jiska pool me server hai
      plan.ramOptions.forEach((o) => {
        o.available = manual > 0 ? true : (byRam[o.ram] || 0) > 0;
      });
      await plan.save();
    } catch (err) {
      console.error("syncPlanStockFromPool error:", err.message);
    }
  });
}
// ==================== OVERSELL GUARD (NAYA) ====================
// Order ke liye sach me koi server/stock bacha tha ya nahi
async function isOversold(order) {
  const { vpsId, category, ram } = order;
  if (!vpsId || String(vpsId).startsWith("manual_")) return false;

  // Is order ko already koi server mil chuka hai to oversold nahi
  if (await StockItem.exists({ orderId: order._id })) return false;

  // Sirf ready-stock (pool) wale plans me check hoga
  const hasPool = await StockItem.exists({ vpsId, category });
  if (!hasPool) return false;

  const avail = await StockItem.countDocuments({ vpsId, category, ram, status: "available" });
  return avail === 0;
}

// Oversold order ko cancel karke pura paisa wallet me wapas
async function refundOversoldOrder(order) {
  // atomic: ek hi baar refund hoga, double refund nahi
  const upd = await Order.findOneAndUpdate(
    { _id: order._id, status: "pending", deliveryIp: { $in: [null, ""] } },
    { $set: { status: "cancelled", paymentStatus: "refunded" } },
    { new: true }
  );
  if (!upd) return null;

  const amt = Number(upd.finalAmount != null ? upd.finalAmount : upd.price) || 0;
  if (amt > 0) {
    await Wallet.findOneAndUpdate(
      { user: upd.user },
      { $inc: { balance: amt } },
      { upsert: true }
    );
    await WalletTransaction.create({
      user: upd.user,
      type: "refund",
      amount: amt,
      description: `Auto refund: stock khatam ho gaya (${upd.nameOrIp || upd.planName})`,
      orderId: upd._id,
      status: "completed",
    });
  }

  // coupon use wapas
  if (upd.couponCode) {
    await Coupon.updateOne({ code: upd.couponCode }, { $inc: { usedCount: -1 } }).catch(() => {});
  }

  try {
    const u = await User.findById(upd.user).select("name email");
    sendTelegramMessage(
      `⚠️ <b>Oversell Roka Gaya</b>\n\n👤 ${escapeHtml(u?.name)} (${escapeHtml(u?.email)})\n📦 ${escapeHtml(upd.nameOrIp)} · ${escapeHtml(upd.ram || "-")}\n💰 ₹${amt} wallet me refund kar diya\n🆔 <code>${escapeHtml(upd._id)}</code>`
    );
  } catch (e) {}

  return upd;
}
// ==================== END OVERSELL GUARD ====================
// Order ke baad sirf ek alert bhejta hai:
// deliver ho gaya to "Auto Delivered Order" (autoDeliverOrder khud bhejta hai),
// nahi hua (stock nahi mila) to "Naya Order Mila"
async function deliverAndAlert(order) {
  const finalOrder = await autoDeliverOrder(order);
  try {
    if (!(finalOrder && finalOrder.status === "delivered")) {
      // pool me server nahi mila: pehle manual stock se ghatane ki koshish
      const manualDec = await VpsPlan.updateOne(
        { vpsId: order.vpsId, category: order.category, manualStockQty: { $gt: 0 } },
        { $inc: { manualStockQty: -1 } }
      );
      const usedManual = (manualDec.modifiedCount ?? manualDec.nModified ?? 0) > 0;

      // NAYA: manual stock bhi nahi tha aur pool bhi khaali = oversell, refund karo
      if (!usedManual && (await isOversold(order))) {
        const cancelled = await refundOversoldOrder(order);
        if (cancelled) {
          await syncPlanStockFromPool(order.vpsId, order.category);
          return cancelled;
        }
      }

      await syncPlanStockFromPool(order.vpsId, order.category);

      const u = await User.findById(order.user).select("name email");
      sendTelegramMessage(buildOrderAlertMessage({ user: u, order: finalOrder || order }));
    }
  } catch (e) {}
  return finalOrder;
}

async function autoDeliverOrder(order) {
  let claimedItem = null;
  try {
    if (!order || order.status !== "pending" || order.deliveryIp) return order;
    if (!order.vpsId || String(order.vpsId).startsWith("manual_")) return order;
    if (String(order.vpsId).startsWith("sb_")) return sb.deliver(order);

    let item = await StockItem.findOne({ orderId: order._id });
    if (!item) {
      item = await StockItem.findOneAndUpdate(
        { vpsId: order.vpsId, category: order.category, ram: order.ram, status: "available" },
        { $set: { status: "sold", orderId: order._id, user: order.user, soldAt: new Date() } },
        { sort: { createdAt: 1 }, new: true }
      );
      if (!item) {
  await syncPlanStockFromPool(order.vpsId, order.category);
  return order;
}
      claimedItem = item;
    }

    const plan = await VpsPlan.findOne({ vpsId: order.vpsId, category: order.category }).select("isTrial");
    const days = plan?.isTrial ? 2 : 30;
    const now = new Date();

    const upd = {
      status: "delivered",
      deliveredAt: now,
      validityDays: days,
      expiresAt: new Date(now.getTime() + days * 24 * 60 * 60 * 1000),
      deliveryIp: item.ip,
      deliveryPort: item.port,
      deliveryUsername: item.username,
      deliveryPassword: decryptSecret(item.passwordEnc),
      deliveryOS: item.os,
    };
    if (item.vmId) upd.vmId = item.vmId;
    if (item.pvVmId) upd.pvVmId = item.pvVmId;
    if (item.mxVmId) upd.mxVmId = item.mxVmId;

    const updated = await Order.findOneAndUpdate(
      { _id: order._id, status: "pending", deliveryIp: { $in: [null, ""] } },
      { $set: upd },
      { new: true }
    );

    if (!updated) {
      if (claimedItem) {
        await StockItem.updateOne(
          { _id: claimedItem._id, orderId: order._id },
          { $set: { status: "available" }, $unset: { orderId: 1, user: 1, soldAt: 1 } }
        );
      }
      await syncPlanStockFromPool(order.vpsId, order.category);
      return order;
    }
    await syncPlanStockFromPool(updated.vpsId, updated.category);

    try {
      const u = await User.findById(updated.user).select("name email");
      const msg =
        buildOrderAlertMessage({ user: u, order: updated }).replace(
          "🛒 <b>Naya Order Mila!</b>",
          "⚡ <b>Auto Delivered Order</b>"
        ) +
        [
          ``,
          ``,
          `🌐 <b>Server IP:</b> <code>${escapeHtml(item.ip)}</code>`,
          `🔌 <b>Port:</b> <code>${escapeHtml(item.port || "-")}</code>`,
          `👤 <b>Username:</b> <code>${escapeHtml(item.username || "root")}</code>`,
          `💿 <b>OS:</b> ${escapeHtml(item.os || "-")}`,
          `⏳ <b>Validity:</b> ${days} din`,
        ].join("\n");
      sendTelegramMessage(msg);
    } catch (e) {}

    return updated;
  } catch (err) {
    console.error("autoDeliverOrder error:", err.message);
    if (claimedItem) {
      await StockItem.updateOne(
        { _id: claimedItem._id, orderId: order._id },
        { $set: { status: "available" }, $unset: { orderId: 1, user: 1, soldAt: 1 } }
      ).catch(() => {});
    }
    return order;
  }
}

// ---------- ADMIN: READY STOCK ADD (bulk) ----------
// Line format: ip|port|username|password|os   (VM provider chuna ho to: ip|port|username|password|os|vmId)
app.post("/api/admin/stock-items/bulk", protect, isAdmin, async (req, res) => {
  try {
    const { vpsId, ram, text, fillPending } = req.body;
    const cat = req.body.category === "linux" ? "linux" : "vps";
    const vmProvider = ["hh", "pv", "mx"].includes(req.body.vmProvider) ? req.body.vmProvider : "none";

    if (!vpsId || !ram || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ message: "vpsId, ram aur text (servers ki list) zaroori hai." });
    }

    const plan = await VpsPlan.findOne({ vpsId, category: cat });
    if (!plan) return res.status(404).json({ message: "Plan nahi mila." });
    if (!plan.ramOptions.some((o) => o.ram === ram)) {
      return res.status(400).json({ message: "Ye RAM option is plan me nahi hai." });
    }

    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length > 200) return res.status(400).json({ message: "Ek baar me max 200 servers." });

    const added = [];
    const skipped = [];

    for (const line of lines) {
      const [ip, port, username, password, os, vmRef] = line.split("|").map((s) => (s || "").trim());
      if (!ip || !password) { skipped.push({ line: ip || line, reason: "ip ya password missing" }); continue; }

      // ---- VM ID (agar provider chuna hai) ----
      const vmFields = {};
      if (vmProvider !== "none") {
        if (!vmRef) { skipped.push({ line: ip, reason: "vmId missing (6th column)" }); continue; }
        if (vmProvider === "mx") {
          if (!mxValidId(vmRef)) { skipped.push({ line: ip, reason: "MetricsX vmId valid UUID nahi hai" }); continue; }
          vmFields.mxVmId = vmRef;
        } else {
          const n = Number(vmRef);
          if (!n) { skipped.push({ line: ip, reason: "vmId number hona chahiye" }); continue; }
          vmFields[vmProvider === "hh" ? "vmId" : "pvVmId"] = n;
        }
        const vmInPool = await StockItem.exists({ ...vmFields, status: "available" });
        const vmOrderDoc = await Order.findOne({
          ...vmFields,
          status: { $in: ["delivered", "active"] },
          expiresAt: { $gt: new Date() },
        }).select("_id nameOrIp deliveryIp user").populate("user", "name email");
        if (vmInPool || vmOrderDoc) {
          skipped.push({
            line: ip,
            reason: "ye VM ID pehle se pool/active order me hai",
            conflictOrder: vmOrderDoc ? {
              id: String(vmOrderDoc._id),
              plan: vmOrderDoc.nameOrIp || "",
              ip: vmOrderDoc.deliveryIp || "",
              user: vmOrderDoc.user ? `${vmOrderDoc.user.name} (${vmOrderDoc.user.email})` : "Deleted user",
            } : null,
          });
          continue;
        }
      }

      // ---- duplicate IP check ----
      const inPool = await StockItem.exists({ ip, status: "available" });
      const ipOrderDoc = await Order.findOne({
        deliveryIp: ip,
        status: { $in: ["delivered", "active"] },
        expiresAt: { $gt: new Date() },
      }).select("_id nameOrIp deliveryIp user").populate("user", "name email");
      if (inPool || ipOrderDoc) {
        skipped.push({
          line: ip,
          reason: "ye IP pehle se pool/active order me hai",
          conflictOrder: ipOrderDoc ? {
            id: String(ipOrderDoc._id),
            plan: ipOrderDoc.nameOrIp || "",
            ip: ipOrderDoc.deliveryIp || "",
            user: ipOrderDoc.user ? `${ipOrderDoc.user.name} (${ipOrderDoc.user.email})` : "Deleted user",
          } : null,
        });
        continue;
      }

      await StockItem.create({
        vpsId, category: cat, ram, ip,
        port: port || "",
        username: username || "root",
        passwordEnc: encryptSecret(password),
        os: os || "",
        ...vmFields,
      });
      added.push(ip);
    }

    let filled = 0;
    if (fillPending && added.length) {
      const pendingOrders = await Order.find({
        vpsId, category: cat, ram, status: "pending",
        deliveryIp: { $in: [null, ""] }, paymentStatus: "paid",
      }).sort({ createdAt: 1 }).limit(added.length);
      for (const po of pendingOrders) {
        const r = await autoDeliverOrder(po);
        if (r.status === "delivered") filled++;
      }
    }
    // Jo naye servers pool me gaye, wo total stock ka hi hissa hain,
// isliye manual count utna kam karo.
// (filled wale pending orders ka manual count pehle hi kat chuka hai)
const netNew = added.length - filled;
if (netNew > 0) {
  const p = await VpsPlan.findOne({ vpsId, category: cat });
  if (p && p.manualStockQty > 0) {
    p.manualStockQty = Math.max(0, p.manualStockQty - netNew);
    await p.save();
  }
}

if (added.length) await syncPlanStockFromPool(vpsId, cat);

    res.json({ message: `${added.length} server add hue, ${filled} pending order deliver hue.`, added, skipped, filled });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.get("/api/admin/stock-items", protect, isAdmin, async (req, res) => {
  try {
    const filter = {};
    if (req.query.vpsId) filter.vpsId = String(req.query.vpsId);
    if (req.query.status === "available" || req.query.status === "sold") filter.status = req.query.status;
    const items = await StockItem.find(filter)
      .select("-passwordEnc")
      .populate("user", "name email")
      .sort({ createdAt: -1 })
      .limit(500);
    const summary = await StockItem.aggregate([
      { $group: { _id: { vpsId: "$vpsId", ram: "$ram", status: "$status" }, count: { $sum: 1 } } },
    ]);
    res.json({ items, summary });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.delete("/api/admin/stock-items/:id", protect, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: "Invalid id." });
    // available ho ya sold, dono delete ho sakte hain
    const item = await StockItem.findOneAndDelete({ _id: req.params.id });
    if (!item) return res.status(404).json({ message: "Item nahi mila." });
    if (item.status === "available") {
      await syncPlanStockFromPool(item.vpsId, item.category);
    }
    res.json({ message: item.status === "sold" ? "Sold record hata diya." : "Item hata diya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: READY STOCK WALE PLAN KO EK CLICK ME IN STOCK KARO ----------
// Plan available=true hota hai, manual stock 0 hota hai, aur stockQty = pool ke "available" servers.
// RAM options me sirf wahi in-stock honge jinka pool me server hai.
app.put("/api/admin/stock-items/activate-plan", protect, isAdmin, async (req, res) => {
  try {
    const { vpsId } = req.body;
    const cat = req.body.category === "linux" ? "linux" : "vps";

    if (typeof vpsId !== "string" || !vpsId.trim() || vpsId.length > 100) {
      return res.status(400).json({ message: "Valid vpsId zaroori hai." });
    }

    const plan = await VpsPlan.findOne({ vpsId: vpsId.trim(), category: cat });
    if (!plan) return res.status(404).json({ message: "Plan nahi mila." });

    const poolCount = await StockItem.countDocuments({
      vpsId: plan.vpsId, category: cat, status: "available",
    });
    if (poolCount === 0) {
      return res.status(400).json({ message: "Is plan ka ready stock (available server) nahi hai. Pehle server add karo." });
    }

    // Pehle available=true karo (sync function out-of-stock plan ko skip karta hai),
    // manual stock 0 karo taaki sirf ready stock jitna hi stock bane
    await VpsPlan.updateOne(
      { _id: plan._id },
      { $set: { available: true, manualStockQty: 0 } }
    );
    await syncPlanStockFromPool(plan.vpsId, cat);

    const fresh = await VpsPlan.findById(plan._id).select("vpsId nameOrIp available stockQty ramOptions");

    try {
      sendTelegramMessage(
        `✅ <b>Plan In Stock (Ready Stock se)</b>\n\n📦 ${escapeHtml(fresh.nameOrIp)} (${escapeHtml(fresh.vpsId)})\n🔢 Stock: ${fresh.stockQty}`
      );
    } catch (e) {}

    res.json({
      message: `Plan in stock ho gaya. Stock: ${fresh.stockQty}`,
      stockQty: fresh.stockQty,
      available: fresh.available,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ---------- ADMIN: SAARE READY-STOCK WALE OUT-OF-STOCK PLANS EK CLICK ME IN STOCK ----------
app.put("/api/admin/stock-items/activate-all", protect, isAdmin, async (req, res) => {
  try {
    const rows = await StockItem.aggregate([
      { $match: { status: "available" } },
      { $group: { _id: { vpsId: "$vpsId", category: "$category" }, n: { $sum: 1 } } },
    ]);

    const activated = [];
    for (const r of rows) {
      const { vpsId, category } = r._id;
      const plan = await VpsPlan.findOne({ vpsId, category });
      if (!plan) continue;

      const isOut = plan.available === false || !(plan.stockQty > 0);
      if (!isOut) continue;

      await VpsPlan.updateOne(
        { _id: plan._id },
        { $set: { available: true, manualStockQty: 0 } }
      );
      await syncPlanStockFromPool(vpsId, category);

      const fresh = await VpsPlan.findById(plan._id).select("nameOrIp stockQty");
      activated.push(`${fresh.nameOrIp} (${vpsId}) — stock: ${fresh.stockQty}`);
    }

    if (activated.length) {
      try {
        sendTelegramMessage(
          `⚡ <b>Saare Ready Plans In Stock</b>\n\n` + activated.map((a) => "• " + escapeHtml(a)).join("\n")
        );
      } catch (e) {}
    }

    res.json({
      message: activated.length
        ? `${activated.length} plan in stock ho gaye.`
        : "Koi out-of-stock plan nahi mila jiske paas ready server ho.",
      activated,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

app.post("/api/admin/orders/:id/auto-deliver", protect, isAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ message: "Invalid id." });
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: "Order nahi mila." });
    const result = await autoDeliverOrder(order);
    if (result.status !== "delivered") return res.status(400).json({ message: "Is plan+RAM ka ready stock nahi hai ya order pending nahi hai." });
    res.json({ message: "Order deliver ho gaya.", order: result });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== END AUTO-DELIVERY STOCK ====================
// ==================== SCHEDULED STOCK ACTIVATION (NAYA) ====================
const stockScheduleSchema = new mongoose.Schema(
  {
    vpsId: { type: String, required: true },
    category: { type: String, enum: ["vps", "linux"], default: "vps" },
    runAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ["pending", "running", "done", "failed", "cancelled"],
      default: "pending",
    },
    resultMessage: { type: String, default: "" },
    doneAt: { type: Date, expires: 7 * 24 * 3600 }, // purane records 7 din baad khud delete
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);
stockScheduleSchema.index({ status: 1, runAt: 1 });
const StockSchedule = mongoose.model("StockSchedule", stockScheduleSchema);

const stockScheduleLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { message: "Bahut zyada schedule actions. Thodi der baad try karo." },
});

// Ek plan ko ready stock jitna in-stock karta hai (activate-all wali hi logic, bina purana code chhede)
async function runScheduledActivation(s) {
  const plan = await VpsPlan.findOne({ vpsId: s.vpsId, category: s.category });
  if (!plan) return { ok: false, msg: "Plan nahi mila." };

  if (plan.available !== false && plan.stockQty > 0) {
    return { ok: true, msg: "Plan pehle se in stock tha.", name: plan.nameOrIp };
  }

  const poolCount = await StockItem.countDocuments({
    vpsId: plan.vpsId, category: s.category, status: "available",
  });
  if (poolCount === 0) return { ok: false, msg: "Ready server nahi bacha.", name: plan.nameOrIp };

  await VpsPlan.updateOne(
    { _id: plan._id },
    { $set: { available: true, manualStockQty: 0 } }
  );
  await syncPlanStockFromPool(plan.vpsId, s.category);

  const fresh = await VpsPlan.findById(plan._id).select("nameOrIp stockQty");
  return { ok: true, msg: `In stock ho gaya. Stock: ${fresh.stockQty}`, name: fresh.nameOrIp };
}
const SCHEDULE_KEEP_MS = 60 * 60 * 1000; // done hone ke 1 ghante baad delete
let stockSchedTickRunning = false;
async function processStockSchedules() {
  if (stockSchedTickRunning || mongoose.connection.readyState !== 1) return;
  stockSchedTickRunning = true;
  try {
    // jo schedule 1 ghante se pehle khatam ho chuke hain, unko delete karo
    await StockSchedule.deleteMany({
      status: { $in: ["done", "failed", "cancelled"] },
      doneAt: { $lte: new Date(Date.now() - SCHEDULE_KEEP_MS) },
    });

    for (let i = 0; i < 50; i++) {
      // atomic claim: ek schedule sirf ek baar chalega
      const s = await StockSchedule.findOneAndUpdate(
        { status: "pending", runAt: { $lte: new Date() } },
        { $set: { status: "running" } },
        { sort: { runAt: 1 }, new: true }
      );
      if (!s) break;

      let r;
      try { r = await runScheduledActivation(s); }
      catch (e) { r = { ok: false, msg: e.message }; }

      s.status = r.ok ? "done" : "failed";
      s.resultMessage = String(r.msg || "").slice(0, 300);
      s.doneAt = new Date();
      await s.save();

      try {
        sendTelegramMessage(
          `${r.ok ? "⏰✅" : "⏰⚠️"} <b>Scheduled Stock ${r.ok ? "Live" : "Fail"}</b>\n\n📦 ${escapeHtml(r.name || s.vpsId)} (${escapeHtml(s.vpsId)})\n📝 ${escapeHtml(r.msg)}`
        );
      } catch (e) {}
    }
  } catch (err) {
    console.error("processStockSchedules error:", err.message);
  } finally {
    stockSchedTickRunning = false;
  }
}

// DB connect hote hi scheduler chalu (startServer ko chhedna nahi padega)
mongoose.connection.once("open", () => {
  // restart ke time jo "running" me atke the unhe wapas pending karo
  StockSchedule.updateMany({ status: "running" }, { $set: { status: "pending" } }).catch(() => {});
  setInterval(processStockSchedules, 30 * 1000);
  processStockSchedules(); // server wapas on hone par miss hue schedules turant chalenge
});
// ---------- EXACT TIME TIMER ----------
const armedTimes = new Set();

function runAtExactTime() {
  // pehle se koi run chal raha ho to aadha second baad dobara try karo
  if (stockSchedTickRunning) return setTimeout(runAtExactTime, 500);
  processStockSchedules();
}

async function armUpcomingSchedules() {
  if (mongoose.connection.readyState !== 1) return;
  try {
    // agle 1 minute me jo schedule due hain
    const rows = await StockSchedule.find({
      status: "pending",
      runAt: { $gt: new Date(), $lte: new Date(Date.now() + 60 * 1000) },
    }).select("runAt").lean();

    rows.forEach((r) => {
      const t = new Date(r.runAt).getTime();
      if (armedTimes.has(t)) return; // is time ka timer pehle se laga hai
      armedTimes.add(t);
      setTimeout(() => {
        armedTimes.delete(t);
        runAtExactTime();
      }, Math.max(0, t - Date.now()) + 50);
    });
  } catch (err) {
    console.error("armUpcomingSchedules error:", err.message);
  }
}

mongoose.connection.once("open", () => {
  armUpcomingSchedules();
  setInterval(armUpcomingSchedules, 20 * 1000);
});
// ---------- END EXACT TIME TIMER ----------

// ---------- ADMIN: SCHEDULE BANAO ----------
// Body: { items: [{ vpsId, category }], runAt: "ISO date string" }
app.post("/api/admin/stock-schedules", protect, isAdmin, stockScheduleLimiter, async (req, res) => {
  try {
    const { items, runAt } = req.body;

    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({ message: "1 se 50 plans chuno." });
    }
    if (typeof runAt !== "string") {
      return res.status(400).json({ message: "Time zaroori hai." });
    }
    const when = new Date(runAt);
    if (isNaN(when.getTime())) {
      return res.status(400).json({ message: "Time galat format me hai." });
    }
    const now = Date.now();
    if (when.getTime() < now + 60 * 1000) {
      return res.status(400).json({ message: "Time kam se kam 1 minute aage ka rakho." });
    }
    if (when.getTime() > now + 30 * 24 * 3600 * 1000) {
      return res.status(400).json({ message: "Max 30 din aage tak schedule kar sakte ho." });
    }

    const created = [];
    const skipped = [];
    const seen = new Set();

    for (const it of items) {
      const vpsId = typeof it?.vpsId === "string" ? it.vpsId.trim() : "";
      const cat = it?.category === "linux" ? "linux" : "vps";
      if (!vpsId || vpsId.length > 100) continue;
      const k = `${cat}:${vpsId}`;
      if (seen.has(k)) continue;
      seen.add(k);

      const plan = await VpsPlan.findOne({ vpsId, category: cat }).select("nameOrIp");
      if (!plan) { skipped.push({ vpsId, reason: "Plan nahi mila" }); continue; }

      const poolCount = await StockItem.countDocuments({ vpsId, category: cat, status: "available" });
      if (poolCount === 0) { skipped.push({ vpsId, reason: "Ready server nahi hai" }); continue; }

      const dup = await StockSchedule.exists({ vpsId, category: cat, status: { $in: ["pending", "running"] } });
      if (dup) { skipped.push({ vpsId, reason: "Pehle se schedule hai (pehle cancel karo)" }); continue; }

      await StockSchedule.create({ vpsId, category: cat, runAt: when, createdBy: req.userId });
      created.push(plan.nameOrIp || vpsId);
    }

    if (created.length) {
      try {
        sendTelegramMessage(
          `⏰ <b>Stock Schedule Set</b>\n\n🕒 ${escapeHtml(when.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }))}\n📦 ` +
          created.map((n) => escapeHtml(n)).join(", ")
        );
      } catch (e) {}
    }

    res.status(201).json({
      message: created.length ? `${created.length} plan schedule ho gaye.` : "Koi plan schedule nahi hua.",
      created,
      skipped,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- ADMIN: SCHEDULES DEKHO ----------
app.get("/api/admin/stock-schedules", protect, isAdmin, async (req, res) => {
  try {
    const rows = await StockSchedule.find({
      $or: [
        { status: { $in: ["pending", "running"] } },
        {
          status: { $in: ["done", "failed"] },
          doneAt: { $gt: new Date(Date.now() - SCHEDULE_KEEP_MS) },
        },
      ],
    })
      .sort({ runAt: -1 })
      .limit(60)
      .lean();

    const ids = [...new Set(rows.map((r) => r.vpsId))];
    const plans = await VpsPlan.find({ vpsId: { $in: ids } }).select("vpsId category nameOrIp").lean();
    const nameMap = {};
    plans.forEach((p) => { nameMap[`${p.category}:${p.vpsId}`] = p.nameOrIp; });

    res.json(rows.map((r) => ({ ...r, nameOrIp: nameMap[`${r.category}:${r.vpsId}`] || r.vpsId })));
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});

// ---------- ADMIN: PENDING SCHEDULE CANCEL ----------
app.delete("/api/admin/stock-schedules/:id", protect, isAdmin, stockScheduleLimiter, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: "Invalid id." });
    }
    const s = await StockSchedule.findOneAndUpdate(
      { _id: req.params.id, status: "pending" },
      { $set: { status: "cancelled", doneAt: new Date() } }
    );
    if (!s) return res.status(404).json({ message: "Schedule nahi mila ya pehle hi chal chuka hai." });
    res.json({ message: "Schedule cancel ho gaya." });
  } catch (err) {
    res.status(500).json({ message: "Server error", error: err.message });
  }
});
// ==================== END SCHEDULED STOCK ACTIVATION ====================

const sb = require("./sbapi")({
  app, mongoose, protect, isAdmin, guardVm, Order, VpsPlan, User, Renewal,
  sendTelegramMessage, escapeHtml,
});

// ==================== BASE ROUTE ====================

app.get("/", (req, res) => {
  res.send("ServerBazar API chal raha hai 🚀");
});

// ==================== SERVER START ====================
const PORT = process.env.PORT || 5000;
const startServer = async () => {
  await connectDB();
  app.listen(PORT, () => console.log(`Server chal raha hai port ${PORT} par`));
};
startServer();