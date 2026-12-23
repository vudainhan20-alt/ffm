# Bổ sung giá cổ phiếu bằng thư viện vnstock cho các mã còn thiếu hoặc đã cũ trong market.json.
# Chạy sau bước lấy giá Node. Mã nào lấy được giá mới sẽ được ghi đè; mã lỗi giữ nguyên.
import datetime
import json
from pathlib import Path

OUT = Path("market.json")
STALE = datetime.timedelta(minutes=30)


def last_close(sym):
    end = datetime.date.today()
    start = end - datetime.timedelta(days=10)
    s, e = start.isoformat(), end.isoformat()
    errs = []
    # Cách 1: API Market (vnstock phiên bản mới)
    try:
        from vnstock import Market
        df = Market().equity.ohlcv(symbol=sym, start=s, end=e)
        return float(df["close"].dropna().iloc[-1]), "Market"
    except Exception as ex:
        errs.append("Market: " + str(ex)[:120])
    # Cách 2: Quote (dự phòng)
    try:
        from vnstock import Quote
        df = Quote(symbol=sym, source="KBS").history(start=s, end=e, interval="1D")
        return float(df["close"].dropna().iloc[-1]), "Quote"
    except Exception as ex:
        errs.append("Quote: " + str(ex)[:120])
    raise RuntimeError(" | ".join(errs))


def parse_time(t):
    return datetime.datetime.fromisoformat(t.replace("Z", "+00:00"))


def main():
    m = json.loads(OUT.read_text(encoding="utf-8"))
    stocks = m.setdefault("stocks", {})
    now = datetime.datetime.now(datetime.timezone.utc)
    ok = fail = skip = 0

    for sym in list(stocks.keys()):
        t = stocks[sym].get("t")
        if t and now - parse_time(t) < STALE:
            skip += 1
            continue
        try:
            c, how = last_close(sym)
            p = round(c * 1000) if c < 1000 else round(c)
            stocks[sym] = {
                "p": p,
                "d": datetime.date.today().strftime("%d/%m/%Y"),
                "t": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "src": "vnstock/" + how,
            }
            ok += 1
            print(sym, "OK", p, how)
        except Exception as ex:
            fail += 1
            print(sym, "lỗi:", str(ex)[:300])

    print(f"vnstock: {ok} thành công, {fail} lỗi, {skip} còn mới")
    if ok:
        m["fetchedAt"] = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
        OUT.write_text(json.dumps(m, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print("Đã ghi market.json.")


if __name__ == "__main__":
    main()
