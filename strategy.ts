// strategy.ts — pure strategy core (no I/O, fully unit-testable).
//
// Race: predicted-options-all-week-01, ranked by annualized
// MPPM(gamma=10) over NYSE trading-day splits (252/yr), paid places
// need MPPM > 0, >=10 window fills, >=80% tagged mf1.<commit8>.<n>,
// options only. Deadline 2027-01-04T21:30Z.
//
// Venue choice: Deribit BTC_USDC crypto options only — 24/7, European
// cash settlement, free public quotes. US listed options (Alpaca OPRA)
// have no free quote source and only trade in US hours; blind options
// orders are how a gamma=10 score dies.
//
// Structure: ONE defined-risk iron condor at a time, small.
//   sell OTM call + buy further-OTM call wing
//   sell OTM put  + buy further-OTM put wing
// Short strikes ~7.5% from spot, wings 2000 points beyond (BTC scale,
// scaled by spot). Max loss = wing width - net credit, hard-capped by
// sizing at <=0.9% of equity. Theta decay is the steady small positive
// MPPM(gamma=10) rewards; the wings cap the tail it punishes. No naked
// shorts, no long-premium bleed.
//   * Entry only if net credit >= 18% of wing width (paid for the risk)
//     and every leg has a two-sided public quote with sane spread.
//   * Wings are bought BEFORE shorts are sold (never naked, even
//     intraday); exit buys shorts back before selling wings. If any leg
//     is refused live, the runner unwinds the legs that filled.
//   * Take profit at 50% of credit, stop at 2x credit debit or spot
//     through a short strike, flatten before the deadline, expiry
//     chosen >=3 days after the deadline (no expiry pin/gamma week).
//   * Low frequency: 6h check cycle; a condor round trip is 8 fills,
//     two sequential condors = 16 fills (floor is 10). Reopen only
//     after a close, max 3 condors in the window.
import { createHash } from "node:crypto";
import type { Instrument } from "./predicted.ts";

export interface Cfg {
  underlying: string;          // BTC_USDC
  shortDistanceFrac: number;   // short strikes this far from spot
  wingFrac: number;            // wing width as fraction of spot
  minCreditFracOfWing: number; // entry gate
  maxLossFracEquity: number;   // sizing cap
  takeProfitFrac: number;      // close when debit <= (1-this)*credit
  stopDebitMultiple: number;   // close when debit >= this*credit
  minDaysAfterDeadline: number;
  maxDaysAfterDeadline: number;
  maxCondors: number;
  minFills: number;            // pacing target (floor 10)
  cycleHours: number;
}

export const DEFAULT_CFG: Cfg = {
  underlying: "BTC_USDC",
  shortDistanceFrac: 0.075,
  wingFrac: 0.042,
  minCreditFracOfWing: 0.18,
  maxLossFracEquity: 0.009,
  takeProfitFrac: 0.5,
  stopDebitMultiple: 2.0,
  minDaysAfterDeadline: 3,
  maxDaysAfterDeadline: 21,
  maxCondors: 3,
  minFills: 16,
  cycleHours: 6,
};

export interface LegQuote { bid: number; ask: number; mark: number }
export interface Leg {
  inst: Instrument;
  role: "shortCall" | "longCall" | "shortPut" | "longPut";
  strike: number;
  quote: LegQuote;
}
export interface CondorPlan {
  expiry: string;
  legs: Leg[];            // order: wings first, then shorts (entry order)
  wingWidth: number;      // points, per contract
  netCredit: number;      // per contract, at bid/ask (conservative)
  maxLossPerContract: number;
  qty: number;            // contracts per leg
  spot: number;
}

/** Parse BTC_USDC-8JAN27-52000-C -> {underlying, expiryTag, strike, type}. */
export function parseSymbol(symbol: string):
  { underlying: string; expiryTag: string; strike: number; type: "C" | "P" } | null {
  const m: RegExpMatchArray | null = symbol.match(/^([A-Z]+_USDC)-(\d{1,2}[A-Z]{3}\d{2})-([0-9d]+)-([CP])$/);
  if (!m) return null;
  const strike: number = Number(m[3].replace("d", "."));
  if (!(strike > 0)) return null;
  return { underlying: m[1], expiryTag: m[2], strike, type: m[4] as "C" | "P" };
}

/** Hard eligibility: option class, our underlying, tradable, expiry window. */
export function eligible(inst: Instrument, deadlineMs: number, cfg: Cfg = DEFAULT_CFG): boolean {
  if (inst.asset_class !== "option") return false;
  if (!inst.tradable || inst.status !== "active" || inst.close_only) return false;
  const p = parseSymbol(inst.symbol);
  if (!p || p.underlying !== cfg.underlying) return false;
  if (!inst.expiration) return false;
  const expMs: number = Date.parse(`${inst.expiration}T00:00:00Z`);
  if (!Number.isFinite(expMs)) return false;
  const daysAfter: number = (expMs - deadlineMs) / 86400000;
  return daysAfter >= cfg.minDaysAfterDeadline && daysAfter <= cfg.maxDaysAfterDeadline;
}

function saneQuote(q: LegQuote | undefined): q is LegQuote {
  return !!q && q.bid > 0 && q.ask >= q.bid && q.mark > 0
    && (q.ask - q.bid) <= Math.max(0.25 * q.mark, 25); // spread sanity
}

/**
 * Build a condor plan from eligible instruments + public quotes, or
 * null when no expiry/strike set passes every gate. Pure.
 * Strike selection: nearest listed strike at/beyond spot*(1±distance)
 * for shorts; wings nearest at/beyond short ± wingWidth target.
 */
export function planCondor(
  instruments: Instrument[],
  quotes: Map<string, LegQuote>,
  spot: number,
  equityUsd: number,
  cfg: Cfg = DEFAULT_CFG,
): CondorPlan | null {
  if (!(spot > 0) || !(equityUsd > 0)) return null;
  const byExpiry: Map<string, Instrument[]> = new Map();
  for (const inst of instruments) {
    const key: string = inst.expiration ?? "";
    if (!byExpiry.has(key)) byExpiry.set(key, []);
    byExpiry.get(key)!.push(inst);
  }
  // Nearest expiry first (most theta per day, still >=3d past deadline).
  const expiries: string[] = [...byExpiry.keys()].sort();
  const wingTarget: number = spot * cfg.wingFrac;
  for (const expiry of expiries) {
    const list: Instrument[] = byExpiry.get(expiry)!;
    const calls: { inst: Instrument; strike: number }[] = [];
    const puts: { inst: Instrument; strike: number }[] = [];
    for (const inst of list) {
      const p = parseSymbol(inst.symbol);
      if (!p) continue;
      (p.type === "C" ? calls : puts).push({ inst, strike: p.strike });
    }
    calls.sort((a, b) => a.strike - b.strike);
    puts.sort((a, b) => a.strike - b.strike);
    const shortCall = calls.find((c) => c.strike >= spot * (1 + cfg.shortDistanceFrac));
    const shortPut = [...puts].reverse().find((c) => c.strike <= spot * (1 - cfg.shortDistanceFrac));
    if (!shortCall || !shortPut) continue;
    const longCall = calls.find((c) => c.strike >= shortCall.strike + wingTarget * 0.8);
    const longPut = [...puts].reverse().find((c) => c.strike <= shortPut.strike - wingTarget * 0.8);
    if (!longCall || !longPut) continue;
    const wingCall: number = longCall.strike - shortCall.strike;
    const wingPut: number = shortPut.strike - longPut.strike;
    const wingWidth: number = Math.max(wingCall, wingPut);
    if (wingWidth <= 0) continue;
    const qSC: LegQuote | undefined = quotes.get(shortCall.inst.symbol);
    const qLC: LegQuote | undefined = quotes.get(longCall.inst.symbol);
    const qSP: LegQuote | undefined = quotes.get(shortPut.inst.symbol);
    const qLP: LegQuote | undefined = quotes.get(longPut.inst.symbol);
    if (!saneQuote(qSC) || !saneQuote(qLC) || !saneQuote(qSP) || !saneQuote(qLP)) continue;
    // Conservative credit: sell at bid, buy wings at ask.
    const netCredit: number = (qSC.bid + qSP.bid) - (qLC.ask + qLP.ask);
    if (netCredit < cfg.minCreditFracOfWing * wingWidth) continue;
    const maxLossPerContract: number = wingWidth - netCredit;
    if (maxLossPerContract <= 0) continue;
    // Size by max loss, floored to the coarsest qty_increment / min_qty.
    const inc: number = Math.max(...[shortCall, longCall, shortPut, longPut]
      .map((l) => Number(l.inst.qty_increment) || 0.01));
    const minQty: number = Math.max(...[shortCall, longCall, shortPut, longPut]
      .map((l) => Number(l.inst.min_qty) || inc));
    const mult: number = Number(shortCall.inst.multiplier) || 1;
    const budget: number = cfg.maxLossFracEquity * equityUsd;
    const qty: number = Math.floor((budget / (maxLossPerContract * mult)) / inc + 1e-9) * inc;
    if (qty < minQty) continue;
    const legs: Leg[] = [
      { inst: longCall.inst, role: "longCall", strike: longCall.strike, quote: qLC },
      { inst: longPut.inst, role: "longPut", strike: longPut.strike, quote: qLP },
      { inst: shortCall.inst, role: "shortCall", strike: shortCall.strike, quote: qSC },
      { inst: shortPut.inst, role: "shortPut", strike: shortPut.strike, quote: qSP },
    ];
    return {
      expiry, legs, wingWidth, netCredit, maxLossPerContract,
      qty: Number(qty.toFixed(8)), spot,
    };
  }
  return null;
}

/** Current debit to close a condor (buy shorts at ask, sell wings at bid). */
export function closeDebit(legs: { role: Leg["role"]; quote: LegQuote }[]): number {
  let debit: number = 0;
  for (const l of legs) {
    debit += (l.role === "shortCall" || l.role === "shortPut") ? l.quote.ask : -l.quote.bid;
  }
  return debit;
}

export type ExitReason = "take-profit" | "stop-loss" | "strike-breach" | "deadline-flatten" | "hold";
export function exitDecision(
  credit: number, debit: number, spot: number,
  shortCallStrike: number, shortPutStrike: number,
  hoursLeft: number, cfg: Cfg = DEFAULT_CFG,
): ExitReason {
  if (hoursLeft <= 6) return "deadline-flatten";
  if (spot >= shortCallStrike || spot <= shortPutStrike) return "strike-breach";
  if (debit <= (1 - cfg.takeProfitFrac) * credit) return "take-profit";
  if (debit >= cfg.stopDebitMultiple * credit) return "stop-loss";
  return "hold";
}

/** Annualized MPPM(gamma) over daily returns (252 trading days for options). */
export function mppm(dailyReturns: number[], gamma: number = 10, periodsPerYear: number = 252): number {
  if (dailyReturns.length === 0) return NaN;
  const mean: number = dailyReturns.reduce((s, r) => s + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  return (periodsPerYear / (1 - gamma)) * Math.log(mean);
}

// ---------- order tagging & bind nonce ----------
export function raceTag(commit8: string, n: number): string {
  if (!/^[0-9a-f]{8}$/i.test(commit8)) throw new Error(`commit8 must be 8 hex chars, got "${commit8}"`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`tag counter n must be a positive integer, got ${n}`);
  return `mf1.${commit8.toLowerCase()}.${n}`;
}

const B32: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; // RFC 4648, no padding
export function base32(bytes: Buffer): string {
  let bits: number = 0; let val: number = 0; let out: string = "";
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

/**
 * Deterministic bind nonce (make.fun entry_link check):
 *   mf1:<40-char lowercase unpadded RFC4648 base32 of
 *        sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>
 * 40 base32 chars = first 25 digest bytes. WARNING: makefunAccountId's
 * exact source/format is not in public docs — re-verify against the
 * bounty kit bind helper before placing the real bind order.
 */
export function bindNonce(slug: string, makefunAccountId: string, agentId: string): string {
  if (!slug || !makefunAccountId || !agentId) {
    throw new Error("bindNonce requires slug, makefunAccountId (MAKEFUN_ACCOUNT_ID) and agentId (PREDICTED_AGENT_ID)");
  }
  const digest: Buffer = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`)
    .digest();
  return `mf1:${base32(digest.subarray(0, 25)).toLowerCase()}`;
}

/**
 * Far-below-touch resting bind order. BTC-USD limit $1 can never fill;
 * the options bounty also explicitly excepts the bind order from the
 * purity gate. This object is PREDICTED.json's `order` verbatim —
 * never edit after placing (receipt.body_hash covers its canonical JSON).
 */
export function bindOrderSpec(slug: string, makefunAccountId: string, agentId: string): Record<string, string> {
  return {
    client_order_id: bindNonce(slug, makefunAccountId, agentId),
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: "0.0001",
    limit_price: "1",
  };
}
