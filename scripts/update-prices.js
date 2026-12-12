// Cập nhật tỷ giá, giá vàng, giá cổ phiếu vào Firestore: cfg/prices (chỉ ghi gold và sp)
const admin = require("firebase-admin");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const now = new Date();
const dmy = now.toLocaleDateString("en-GB", { timeZone: "Asia/Ho_Chi_Minh" });
const hm = now.toLocaleTimeString("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" });
const FX_FIELD = "Transfer"; // Buy = mua tiền mặt, Transfer = mua chuyển khoản, Sell = bán ra
const FX = ["USD", "EUR", "JPY", "AUD", "GBP", "CNY"];
const num = v => parseFloat(String(v).replace(/,/g, "")) || 0;
const get = async (u, o) => { const r = await fetch(u, { ...o, headers: { "User-Agent": "Mozilla/5.0", ...(o && o.headers) } }); if (!r.ok) throw new Error(u + " -> " + r.status); return r; };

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

async function goldPrice() { // SJC, giá thu mua 1 chỉ = giá 1 lượng / 10
  try {
    const r = await get("https://sjc.com.vn/GoldPrice/Services/PriceService.ashx", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "method=GetCurrentGoldPricesByBranch&BranchId=1" });
    const j = await r.json();
    const it = (j.data || []).find(x => /SJC\s*1L/i.test(x.TypeName || ""));
    if (it && it.BuyValue > 0) return Math.round(it.BuyValue / 10);
  } catch (e) { console.log("SJC loi:", e.message); }
  return 0;
}

const vnd = p => (p > 0 && p < 1000 ? Math.round(p * 1000) : Math.round(p)); // sàn thường trả nghìn đồng
async function stockPrice(t) {
  try { // TCBS: giao dịch khớp gần nhất
    const j = await (await get(`https://apipubaws.tcbs.com.vn/stock-insight/v1/intraday/${t}/his/paging?page=0&size=1&headIndex=-1`)).json();
    const p = j.data && j.data[0] && j.data[0].p; if (p > 0) return vnd(p);
  } catch (e) { console.log(t, "TCBS loi:", e.message); }
  try { // VNDirect: giá đóng cửa gần nhất
    const j = await (await get(`https://finfo-api.vndirect.com.vn/v4/stock_prices?sort=date&size=1&q=code:${t}`)).json();
    const p = j.data && j.data[0] && j.data[0].close; if (p > 0) return vnd(p);
  } catch (e) { console.log(t, "VNDirect loi:", e.message); }
  return 0;
}

(async () => {
  const ref = db.doc("cfg/prices"), cur = (await ref.get()).data() || {};
  const sp = { ...(cur.sp || {}) }; let gold = cur.gold, n = 0;
  const fx = await fxRates();
  for (const [k, p] of Object.entries(fx)) { sp[k] = { p, d: dmy }; n++; }
  const g = await goldPrice(); if (g) { gold = { p: g, d: `giá SJC thu mua ${dmy} ${hm}` }; n++; }
  const held = {}; (await db.collection("tx").get()).forEach(d => { const x = d.data(); if (x.tk) held[x.tk] = (held[x.tk] || 0) + (x.qty || 0); });
  for (const t of Object.keys(held).filter(k => held[k] > 0)) { const p = await stockPrice(t); if (p) { sp[t] = { p, d: `${dmy} ${hm}` }; n++; } }
  console.log("Cap nhat:", n, "gia | FX:", Object.keys(fx).join(","), "| vang:", g || "khong lay duoc");
  if (!n) throw new Error("Khong lay duoc gia nao");
  await ref.set({ gold: gold || null, sp }, { merge: true });
})().catch(e => { console.error(e); process.exit(1); });
