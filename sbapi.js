// sbapi.js : Reseller API (auto buy, stock sync, actions, details, renew)
const fetch = require("node-fetch");
const crypto = require("crypto");

module.exports = function initSb(deps) {
  const {
    app, mongoose, protect, isAdmin, guardVm, Order, VpsPlan, User, Renewal,
    sendTelegramMessage, escapeHtml,
  } = deps;

  const BASE = (process.env.SB_API_BASE || "https://vps.serverbazar.com/api/v1").replace(/\/$/, "");
  const KEY = process.env.SB_API_KEY;
  const AUTO_BUY = process.env.SB_AUTO_BUY === "on";
  const MARGIN = Number(process.env.SB_MARGIN_PERCENT);
  const SELLER_MARGIN = Number(process.env.SB_SELLER_MARGIN_PERCENT);

  // ---------- API client: 60 req/min limit, isliye ek-ek karke ----------
  let chain = Promise.resolve();
  function api(path, method = "GET", body = null) {
    const run = chain.then(async () => {
      if (!KEY) throw new Error("SB_API_KEY set nahi hai.");
      const res = await fetch(BASE + path, {
        method,
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        timeout: body?.action === "rebuild" ? 120000 : 30000,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json || json.success === false) {
        const e = new Error(`API ${res.status}: ${json?.message || json?.error || "error"}`);
        e.status = res.status;
        throw e;
      }
      return json.data;
    });
    chain = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, 1100)));
    return run;
  }

  const alert = (title, lines) => {
    try { sendTelegramMessage(`<b>${title}</b>\n${lines.map((l) => escapeHtml(l)).join("\n")}`); } catch (e) {}
  };

  // API ke data se sirf wahi fields jo sach me aaye hain
  function detailFields(d) {
    const f = {};
    if (d.ip) f.deliveryIp = d.ip;
    if (d.port) f.deliveryPort = String(d.port);
    if (d.username) f.deliveryUsername = d.username;
    if (d.password && !/^\*+$/.test(d.password)) f.deliveryPassword = d.password;
    if (d.os) f.deliveryOS = d.os;
    if (d.status) f.sbStatus = d.status;
    return f;
  }
  const dueDate = (d) => (d.due_date ? new Date(`${d.due_date}T23:59:59+05:30`) : null);

  // ---------- STOCK SYNC (ek IP series = ek plan, andar saare RAM) ----------
  const API_GROUPS = { sbGroup: { $nin: ["", null] } };

  function groupInfo(p) {
    // location me IP series ho to use naam me rehne do; "India" jaisi jagah hata do
    const loc = String(p.location || "");
    const place = !loc || /\d{1,3}\.\d{1,3}/.test(loc) ? "\u0000" : loc;
    const name = String(p.name || "")
      .replace(/\d+(\.\d+)?\s*GB/i, "")
      .replace(place, "")
      .replace(/\s+/g, " ").trim();
    const category = p.type === "linux" ? "linux" : "vps";
    // IP series na mile to plan akela rahega
    const key = /\d{1,3}\.\d{1,3}/.test(name) ? `${category}|${name.toLowerCase()}` : `${category}|id${p.plan_id}`;
    const vpsId = "sb_g" + crypto.createHash("sha1").update(key).digest("hex").slice(0, 12);
    // Slot IP wale plan Linux page par dikhao (vpsId wahi rehta hai, settings nahi udti)
    const shown = /slot/i.test(p.name || "") ? "linux" : category;
    return { key, vpsId, category: shown, name: name || p.name };
  }

  let syncing = false;
  async function syncStock() {
    if (syncing) return { skipped: true };
    if (!Number.isFinite(MARGIN)) throw new Error("SB_MARGIN_PERCENT set nahi hai.");
    syncing = true;
    try {
      const list = await api("/plans");
      if (!Array.isArray(list) || !list.length) throw new Error("Plan list khaali aayi.");
      const groups = new Map();
      for (const p of list) {
        const g = groupInfo(p);
        if (!groups.has(g.vpsId)) groups.set(g.vpsId, { ...g, plans: [] });
        groups.get(g.vpsId).plans.push(p);
      }
      for (const g of groups.values()) {
        const old = await VpsPlan.findOne({ vpsId: g.vpsId }).lean();
        const hidden = old ? !!old.sbDisabled : true; // naya plan hidden aayega
        const used = new Set();
        const items = [], ramOptions = [];
        let total = 0;
        g.plans.sort((a, b) => a.ram - b.ram || a.plan_id - b.plan_id);
        for (const p of g.plans) {
          let ram = `${p.ram} GB`;
          if (used.has(ram)) ram = `${p.ram} GB (${p.plan_id})`;
          used.add(ram);
          const prev = old?.sbItems?.find((i) => i.planId === p.plan_id);
          const fixed = prev?.fixed || 0;
          // NAYA: chalu series me naya RAM aaye to chhupa hua aayega
          const off = prev ? !!prev.hidden : !!old && !old.sbDisabled;
          const price = fixed > 0 ? fixed : Math.ceil(p.price * (1 + MARGIN / 100));
          const sellerPrice = Number.isFinite(SELLER_MARGIN)
            ? Math.ceil(p.price * (1 + SELLER_MARGIN / 100)) : null;
          const stock = hidden || off ? 0 : Math.max(0, Number(p.stock) || 0);
          total += stock;
          items.push({ ram, planId: p.plan_id, os: p.os || [], fixed, hidden: off, price });
          if (!off) ramOptions.push({ ram, price, sellerPrice, available: stock > 0, stockQty: stock });
        }
        const fields = {
          sbGroup: g.key, sbItems: items, sbDisabled: hidden, category: g.category,
          available: total > 0, stockQty: total, ramOptions,
        };
        // NAYA: beech me admin ne kuch badla ho to purana data uske upar mat likho
        if (old) await VpsPlan.updateOne({ _id: old._id, updatedAt: old.updatedAt }, { $set: fields });
        else {
          await VpsPlan.create({
            ...fields, vpsId: g.vpsId, nameOrIp: g.name, label: g.name,
            company: "Auto Delivery", sortOrder: 1000,
          });
        }
      }
      // jin purane groups ke plan ab naye group me chale gaye, unhe chhupao (purane orders ke liye record rehta hai)
      await VpsPlan.updateMany(
        { ...API_GROUPS, vpsId: { $nin: [...groups.keys()] }, "sbItems.planId": { $in: list.map((p) => p.plan_id) } },
        { $set: { sbGroup: "old", sbDisabled: true, available: false, stockQty: 0 } }
      );
      // jo series list se hat gayi, use band karo
      await VpsPlan.updateMany(
        { ...API_GROUPS, vpsId: { $nin: [...groups.keys()] } },
        { $set: { available: false, stockQty: 0 } }
      );
      // purane "har RAM alag" wale plans hide karo
      await VpsPlan.updateMany(
        { sbPlanId: { $ne: null } },
        { $set: { sbDisabled: true, available: false, stockQty: 0 } }
      );
      return { count: groups.size };
    } finally {
      syncing = false;
    }
  }

  // ---------- AUTO BUY + STATUS CHECK ----------
  const busy = new Set();
  async function deliver(order) {
    const id = String(order._id);
    if (!AUTO_BUY || busy.has(id)) return order;
    busy.add(id);
    let o = order;
    try {
      o = (await Order.findById(id)) || order;
      if (o.status !== "pending" || o.paymentStatus !== "paid" || o.sbStatus === "cancelled") return o;

      let d;
      if (o.sbOrderId) {
        d = await api(`/orders/${o.sbOrderId}`);
      } else {
        const plan = await VpsPlan.findOne({ vpsId: o.vpsId }).lean();
        const item = plan?.sbItems?.find((i) => i.ram === o.ram) ||
          (plan?.sbPlanId ? { planId: plan.sbPlanId, os: plan.sbOs } : null);
        if (!item) throw new Error("Is RAM ka company plan nahi mila.");
        const osList = item.os || [];
        // pehle 2022, phir 2019; 2025 sabse aakhir me (kuch provider par nahi hota)
        const win = process.env.SB_WINDOWS_OS || "Windows Server 2022";
        const score = (x) => (x === win ? 0 : /2022/.test(x) ? 1 : /2019/.test(x) ? 2 : /2025/.test(x) ? 4 : 3);
        const tries = [...osList].sort((a, b) => score(a) - score(b));
        // list me sirf 2025 ho to bhi 2022 try karo
        if (tries.some((x) => /windows/i.test(x)) && !tries.some((x) => /2022/.test(x))) tries.unshift("Windows Server 2022");
        if (!tries.length) throw new Error("Is plan ka OS nahi mila.");
        for (let n = 0; !d; n++) {
          try {
            // same ref = dobara bhejne par dobara paisa nahi katega
            d = await api("/orders", "POST", { ref: `SBZ-${id}`, plan_id: item.planId, os: tries[n] });
          } catch (e) {
            // sirf "OS nahi mila" par agla OS try karo, baaki error par ruk jao
            if (!/OS .*nahi mila/i.test(e.message) || n >= tries.length - 1) throw e;
          }
        }
      }

      await Order.updateOne({ _id: id }, { $set: {
        sbOrderId: d.order_id, sbStatus: d.status, sbLastError: "",
        sbNextTry: new Date(Date.now() + 45000),
      } });

      if (d.status === "cancelled") {
        alert("⚠️ Provider ne order cancel kiya", [`Order: ${id}`, "Customer ko manually deliver ya refund karo."]);
        return o;
      }
      if (d.status !== "active" || !d.ip) return o;

      const now = new Date();
      const expiresAt = dueDate(d) || new Date(now.getTime() + 30 * 86400000);
      const done = await Order.findOneAndUpdate(
        { _id: id, status: "pending" },
        { $set: {
          ...detailFields(d), status: "delivered", deliveredAt: now, expiresAt,
          validityDays: Math.max(1, Math.round((expiresAt - now) / 86400000)),
        } },
        { new: true }
      );
      if (done) {
        const u = await User.findById(done.user).select("name email");
        alert("⚡ Auto Delivered (API)", [`${u?.name} (${u?.email})`, `${done.nameOrIp}`, `IP: ${done.deliveryIp}`, `Paid: ₹${done.finalAmount}`]);
      }
      return done || o;
    } catch (e) {
      const wait = !e.status || e.status >= 500 ? 45000 : 5 * 60 * 1000;
      const prev = o.sbLastError;
      await Order.updateOne({ _id: id }, { $set: { sbLastError: e.message, sbNextTry: new Date(Date.now() + wait) } }).catch(() => {});
      if (prev !== e.message) alert("⚠️ API order atka hai", [`Order: ${id}`, e.message]);
      return o;
    } finally {
      busy.delete(id);
    }
  }

  // ---------- AUTO RENEW ----------
  const renewWait = new Map();
  async function processRenewals() {
    const pending = await Renewal.find({ status: "pending" }).limit(100);
    for (const r of pending) {
      const id = String(r._id);
      if ((renewWait.get(id) || 0) > Date.now()) continue;
      const o = await Order.findById(r.order);
      if (!o?.sbOrderId) continue;
      try {
        const d = await api(`/orders/${o.sbOrderId}/renew`, "POST", { months: 1, ref: `REN-${id}` });
        const newExpiry = dueDate(d) || new Date(Math.max(Date.now(), +o.expiresAt) + 30 * 86400000);
        const done = await Renewal.findOneAndUpdate(
          { _id: id, status: "pending" },
          { status: "done", completedAt: new Date(), previousExpiresAt: o.expiresAt, newExpiresAt: newExpiry }
        );
        if (done) {
          await Order.updateOne({ _id: o._id }, { $set: { ...detailFields(d), expiresAt: newExpiry } });
          alert("🔄 Auto Renew ho gaya", [`IP: ${o.deliveryIp}`]);
        }
      } catch (e) {
        if (!renewWait.has(id)) alert("⚠️ Auto renew fail", [`Renewal: ${id}`, e.message]);
        renewWait.set(id, Date.now() + 5 * 60 * 1000);
      }
    }
  }

  // ---------- DETAILS AUTO FETCH ----------
  async function refreshDetails() {
    const list = await api("/orders");
    for (const d of list || []) {
      const o = await Order.findOne({ sbOrderId: d.order_id, status: { $in: ["delivered", "active"] } });
      if (!o) continue;
      o.set(detailFields(d));
      const exp = dueDate(d);
      if (exp && (!o.expiresAt || exp > o.expiresAt)) o.expiresAt = exp;
      if (o.isModified()) await o.save();
    }
  }

  // ---------- BACKGROUND JOBS ----------
  let working = false;
  async function worker() {
    if (working || !AUTO_BUY || mongoose.connection.readyState !== 1) return;
    working = true;
    try {
      const list = await Order.find({
        vpsId: /^sb_/, status: "pending", paymentStatus: "paid",
        sbStatus: { $ne: "cancelled" },
        $or: [{ sbNextTry: null }, { sbNextTry: { $lte: new Date() } }],
      }).limit(20);
      for (const o of list) await deliver(o);
      await processRenewals();
    } catch (e) {
      console.error("SB worker:", e.message);
    } finally {
      working = false;
    }
  }
  const stockTick = () => syncStock().catch((e) => console.error("SB sync:", e.message));
  const detailTick = () => refreshDetails().catch((e) => console.error("SB details:", e.message));

  mongoose.connection.once("open", () => {
    if (!KEY) return console.log("SB API band hai (SB_API_KEY nahi hai)");
    stockTick();
    setInterval(stockTick, 10 * 1000); // stock aur price: har 10 second
    setInterval(detailTick, 5 * 60 * 1000); // order details: har 5 minute
    setInterval(worker, 45 * 1000);
  });

  // ---------- USER ROUTES (:id = tumhara apna order _id) ----------
  async function owned(req) {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return null;
    return Order.findOne({
      _id: req.params.id, user: req.userId, sbOrderId: { $ne: null },
      status: { $in: ["delivered", "active"] },
    });
  }

  app.get("/api/sb/orders/:id/os", protect, async (req, res) => {
    try {
      const o = await owned(req);
      if (!o) return res.status(404).json({ success: false, message: "Order nahi mila." });
      const plan = await VpsPlan.findOne({ vpsId: o.vpsId }).lean();
      const item = plan?.sbItems?.find((i) => i.ram === o.ram);
      res.json({ success: true, os: item?.os || plan?.sbOs || [] });
    } catch (e) {
      res.status(500).json({ success: false, message: "Server error" });
    }
  });

  const cooldown = new Map();
  app.post("/api/sb/orders/:id/action", protect, guardVm((req) => req.body.action), async (req, res) => {
    try {
      const { action, os, password } = req.body;
      if (!["start", "stop", "reboot", "sync", "rebuild", "password"].includes(action))
        return res.status(400).json({ success: false, message: "Invalid action." });
      const o = await owned(req);
      if (!o) return res.status(404).json({ success: false, message: "Order nahi mila." });
      if (o.expiresAt && o.expiresAt < new Date())
        return res.json({ success: false, message: "Plan expire ho gaya, renew karo." });

      const body = { action };
      if (action === "rebuild") {
        if (typeof os !== "string" || !os) return res.json({ success: false, message: "OS select karo." });
        body.os = os;
      }
      if (action === "password") {
        if (typeof password !== "string" || !/^[A-Za-z0-9]{8,72}$/.test(password))
          return res.json({ success: false, message: "Password 8-72 letters/numbers ka ho." });
        body.password = password;
      }
      if (Date.now() - (cooldown.get(String(o._id)) || 0) < 15000)
        return res.status(429).json({ success: false, message: "15 second baad try karo." });
      cooldown.set(String(o._id), Date.now());

      const d = await api(`/orders/${o.sbOrderId}/action`, "POST", body);
      o.set(detailFields(d || {}));
      if (action === "password") o.deliveryPassword = password;
      await o.save();
      res.json({ success: true });
    } catch (e) {
      console.error("SB action:", req.body.action, req.body.os || "", e.message);
      alert("⚠️ VPS action fail", [
        `Order: ${req.params.id}`,
        `Action: ${req.body.action}`,
        `OS: ${req.body.os || "-"}`,
        e.message,
      ]);
      res.json({ success: false, message: e.status === 409 ? "Ye action abhi possible nahi hai." : "Action fail hua." });
    }
  });

  // ---------- ADMIN ROUTES ----------
  app.get("/api/admin/sb/test", protect, isAdmin, async (req, res) => {
    try { res.json({ success: true, account: await api("/me"), autoBuy: AUTO_BUY }); }
    catch (e) { res.json({ success: false, message: e.message }); }
  });

  // har RAM ki ek row, ek series ki rows saath-saath
  app.get("/api/admin/sb/plans", protect, isAdmin, async (req, res) => {
    try {
      const list = await api("/plans");
      const me = await api("/me");
      const mine = await VpsPlan.find({ sbGroup: { $nin: ["", null, "old"] } }).sort({ nameOrIp: 1 }).lean();
      const plans = [];
      for (const m of mine) {
        for (const i of m.sbItems || []) {
          const p = list.find((x) => x.plan_id === i.planId);
          if (!p) continue;
          plans.push({
            vpsId: `${m.vpsId}|${i.ram}`, ram: i.ram, name: m.nameOrIp,
            cost: p.price, stock: p.stock, disabled: !!m.sbDisabled, added: true,
            price: i.price ?? m.ramOptions.find((r) => r.ram === i.ram)?.price ?? 0,
            ramHidden: !!i.hidden, // NAYA
          });
        }
      }
      res.json({ success: true, balance: me.balance, autoBuy: AUTO_BUY, plans });
    } catch (e) {
      res.json({ success: false, message: e.message });
    }
  });

  app.post("/api/admin/sb/sync", protect, isAdmin, async (req, res) => {
    try { res.json({ success: true, ...(await syncStock()) }); }
    catch (e) { res.json({ success: false, message: e.message }); }
  });

  // Saare API plans ek saath band / chalu (manual plans nahi chhedta)
  app.put("/api/admin/sb/plans-all", protect, isAdmin, async (req, res) => {
    try {
      const disabled = req.body.disabled === true;
      await VpsPlan.updateMany(
        API_GROUPS,
        { $set: disabled ? { sbDisabled: true, available: false, stockQty: 0 } : { sbDisabled: false } }
      );
      if (!disabled) await syncStock();
      res.json({ success: true });
    } catch (e) {
      res.json({ success: false, message: e.message });
    }
  });

  // :key = "vpsId|16 GB". Series Chalu/Band aur naam poore plan par, price aur RAM hide sirf us RAM par
  app.put("/api/admin/sb/plans/:key", protect, isAdmin, async (req, res) => {
    try {
      const [vpsId, ram] = String(req.params.key).split("|");
      const plan = await VpsPlan.findOne({ ...API_GROUPS, vpsId });
      if (!plan) return res.status(404).json({ success: false, message: "Plan nahi mila." });
      const set = {};
      if (typeof req.body.disabled === "boolean") {
        set.sbDisabled = req.body.disabled;
        if (req.body.disabled) Object.assign(set, { available: false, stockQty: 0 });
      }
      if (typeof req.body.name === "string") {
        const name = req.body.name.replace(/[<>"'`]/g, "").trim().slice(0, 100);
        if (!name) return res.json({ success: false, message: "Naam khali nahi ho sakta." });
        set.nameOrIp = name;
        set.label = name;
      }
      if (req.body.price !== undefined) {
        const fixed = Math.max(0, Math.ceil(Number(req.body.price)) || 0);
        set.sbItems = plan.sbItems.map((i) => (i.ram === ram ? { ...i, fixed } : i));
        if (fixed) {
          set.ramOptions = plan.toObject().ramOptions.map((r) => (r.ram === ram ? { ...r, price: fixed } : r));
        }
      }
      // NAYA: sirf ek RAM chhupao / dikhao
      if (typeof req.body.ramHidden === "boolean") {
        set.sbItems = plan.sbItems.map((i) => (i.ram === ram ? { ...i, hidden: req.body.ramHidden } : i));
        if (req.body.ramHidden) {
          set.ramOptions = plan.toObject().ramOptions.filter((r) => r.ram !== ram);
        }
      }
      await VpsPlan.updateOne({ _id: plan._id }, { $set: set });
      await syncStock();
      res.json({ success: true });
    } catch (e) {
      res.json({ success: false, message: e.message });
    }
  });

  return { deliver };
};