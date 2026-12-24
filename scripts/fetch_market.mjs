// Lấy tỉ giá Vietcombank, giá vàng SJC và giá cổ phiếu, ghi ra market.json.
// Mã cổ phiếu lấy từ collection "tx" trong Firestore: chỉ các mã còn nắm giữ (tổng qty > 0).
// Nếu không đọc được Firestore thì dùng tickers.txt.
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
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
};

// ---------- Tỉ giá Vietcombank ----------
async function fetchFx() {
  const res = await fetch("https://portal.vietcombank.com.vn/UserControls/TVPortal.TyGia/pXML.aspx", {
    headers: UA, signal: AbortSignal.timeout(12000),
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
const UA_BROWSER = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36" };

// Nguồn 1: Yahoo Finance (mã VN có đuôi .VN, giá tính bằng VND)
async function fetchYahoo(tk) {
  const res = await fetch(
    "https://query1.finance.yahoo.com/v8/finance/chart/" + tk + ".VN?range=5d&interval=1d",
    { headers: UA_BROWSER, signal: AbortSignal.timeout(12000) }
  );
  if (!res.ok) throw new Error("Yahoo HTTP " + res.status);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  const c = Number(r?.meta?.regularMarketPrice ?? r?.indicators?.quote?.[0]?.close?.filter(Boolean).pop());
  if (!(c > 0)) throw new Error("Yahoo không có giá");
  return { p: Math.round(toVnd(c)), d: today() };
}

// Nguồn 2: TCBS
async function fetchTcbs(tk) {
  const res = await fetch(
    "https://apipubaws.tcbs.com.vn/stock-insight/v1/stock/bars-long-term?ticker=" + tk +
    "&type=stock&resolution=D&to=" + Math.floor(Date.now() / 1000) + "&countBack=1",
    { headers: UA, signal: AbortSignal.timeout(12000) }
  );
  if (!res.ok) throw new Error("TCBS HTTP " + res.status);
  const j = await res.json();
  const c = Number(j?.data?.[j.data.length - 1]?.close);
  if (!(c > 0)) throw new Error("TCBS không có giá");
  return { p: Math.round(toVnd(c)), d: today() };
}

// Nguồn 3: VNDirect (có cả mã UPCoM như MBS)
async function fetchVndirect(tk) {
  const res = await fetch(
    "https://finfo-api.vndirect.com.vn/v4/stock_prices?sort=date&q=code:" + tk + "&size=1",
    { headers: UA, signal: AbortSignal.timeout(12000) }
  );
  if (!res.ok) throw new Error("VNDirect HTTP " + res.status);
  const j = await res.json();
  const d = j?.data?.[0];
  const c = Number(d?.close ?? d?.adClose);
  if (!(c > 0)) throw new Error("VNDirect không có giá");
  return { p: Math.round(toVnd(c)), d: today() };
}

// Nguồn PHS: API thị trường công khai, không cần đăng nhập hay khóa
async function fetchPhs(tk) {
  const res = await fetch(
    "https://flashapi.phs.vn/oapi/priceboard/symbol-latest-data?symbolList=" + tk + "&fields=c,m",
    { headers: UA, signal: AbortSignal.timeout(12000) }
  );
  if (!res.ok) throw new Error("PHS HTTP " + res.status);
  const j = await res.json();
  const row = Array.isArray(j) ? j.find(x => x.s === tk) : null;
  const c = Number(row?.c);
  if (!(c > 0)) throw new Error("PHS không có giá");
  return { p: Math.round(toVnd(c)), d: today() };
}

async function fetchStock(tk) {
  const errs = [];
  for (const [name, fn] of [["Yahoo", fetchYahoo], ["PHS", fetchPhs], ["TCBS", fetchTcbs], ["VNDirect", fetchVndirect]]) {
    try { return await fn(tk); } catch (e) { errs.push(name + ": " + e.message); }
  }
  throw new Error(errs.join(" | "));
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

async function firestoreHoldings(sa) {
  const token = await firebaseToken(sa);
  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/tx`;
  const qty = new Map(); // mã -> tổng số lượng (lệnh bán đã là số âm, giống app)
  let pageToken = "";
  do {
    const res = await fetch(base + "?pageSize=300" + (pageToken ? "&pageToken=" + pageToken : ""), {
      headers: { Authorization: "Bearer " + token },
    });
    if (!res.ok) throw new Error("Firestore HTTP " + res.status);
    const j = await res.json();
    for (const d of j.documents || []) {
      const f = d.fields || {};
      if (f.t?.stringValue !== "inv") continue;
      const tk = String(f.tk?.stringValue || "").trim().toUpperCase();
      if (!TICKER_RE.test(tk)) continue;
      const q = Number(f.qty?.integerValue ?? f.qty?.doubleValue ?? 0);
      qty.set(tk, (qty.get(tk) || 0) + q);
    }
    pageToken = j.nextPageToken || "";
  } while (pageToken);
  return qty;
}

// ---------- Chương trình chính ----------
async function loadTickers() {
  if (process.env.FIREBASE_SA) {
    try {
      const sa = JSON.parse(process.env.FIREBASE_SA);
      const qty = await firestoreHoldings(sa);
      const held = [...qty].filter(([, q]) => q > 0).map(([tk]) => tk);
      console.log("Tổng mã trong giao dịch:", qty.size);
      console.log("Mã còn nắm giữ (sẽ lấy giá):", held.length);
      console.log("Mã đã bán hết (bỏ qua):", qty.size - held.length);
      return held;
    } catch (e) {
      console.log("Lỗi đọc Firestore:", e.message, "-> dùng tickers.txt");
    }
  } else {
    console.log("Không có FIREBASE_SA -> dùng tickers.txt");
  }
  const txt = await readFile("tickers.txt", "utf8").catch(() => "");
  return [...new Set(txt.split(/\r?\n/).map(t => t.trim().toUpperCase()).filter(t => TICKER_RE.test(t)))];
}

async function main() {
  let old = {};
  try { old = JSON.parse(await readFile(OUT, "utf8")); } catch (e) {}

  const tickers = await loadTickers();
  console.log("Tổng số mã cổ phiếu cần lấy:", tickers.length);

  const next = { fx: old.fx, gold: old.gold, dailyDay: old.dailyDay, stocks: {} };

  // Vàng và tỉ giá Vietcombank: lấy một lần mỗi ngày, từ 8h sáng (giờ Việt Nam)
  const vnDay = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  const vnHour = Number(new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", hour12: false }).slice(0, 2));
  const dailyDue = (old.dailyDay !== vnDay && vnHour >= 8) || !old.gold || !old.fx;
  if (dailyDue) {
    next.dailyDay = vnDay;
    try { next.fx = { ...(await fetchFx()), t: new Date().toISOString() }; }
    catch (e) { console.log("Lỗi tỉ giá:", e.message); }
    try { next.gold = await fetchGold(); }
    catch (e) { console.log("Lỗi vàng:", e.message); }
    console.log("Đã lấy vàng và tỉ giá trong ngày", vnDay);
  } else {
    console.log("Vàng và tỉ giá: đã lấy hôm nay, chờ 8h sáng ngày mai");
  }

  // Lấy giá theo nhóm 10 mã song song, giữa các nhóm nghỉ ngắn để tránh bị chặn
  const BATCH = 10;
  for (let i = 0; i < tickers.length; i += BATCH) {
    const batch = tickers.slice(i, i + BATCH);
    await Promise.all(batch.map(async tk => {
      try {
        next.stocks[tk] = { ...(await fetchStock(tk)), t: new Date().toISOString() };
      } catch (e) {
        console.log("Lỗi mã", tk + ":", e.message);
        if (old.stocks?.[tk]) next.stocks[tk] = old.stocks[tk]; // giữ giá cũ nếu lỗi
      }
    }));
    await new Promise(r => setTimeout(r, 300));
  }
  const got = Object.keys(next.stocks).length;
  console.log("Đã lấy xong", got, "/", tickers.length, "mã.");
  if (tickers.length > 0 && got === 0) {
    console.log("Không lấy được mã nào, giữ nguyên market.json cũ.");
    process.exit(0);
  }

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
