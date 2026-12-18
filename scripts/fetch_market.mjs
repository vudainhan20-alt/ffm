// Lấy tỉ giá thu mua ngoại tệ (ưu tiên chuyển khoản/tiền mặt Vietcombank), giá vàng SJC và giá cổ phiếu trong tickers.txt, ghi market.json
// Chạy trên GitHub Actions. Mục nào lỗi thì giữ giá cũ trong market.json; nếu lỗi hàng loạt thì báo exit code 1 để workflow không báo xanh giả.
import { readFile, writeFile } from "node:fs/promises";

const OUT = "market.json";
const URL_VCB = "https://portal.vietcombank.com.vn/UserControls/TVPortal.TyGia/pXML.aspx";
const URL_GOLD = "https://vang.today/api/prices";
const TIMEOUT_MS = 12000;
const CONCURRENCY = 4;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = s => {
  const v = Number(String(s ?? "").replace(/,/g, ""));
  return Number.isFinite(v) && v > 0 ? v : null;
};

async function fetchWithRetry(url, retries = 1) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "Accept": "application/json, text/plain, */*"
        },
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res;
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(500 * (i + 1));
    }
  }
  throw lastErr;
}

const getJson = async url => (await fetchWithRetry(url, 1)).json();
const today = () =>
  new Date().toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });

// Ưu tiên tỉ giá thu mua chuyển khoản (Transfer), nếu không có thì lấy mua tiền mặt (Buy)
async function fetchFxVcb() {
  const res = await fetchWithRetry(URL_VCB, 1);
  const text = await res.text();
  const updated = (text.match(/<DateTime>([^<]*)<\/DateTime>/) || [])[1] || "";
  const rates = {};
  for (const m of text.matchAll(/<Exrate\b([^>]*)\/?>/g)) {
    const attr = name => (m[1].match(new RegExp(name + '="([^"]*)"')) || [])[1];
    const code = attr("CurrencyCode");
    const buy = num(attr("Buy"));
    const transfer = num(attr("Transfer"));
    const buyRate = transfer ?? buy;
    if (code && buyRate) {
      rates[code] = {
        buy: buyRate,
        cashBuy: buy,
        transferBuy: transfer,
        sell: num(attr("Sell")),
        side: transfer ? "transfer_buy" : "cash_buy"
      };
    }
  }
  if (!Object.keys(rates).length) throw new Error("không đọc được bảng tỉ giá VCB");
  return { source: "Vietcombank (thu mua)", updated, rates };
}

// Nguồn dự phòng tỉ giá thu mua (USD/VND & các ngoại tệ phổ biến qua exchangerate-api)
async function fetchFxFallback() {
  const j = await getJson("https://open.er-api.com/v6/latest/USD");
  const usdVnd = num(j?.rates?.VND);
  if (!usdVnd) throw new Error("không đọc được tỉ giá dự phòng");
  // Chiết khấu nhẹ ~0.4% để sát mặt bằng thu mua ngân hàng hơn tỉ giá tham chiếu mid-market
  const buyUsd = Math.round(usdVnd * 0.996);
  const rates = { USD: { buy: buyUsd, sell: Math.round(usdVnd * 1.004), side: "mid_est_buy" } };
  for (const [code, r] of Object.entries(j.rates || {})) {
    const rateNum = Number(r);
    if (code !== "USD" && /^[A-Z]{3}$/.test(code) && Number.isFinite(rateNum) && rateNum > 0) {
      rates[code] = { buy: Math.round((buyUsd / rateNum) * 100) / 100, side: "mid_est_buy" };
    }
  }
  return { source: "OpenERApi (thu mua ước tính)", updated: j.time_last_update_utc || today(), rates };
}

async function fetchFx() {
  const providers = [
    { name: "VCB", fn: fetchFxVcb },
    { name: "OpenERApi", fn: fetchFxFallback }
  ];
  let mergedRates = {};
  let chosenSource = "";
  let chosenUpdated = "";
  const errors = [];

  for (const p of providers) {
    try {
      const fx = await p.fn();
      if (!chosenSource) {
        chosenSource = fx.source;
        chosenUpdated = fx.updated;
      }
      mergedRates = { ...fx.rates, ...mergedRates };
      if (Object.keys(mergedRates).length >= 5) break;
    } catch (e) {
      errors.push(`${p.name}: ${e.message}`);
    }
  }

  if (!Object.keys(mergedRates).length) {
    throw new Error(errors.join(" | ") || "lỗi lấy tỉ giá");
  }
  return { source: chosenSource, updated: chosenUpdated, rates: mergedRates };
}

async function fetchGoldVangToday() {
  const j = await getJson(URL_GOLD);
  const g = j?.prices?.SJL1L10 || j?.prices?.SJC;
  const buy = num(g?.buy);
  if (!buy || buy < 5e7) throw new Error("không đọc được giá vàng vang.today");
  return { p: Math.round(buy / 10), d: today() + " · SJC mua vào (vang.today)" };
}

async function fetchGoldBtnc() {
  const j = await getJson("https://btmc.vn/api/getprice");
  const list = Array.isArray(j?.DataList?.Data) ? j.DataList.Data : [];
  const sjc = list.find(x => /sjc|nhẫn tròn trơn|vàng miếng/i.test(String(x?.["@n"] || x?.name || "")));
  const rawBuy = sjc?.["@pb"] ?? sjc?.buy ?? "";
  const cleaned = Number(String(rawBuy).replace(/[^\d.]/g, ""));
  if (!(cleaned > 0)) throw new Error("không đọc được giá vàng BTMC");
  const perChi = cleaned > 5e7 ? Math.round(cleaned / 10) : Math.round(cleaned);
  return { p: perChi, d: today() + " · mua vào (BTMC)" };
}

async function fetchGold() {
  const sources = [
    { name: "vang.today", fn: fetchGoldVangToday },
    { name: "BTMC", fn: fetchGoldBtnc }
  ];
  let lastErr;
  for (const s of sources) {
    try {
      return await s.fn();
    } catch (e) {
      lastErr = e;
      console.log(`Nguồn vàng ${s.name} lỗi:`, e.message);
    }
  }
  throw lastErr || new Error("lỗi lấy giá vàng");
}

const pxNorm = c => (c < 1000 ? c * 1000 : c);

async function stockFromTcbs(tk) {
  const j = await getJson(
    "https://apipubaws.tcbs.com.vn/stock-insight/v1/stock/bars-long-term?ticker=" +
      encodeURIComponent(tk) + "&type=stock&resolution=D&to=" + Math.floor(Date.now() / 1000) + "&countBack=1"
  );
  const a = Number(j?.data?.[j.data.length - 1]?.close);
  if (!(a > 0)) throw new Error("TCBS rỗng");
  return { p: Math.round(pxNorm(a)), d: today(), src: "TCBS" };
}

async function stockFromVndirect(tk) {
  const j = await getJson(
    "https://finfo-api.vndirect.com.vn/v4/stock_prices?sort=date&q=code:" + encodeURIComponent(tk) + "&size=1"
  );
  const d = j?.data?.[0];
  const c = Number(d?.close ?? d?.adClose);
  if (!(c > 0)) throw new Error("VNDirect rỗng");
  return { p: Math.round(pxNorm(c)), d: today(), src: "VNDirect" };
}

async function stockFromSsi(tk) {
  const j = await getJson(
    "https://iboard-query.ssi.com.vn/stock/" + encodeURIComponent(tk)
  );
  const m = Number(j?.data?.matchedPrice ?? j?.data?.closePrice ?? j?.data?.refPrice);
  if (!(m > 0)) throw new Error("SSI rỗng");
  return { p: Math.round(pxNorm(m)), d: today(), src: "SSI" };
}

async function stockFromCafef(tk) {
  const j = await getJson(
    "https://cafef.vn/du-lieu/Ajax/PageNew/DataHistory/PriceHistory.ashx?Symbol=" +
      encodeURIComponent(tk) + "&StartDate=&EndDate=&PageIndex=1&PageSize=1"
  );
  const row = j?.Data?.Data?.[0];
  const closeVal = Number(String(row?.GiaDongCua ?? row?.GiaDieuChinh ?? "").replace(/,/g, ""));
  if (!(closeVal > 0)) throw new Error("CafeF rỗng");
  return { p: Math.round(pxNorm(closeVal)), d: today(), src: "CafeF" };
}

const STOCK_SOURCES = [stockFromTcbs, stockFromVndirect, stockFromSsi, stockFromCafef];

async function fetchStock(tk, oldPriceObj) {
  const errs = [];
  for (const fn of STOCK_SOURCES) {
    try {
      const res = await fn(tk);
      if (oldPriceObj?.p > 0) {
        const ratio = res.p / oldPriceObj.p;
        if (ratio > 1.25 || ratio < 0.75) {
          errs.push(`${res.src} lệch bất thường (${res.p} vs ${oldPriceObj.p})`);
          continue;
        }
      }
      return res;
    } catch (e) {
      errs.push(e.message);
    }
  }
  throw new Error(errs.join(" / ") || "không đọc được giá " + tk);
}

async function main() {
  let old = {};
  try { old = JSON.parse(await readFile(OUT, "utf8")); } catch (e) {}

  const tickers = (await readFile("tickers.txt", "utf8").catch(() => ""))
    .split(/\r?\n/).map(t => t.trim().toUpperCase()).filter(t => /^[A-Z0-9]{2,5}$/.test(t));

  const next = { fx: old.fx, gold: old.gold, stocks: { ...(old.stocks || {}) } };

  let fxOk = false;
  let goldOk = false;
  let stockOkCount = 0;

  try {
    next.fx = await fetchFx();
    fxOk = true;
    console.log("Tỉ giá thu mua OK:", next.fx.source);
  } catch (e) {
    console.log("Tỉ giá lỗi, giữ giá cũ:", e.message);
  }

  try {
    next.gold = await fetchGold();
    goldOk = true;
    console.log("Vàng OK:", next.gold.d, next.gold.p);
  } catch (e) {
    console.log("Vàng lỗi, giữ giá cũ:", e.message);
  }

  const queue = [...tickers];
  const worker = async () => {
    while (queue.length) {
      const tk = queue.shift();
      try {
        const prevObj = next.stocks[tk];
        next.stocks[tk] = await fetchStock(tk, prevObj);
        stockOkCount++;
        console.log(`${tk}: ${next.stocks[tk].p} (${next.stocks[tk].src})`);
      } catch (e) {
        console.log(`${tk} lỗi, giữ giá cũ:`, e.message);
      }
      await sleep(150);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, queue.length)) }, worker));

  Object.keys(next.stocks).forEach(k => { if (!tickers.includes(k)) delete next.stocks[k]; });

  // Nếu toàn bộ nguồn/mã đều thất bại (0 mục thành công), thoát mã lỗi 1 để GitHub Actions báo đỏ thay vì tích xanh giả
  if (!fxOk && !goldOk && stockOkCount === 0) {
    console.error("Thất bại toàn bộ nguồn lấy giá (tỉ giá, vàng, cổ phiếu đều lỗi).");
    process.exit(1);
  }

  const { fetchedAt: _oldAt, ...oldClean } = old;
  const body = JSON.stringify(next, null, 2);
  const oldBody = JSON.stringify(oldClean, null, 2);
  if (body === oldBody) { console.log("Không có thay đổi."); return; }
  await writeFile(OUT, JSON.stringify
