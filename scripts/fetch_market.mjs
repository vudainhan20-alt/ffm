// Lấy tỉ giá Vietcombank, giá vàng SJC và giá cổ phiếu, ghi ra market.json.
// Mã cổ phiếu lấy từ tickers.txt và từ collection "tx" trong Firestore (nếu có FIREBASE_SA).
import { readFile, writeFile } from "node:fs/promises";
import crypto from "node:crypto";

const OUT = "market.json";
const TICKER_RE = /^[A-Z0-9]{2,5}$/;
const UA = { "User-Agent": "Mozilla/5.0" };

const num = s => {
  const v = Number(String(s ?? "").replace(/,/g, ""));
  return Number.isFinite(v) && v > 0 ? v : null;
};
const today = () => new Date().toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
const getJson = async url => {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
};

// ---------- Tỉ giá Vietcombank ----------
async function fetchFx() {
  const res = await fetch("https://portal.vietcombank.com.vn/UserControls/TVPortal.TyGia/pXML.aspx", {
    headers: UA, signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const text = await res.text();
  const updated = (text.match(/<DateTime>([^<]*)<\/DateTime>/) || [])[1] || "";
  const rates = {};
  for (const m of text.matchAll(/<Exrate\b([^>]*)\/?>/g)) {
    const attr = name => (m[1].match(new RegExp(name + '="([^"]*)"')) || [])[1];
    const code = attr("CurrencyCode");
    const sell = num(attr("Sell"));
    if (code && sell) rates[code] = { buy: num(attr("Buy")), transfer: num(attr("Transfer")), sell };
  }
  if (!Object.keys(rates).length) throw new Error("không đọc được bảng tỉ giá");
  return { source: "Vietcombank", updated, rates };
}

// ---------- Giá vàng ----------
async function fetchGold() {
  const j = await getJson("https://vang.today/api/prices");
  const g = j?.prices?.SJL1L10 || j?.prices?.SJC;
  const buy = num(g?.buy);
  if (!buy || buy < 5e7) throw new Error("không đọc được giá vàng");
  return { p: Math.round(buy / 10), d: today() + " · SJC mua vào" };
}

// ---------- Giá cổ phiếu ----------
const toVnd = c => (c < 1000 ? c * 1000 : c);
async function fetchStock(tk) {
  try {
    const j = await getJson(
      "https://apipubaws.tcbs.com.vn/stock-insight/v1/stock/bars-long-term?ticker=" + tk +
      "&type=stock&resolution=D&to=" + Math.floor(Date.now() / 1000) + "&countBack=1"
    );
    const c = Number(j?.data?.[j.data.length - 1]?.close);
    if (c > 0) return { p: Math.round(toVnd(c)), d: today() };
  } catch (e) {}
  const j = await getJson("https://finfo-api.vndirect.com.vn/v4/stock_prices?sort=date&q=code:" + tk + "&size=1");
  const c = Number(j?.data?.[0]?.close ?? j?.data?.[0]?.adClose);
  if (!(c > 0)) throw new Error("không đọc được giá " + tk);
  return { p: Math.round(toVnd(c)), d: today() };
}

// ---------- Đọc Firestore bằng REST (không cần thư viện) ----------
const b64url = buf => Buffer.from(buf).toString("base64url");

async function firebaseToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(head + "." + claims);
  const sig = b64url(signer.sign(sa.private_key));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: head + "." + claims + "." + sig,
    }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error("không lấy được token: " + (j.error_description || j.error));
  return j.access_token;
}

async function firestoreTickers(sa) {
  const token = await firebaseToken(sa);
  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/tx`;
  const found = new Set();
  let pageToken = "";
  do {
    const res = await fetch(base + "?pageSize=300" + (pageToken ? "&pageToken=" + pageToken : ""), {
      headers: { Authorization: "Bearer " + token },
    });
    if (!res.ok) throw new Error("Firestore HTTP " + res.status);
    const j = await res.json();
    for (const d of j.documents || []) {
      const f = d.fields || {};
      const tk = String(f.tk?.stringValue || "").trim().toUpperCase();
      if (f.t?.stringValue === "inv" && TICKER_RE.test(tk)) found.add(tk);
    }
    pageToken = j.nextPageToken || "";
  } while (pageToken);
  return found;
}

// ---------- Chương trình chính ----------
async function loadTickers() {
  const set = new Set();
  const txt = await readFile("tickers.txt", "utf8").catch(() => "");
  txt.split(/\r?\n/).map(t => t.trim().toUpperCase()).forEach(t => TICKER_RE.test(t) && set.add(t));
  console.log("Mã từ tickers.txt:", set.size);

  if (process.env.FIREBASE_SA) {
    try {
      const sa = JSON.parse(process.env.FIREBASE_SA);
      const fromApp = await firestoreTickers(sa);
      console.log("Mã từ app (Firestore):", fromApp.size);
      fromApp.forEach(t => set.add(t));
    } catch (e) {
      console.log("Lỗi đọc Firestore:", e.message);
    }
  } else {
    console.log("Không có FIREBASE_SA, chỉ dùng tickers.txt");
  }
  return [...set];
}

async function main() {
  let old = {};
  try { old = JSON.parse(await readFile(OUT, "utf8")); } catch (e) {}

  const tickers = await loadTickers();
  console.log("Tổng số mã cổ phiếu cần lấy:", tickers.length);

  const next = { fx: old.fx, gold: old.gold, stocks: {} };
  try { next.fx = await fetchFx(); } catch (e) { console.log("Lỗi tỉ giá:", e.message); }
  try { next.gold = await fetchGold(); } catch (e) { console.log("Lỗi vàng:", e.message); }

  // Lấy giá theo nhóm 10 mã song song, giữa các nhóm nghỉ ngắn để tránh bị chặn
  const BATCH = 10;
  for (let i = 0; i < tickers.length; i += BATCH) {
    const batch = tickers.slice(i, i + BATCH);
    await Promise.all(batch.map(async tk => {
      try {
        next.stocks[tk] = await fetchStock(tk);
      } catch (e) {
        console.log("Lỗi mã", tk + ":", e.message);
        if (old.stocks?.[tk]) next.stocks[tk] = old.stocks[tk]; // giữ giá cũ nếu lỗi
      }
    }));
    await new Promise(r => setTimeout(r, 300));
  }
  console.log("Đã lấy xong", Object.keys(next.stocks).length, "mã.");

  const stripped = JSON.stringify({ ...old, fetchedAt: undefined }, null, 2);
  const body = JSON.stringify({ ...next, fetchedAt: undefined }, null, 2);
  if (body === stripped) { console.log("Không có thay đổi."); return; }
  await writeFile(OUT, JSON.stringify({ ...next, fetchedAt: new Date().toISOString() }, null, 2) + "\n");
  console.log("Đã ghi market.json.");
}

main().catch(e => {
  console.error("Lỗi không xác định:", e);
  process.exit(1);
});
