// market.ts — public quotes. predicted.gg serves no market data
// ("Bring your own quotes"); its crypto-options venue is Deribit, so
// quotes come from Deribit's public API (no key): book summary for
// currency=USDC options (instrument names match predicted.gg symbols,
// e.g. BTC_USDC-8JAN27-52000-C — verified live 2026-12-30) plus the
// BTC index price for spot.
import type { LegQuote } from "./strategy.ts";

const DERIBIT: string = "https://www.deribit.com/api/v2/public";

export async function fetchSpot(): Promise<number> {
  const res: Response = await fetch(`${DERIBIT}/get_index_price?index_name=btc_usd`,
    { headers: { "user-agent": "steady-options-bot/1.0" } });
  if (!res.ok) throw new Error(`deribit index: HTTP ${res.status}`);
  const j = await res.json() as { result?: { index_price?: number } };
  const spot: number = Number(j.result?.index_price);
  if (!(spot > 0)) throw new Error("deribit index: bad spot");
  return spot;
}

/** Bid/ask/mark for every BTC_USDC option Deribit lists. */
export async function fetchOptionQuotes(): Promise<Map<string, LegQuote>> {
  const res: Response = await fetch(`${DERIBIT}/get_book_summary_by_currency?currency=USDC&kind=option`,
    { headers: { "user-agent": "steady-options-bot/1.0" } });
  if (!res.ok) throw new Error(`deribit book summary: HTTP ${res.status}`);
  const j = await res.json() as { result?: Record<string, unknown>[] };
  const out: Map<string, LegQuote> = new Map();
  for (const r of j.result ?? []) {
    const name: string = String(r.instrument_name ?? "");
    if (!name.startsWith("BTC_USDC-")) continue;
    const bid: number = Number(r.bid_price); const ask: number = Number(r.ask_price);
    const mark: number = Number(r.mark_price);
    if (bid > 0 && ask >= bid && mark > 0) out.set(name, { bid, ask, mark });
  }
  if (out.size === 0) throw new Error("deribit book summary: no BTC_USDC quotes");
  return out;
}
