// Cập nhật tỷ giá, giá vàng, giá cổ phiếu (miễn phí) vào Firestore cfg/prices
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const now = new Date();
const dmy = now.toLocaleDateString("en-GB", { timeZone: "Asia/Ho_Chi_Minh" });
const hm = now.toLocaleTimeString("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" });
const FX_FIELD = "Transfer"; // Buy = mua tiền mặt, Transfer = mua chuyển khoản, Sell = bán ra
const FX = ["USD", "EUR", "JPY", "AUD", "GBP", "CNY"];
const num = v => parseFloat(String(v).replace(/,/g, "")) || 0;
const get = async (u, o) => { const r = await fetch(u, { ...o, headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json, text/plain, */*", ...(o && o.headers) } }); if (!r.ok) throw new Error(u.split("?")[0] + " -> " + r.status); return r; };
const within = (v, ref, pct) => !ref || Math.abs(v - ref) / ref <= pct;
// Đưa số về giá 1 chỉ, chọn hệ số làm giá gần giá trước nhất (nguồn có thể trả đồng/lượng, đồng/chỉ hoặc nghìn đồng)
function toPerChi(v, ref) {
  for (const k of [1, 0.1, 1000, 100, 0.01, 10000]) { const p = v * k; if (ref ? within(p, ref, 0.35) : p > 5e6 && p < 5e7) return Math.round(p); }
  return 0;
}

async function fxRates() { // Vietcombank, dự phòng open.er-api.com
  const out = {};
  try {
    const x = await (await get("https://portal.vietcombank.com.vn/Usercontrols/TVPortal.TyGia/pXML.aspx")).text();
    for (const m of x.matchAll(/<Exrate\s+([^>]*?)\/?>/g)) {
      const a = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map(z => [z[1], z[2]]));
      if (FX.includes(a.CurrencyCode) && num(a[FX_FIELD]) > 0) out[a.CurrencyCode] = num(a[FX_FIELD]);
    }
  } catch (e) { console.log("VCB loi:", e.message); }
  if (Object.keys(out).length < FX.length) {
    try {
      const j = await (await get("https://open.er-api.com/v6/latest/VND")).json();
      for (const c of FX) if (!out[c] && j.rates && j.rates[c]) out[c] = Math.round(10000 / j.rates[c]) / 10000;
    } catch (e) { console.log("er-api loi:", e.message); }
  }
  return out;
}

// Giá vàng SJC thu mua (đồng/chỉ), thử lần lượt từng nguồn miễn phí
async function goldPrice(ref) {
  const tries = [
    ["vnappmob", async () => {
      let lastErr;
      for (const host of ["https://api.vnappmob.com", "https://vapi.vnappmob.com"]) {
        try {
          const k = (await (await get(host + "/api/request_api_key?scope=gold")).json()).results;
          const j = await (await get(host + "/api/v2/gold/sjc", { headers: { Authorization: "Bearer " + k } })).json();
          const r = (j.results || [])[0]; return toPerChi(num(r.buy_1l), ref);
        } catch (e) { lastErr = e; }
      }
      throw lastErr;
    }],
    ["BTMC", async () => {
      const j = await (await get("http://api.btmc.vn/api/BTMCAPI/getpricebtmc?key=3kd8ub1llcg9t45hnoh8hmn7t5kc2v")).json();
      const data = (j.DataList && j.DataList.Data) || [];
      for (const it of data) {
        const nk = Object.keys(it).find(k => k.startsWith("@n_")), bk = Object.keys(it).find(k => k.startsWith("@pb_"));
        if (nk && bk && /SJC/i.test(it[nk]) && /(MIẾNG|MIENG)/i.test(it[nk])) { const p = toPerChi(num(it[bk]), ref); if (p) return p; }
      }
      return 0;
    }],
    ["PNJ", async () => {
      const j = await (await get("https://edge-api.pnj.io/ecom-frontend/v1/get-gold-price?zone=00")).json();
      for (const it of j.data || []) if (/SJC/i.test(it.tensp || it.masp || "")) { const p = toPerChi(num(it.giamua), ref); if (p) return p; }
      return 0;
    }]
  ];
  for (const [name, fn] of tries) {
    try { const p = await fn(); if (p > 0) { console.log("Vang tu", name, p); return { p, src: name }; } console.log(name, "khong co du lieu hop le"); }
    catch (e) { console.log(name, "loi:", e.message); }
  }
  return null;
}

const vnd = p => (p > 0 && p < 1000 ? Math.round(p * 1000) : Math.round(p)); // sàn thường trả nghìn đồng
// Giá cổ phiếu: thử lần lượt VPS, Google Finance, DNSE Entrade
async function stockPrice(t) {
  const srcs = [
    ["VPS", async () => {
      const j = await (await get(`https://bgapidatafeed.vps.com.vn/getliststockdata/${t}`)).json();
      const r = (Array.isArray(j) ? j : [])[0]; return r ? (num(r.lastPrice) || num(r.r)) : 0;
    }],
    ["Google", async () => {
      for (const ex of ["HOSE", "HNX", "UPCOM"]) {
        try {
          const h = await (await get(`https://www.google.com/finance/quote/${t}:${ex}?hl=en`, { headers: { Accept: "text/html" } })).text();
          const m = h.match(/data-last-price="([\d.,]+)"/); if (m) return num(m[1]);
        } catch (e) { /* thử sàn khác */ }
      }
      return 0;
    }],
    ["Entrade", async () => {
      const to = Math.floor(Date.now() / 1000), from = to - 4 * 86400;
      for (const res of ["1", "1D"]) {
        try {
          const j = await (await get(`https://services.entrade.com.vn/chart-api/v2/ohlcs/stock?from=${from}&to=${to}&symbol=${t}&resolution=${res}`, { headers: { Origin: "https://banggia.dnse.com.vn", Referer: "https://banggia.dnse.com.vn/" } })).json();
          const c = j.c || []; const p = c[c.length - 1]; if (p > 0) return p;
        } catch (e) { /* thử tiếp */ }
      }
      return 0;
    }]
  ];
  for (const [name, fn] of srcs) {
    try { const p = await fn(); if (p > 0) { console.log(t, "tu", name, vnd(p)); return vnd(p); } console.log(t, name, "khong co du lieu"); }
    catch (e) { console.log(t, name, "loi:", e.message); }
  }
  return 0;
}

(async () => {
  const ref = db.doc("cfg/prices"), cur = (await ref.get()).data() || {};
  const sp = { ...(cur.sp || {}) }; let gold = cur.gold, n = 0;
  const fx = await fxRates();
  for (const [k, p] of Object.entries(fx)) { sp[k] = { p, d: dmy }; n++; }
  const g = await goldPrice(cur.gold && cur.gold.p);
  if (g) { gold = { p: g.p, d: `giá SJC thu mua ${dmy} ${hm}` }; n++; }
  const held = {}; (await db.collection("tx").get()).forEach(d => { const x = d.data(); if (x.tk) held[x.tk] = (held[x.tk] || 0) + (x.qty || 0); });
  for (const t of Object.keys(held).filter(k => held[k] > 0)) {
    const p = await stockPrice(t);
    if (p && within(p, sp[t] && sp[t].p, 0.3)) { sp[t] = { p, d: `${dmy} ${hm}` }; n++; }
    else console.log(t, p ? "bo qua, lech qua nhieu: " + p : "khong lay duoc gia");
  }
  console.log("Cap nhat:", n, "gia | FX:", Object.keys(fx).join(","), "| vang:", g ? g.p : "khong lay duoc");
  if (!n) throw new Error("Khong lay duoc gia nao");
  await ref.set({ gold: gold || null, sp }, { merge: true });
})().catch(e => { console.error(e); process.exit(1); });
