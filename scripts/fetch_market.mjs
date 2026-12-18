// Lấy tỉ giá bán ra Vietcombank, giá vàng SJC và giá cổ phiếu trong tickers.txt, ghi market.json
// Chạy trên GitHub Actions. Mục nào lỗi thì giữ giá cũ trong market.json.
import { readFile, writeFile } from "node:fs/promises";

const OUT = "market.json";
const URL_VCB = "https://portal.vietcombank.com.vn/UserControls/TVPortal.TyGia/pXML.aspx";
const URL_GOLD = "https://vang.today/api/prices";

const num = s => {
  const v = Number(String(s ?? "").replace(/,/g, ""));
  return Number.isFinite(v) && v > 0 ? v : null;
};
const getJson = async url => {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json();
};
const today = () =>
  new Date().toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });

async function fetchFx() {
  const res = await fetch(URL_VCB, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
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

async function fetchGold() {
  const j = await getJson(URL_GOLD);
  const g = j?.prices?.SJL1L10 || j?.prices?.SJC;
  const buy = num(g?.buy);
  if (!buy || buy < 5e7) throw new Error("không đọc được giá vàng");
  return { p: Math.round(buy / 10), d: today() + " · SJC mua vào" };
}

async function fetchStock(tk) {
  const px = c => (c < 1000 ? c * 1000 : c);
  try {
    const j = await getJson(
      "https://apipubaws.tcbs.com.vn/stock-insight/v1/stock/bars-long-term?ticker=" +
        encodeURIComponent(tk) + "&type=stock&resolution=D&to=" + Math.floor(Date.now() / 1000) + "&countBack=1"
    );
    const a = Number(j?.data?.[j.data.length - 1]?.close);
    if (a > 0) return { p: Math.round(px(a)), d: today() };
  } catch (e) {}
  const j = await getJson(
    "https://finfo-api.vndirect.com.vn/v4/stock_prices?sort=date&q=code:" + encodeURIComponent(tk) + "&size=1"
  );
  const c = Number(j?.data?.[0]?.close ?? j?.data?.[0]?.adClose);
  if (!(c > 0)) throw new Error("không đọc được giá " + tk);
  return { p: Math.round(px(c)), d: today() };
}

async function main() {
  let old = {};
  try { old = JSON.parse(await readFile(OUT, "utf8")); } catch (e) {}

  const tickers = (await readFile("tickers.txt", "utf8").catch(() => ""))
    .split(/\r?\n/).map(t => t.trim().toUpperCase()).filter(t => /^[A-Z0-9]{2,5}$/.test(t));

  const next = { fx: old.fx, gold: old.gold, stocks: { ...(old.stocks || {}) } };

  try { next.fx = await fetchFx(); } catch (e) { console.log("Vietcombank lỗi:", e.message); }
  try { next.gold = await fetchGold(); } catch (e) { console.log("Vàng lỗi:", e.message); }
  const queue = [...tickers];
  const worker = async () => {
    while (queue.length) {
      const tk = queue.shift();
      try { next.stocks[tk] = await fetchStock(tk); } catch (e) { console.log(tk, "lỗi:", e.message); }
    }
  };
  await Promise.all(Array.from({ length: 10 }, worker));
  // Bỏ mã không còn trong danh sách
  Object.keys(next.stocks).forEach(k => { if (!tickers.includes(k)) delete next.stocks[k]; });

  const body = JSON.stringify(next, null, 2);
  const oldBody = JSON.stringify({ ...old, fetchedAt: undefined }, null, 2);
  if (body === oldBody) { console.log("Không có thay đổi."); return; }
  await writeFile(OUT, JSON.stringify({ ...next, fetchedAt: new Date().toISOString() }, null, 2) + "\n");
  console.log("Đã ghi market.json.");
}

main();
