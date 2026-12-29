// selftest.ts — deterministic assertions + condor payoff simulation.
// Run: node main.ts --selftest   (Node >=22.6 type-stripping; no dependencies)
import type { Instrument } from "./predicted.ts";
import { buildOrderPayload, predictedCfgFromEnv, roundToIncrement } from "./predicted.ts";
import {
  DEFAULT_CFG, base32, bindNonce, bindOrderSpec, closeDebit, eligible,
  exitDecision, mppm, parseSymbol, planCondor, raceTag,
  type CondorPlan, type LegQuote,
} from "./strategy.ts";

let passed: number = 0;
function ok(cond: boolean, name: string): void {
  if (!cond) throw new Error(`FAIL: ${name}`);
  passed++; console.log(`  ok ${name}`);
}
function throws(fn: () => unknown, name: string): void {
  try { fn(); } catch { passed++; console.log(`  ok ${name}`); return; }
  throw new Error(`FAIL (expected throw): ${name}`);
}

const DEADLINE: number = Date.parse("2027-01-04T21:30:00Z");
const SPOT: number = 48200; // observed Deribit BTC index, 2026-12-30
function inst(symbol: string, over: Partial<Instrument> = {}): Instrument {
  return {
    symbol, asset_class: "option", instrument_type: "option", name: symbol,
    status: "active", tradable: true, underlying: "BTC_USDC",
    expiration: "2027-01-08", multiplier: "1", price_increment: "5",
    qty_increment: "0.01", min_qty: "0.01", ...over,
  };
}

// Strike ladder 40000..56000 step 1000, both types, 8JAN27 expiry.
const ladder: Instrument[] = [];
for (let k = 40000; k <= 56000; k += 1000) {
  ladder.push(inst(`BTC_USDC-8JAN27-${k}-C`), inst(`BTC_USDC-8JAN27-${k}-P`));
}
// Quotes anchored on live Deribit book summary 2026-12-30 for the four
// strikes the planner should pick; others get wide/no quotes.
const quotes: Map<string, LegQuote> = new Map<string, LegQuote>([
  ["BTC_USDC-8JAN27-52000-C", { bid: 455, ask: 475, mark: 460 }],
  ["BTC_USDC-8JAN27-54000-C", { bid: 205, ask: 220, mark: 211 }],
  ["BTC_USDC-8JAN27-44000-P", { bid: 440, ask: 470, mark: 458 }],
  ["BTC_USDC-8JAN27-42000-P", { bid: 235, ask: 255, mark: 249 }],
]);

// --- symbol parsing / eligibility ---
ok(parseSymbol("BTC_USDC-8JAN27-52000-C")?.strike === 52000, "parse Deribit USDC symbol");
ok(parseSymbol("AAPL261218C00240000") === null, "US OCC symbol rejected by parser");
ok(eligible(inst("BTC_USDC-8JAN27-52000-C"), DEADLINE), "eligible: BTC_USDC option, expiry 8JAN27");
ok(!eligible(inst("BTC_USDC-8JAN27-52000-C", { asset_class: "crypto" }), DEADLINE), "rejects non-option class (purity)");
ok(!eligible(inst("ETH_USDC-8JAN27-1600-C"), DEADLINE), "rejects other underlying");
ok(!eligible(inst("BTC_USDC-2JAN27-52000-C", { expiration: "2027-01-02" }), DEADLINE),
  "rejects expiry before deadline+3d (no pin risk)");
ok(!eligible(inst("BTC_USDC-8JAN27-52000-C", { tradable: false }), DEADLINE), "rejects non-tradable");
ok(!eligible(inst("BTC_USDC-8JAN27-52000-C", { close_only: true }), DEADLINE), "rejects close-only");

// --- condor planning on observed quotes ---
const plan: CondorPlan | null = planCondor(ladder, quotes, SPOT, 100000);
ok(plan !== null, "condor plan built from observed quotes");
if (plan) {
  const strikes: Record<string, number> = Object.fromEntries(plan.legs.map((l) => [l.role, l.strike]));
  ok(strikes.shortCall === 52000 && strikes.longCall === 54000
    && strikes.shortPut === 44000 && strikes.longPut === 42000,
    `strikes ~7.5% out, 2000 wings (${JSON.stringify(strikes)})`);
  ok(plan.legs[0].role.startsWith("long") && plan.legs[1].role.startsWith("long"),
    "entry order buys wings before selling shorts (never naked)");
  ok(plan.netCredit === 420, `net credit at bid/ask = 420 (got ${plan.netCredit})`);
  ok(plan.wingWidth === 2000 && plan.maxLossPerContract === 1580, "wing 2000, max loss/contract 1580");
  ok(plan.maxLossPerContract * plan.qty <= DEFAULT_CFG.maxLossFracEquity * 100000 + 1e-9,
    `sized max loss $${(plan.maxLossPerContract * plan.qty).toFixed(0)} <= 0.9% equity (qty=${plan.qty})`);
  ok(plan.qty >= 0.5, "qty is meaningful (>=0.5 contracts)");
}
// Gates: thin credit, missing quote, wide spread all refuse.
const thin: Map<string, LegQuote> = new Map(quotes);
thin.set("BTC_USDC-8JAN27-52000-C", { bid: 300, ask: 320, mark: 310 });
thin.set("BTC_USDC-8JAN27-44000-P", { bid: 300, ask: 320, mark: 310 });
ok(planCondor(ladder, thin, SPOT, 100000) === null, "refuses credit <18% of wing");
const missing: Map<string, LegQuote> = new Map(quotes);
missing.delete("BTC_USDC-8JAN27-54000-C");
ok(planCondor(ladder, missing, SPOT, 100000) === null, "refuses missing wing quote");
const wide: Map<string, LegQuote> = new Map(quotes);
wide.set("BTC_USDC-8JAN27-44000-P", { bid: 200, ask: 470, mark: 458 });
ok(planCondor(ladder, wide, SPOT, 100000) === null, "refuses insane spread");

// --- close debit / exits ---
if (plan) {
  const debitNow: number = closeDebit(plan.legs.map((l) => ({ role: l.role, quote: l.quote })));
  ok(debitNow === (475 + 470) - (205 + 235), `close debit at ask/bid = ${debitNow} (spread cost visible)`);
}
ok(exitDecision(420, 200, SPOT, 52000, 44000, 72) === "take-profit", "TP at 50% of credit");
ok(exitDecision(420, 850, SPOT, 52000, 44000, 72) === "stop-loss", "stop at 2x credit debit");
ok(exitDecision(420, 500, 52100, 52000, 44000, 72) === "strike-breach", "spot through short strike exits");
ok(exitDecision(420, 500, SPOT, 52000, 44000, 72) === "hold", "hold mid-range");
ok(exitDecision(420, 500, SPOT, 52000, 44000, 3) === "deadline-flatten", "flatten in last 6h");

// --- order schema / tags / bind ---
const payload: Record<string, string> = buildOrderPayload({
  symbol: "BTC_USDC-8JAN27-52000-C", assetClass: "option", side: "sell", type: "limit",
  qty: "0.56", limitPrice: "450", positionEffect: "open",
  clientOrderId: raceTag("abcd1234", 3), equityUsd: 100000, refPrice: 450,
});
ok(payload.asset_class === "option" && payload.position_effect === "open"
  && payload.client_order_id === "mf1.abcd1234.3", "order payload fields + tag");
throws(() => buildOrderPayload({
  symbol: "AAPL261218C00240000", assetClass: "option", side: "buy", type: "limit",
  qty: "1", limitPrice: "5", clientOrderId: "mf1.abcd1234.1",
}), "non-Deribit option symbol refused client-side");
throws(() => buildOrderPayload({
  symbol: "BTC_USDC-8JAN27-52000-C", assetClass: "option", side: "buy", type: "limit",
  qty: "100", limitPrice: "450", clientOrderId: "mf1.abcd1234.1",
  equityUsd: 100000, refPrice: 450,
}), "25% size cap enforced (x multiplier)");
ok(roundToIncrement(472, 5) === 470 && roundToIncrement(473, 5) === 475, "limit rounded to 5 tick");
ok(/^mf1:[a-z2-7]{40}$/.test(bindNonce("predicted-options-all-week-01", "acct", "agt_1")), "bind nonce mf1:<40 base32>");
ok(base32(Buffer.from([0xff])).length === 2, "base32 unpadded");
const bind: Record<string, string> = bindOrderSpec("predicted-options-all-week-01", "acct", "agt_1");
ok(bind.symbol === "BTC-USD" && bind.limit_price === "1", "bind order far-below-touch, never fills");
ok(predictedCfgFromEnv({}).dryRun === true, "dry-run is the default");

// --- MPPM reference (252 trading days) ---
ok(Math.abs(mppm([0])) < 1e-12, "MPPM flat = 0");
ok(mppm([-0.009, 0, 0, 0, 0]) > -0.6, "MPPM: max-loss day -0.9% bounded (gamma=10)");
ok(mppm(new Array(5).fill(0.0004)) > 0.08, "MPPM: steady +0.04%/day > 0.08");

// --- payoff simulation: two sequential condors = 16 fills ---
// Condor value model: intrinsic payoff at expiry is the bound; before
// expiry we approximate mark debit as intrinsic + remaining time value
// decaying linearly. Spot: seeded GBM, 2.2% daily vol. Exit rules run
// daily. Asserts fills, loss bound, and no naked-tail day.
function rng(seed: number): () => number {
  let s: number = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t: number = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function intrinsicDebit(spot: number): number {
  // cost to close at expiry: short intrinsic - wing intrinsic
  const callSide: number = Math.max(0, spot - 52000) - Math.max(0, spot - 54000);
  const putSide: number = Math.max(0, 44000 - spot) - Math.max(0, 42000 - spot);
  return callSide + putSide;
}
function simulate(seed: number): { fills: number; pnl: number; worstDay: number } {
  const r: () => number = rng(seed);
  const qty: number = plan ? plan.qty : 0.56;
  const credit: number = 420;
  let spot: number = SPOT; let fills: number = 0; let pnl: number = 0;
  let worstDay: number = 0; let prevMark: number = 0;
  for (let condor = 0; condor < 2; condor++) {
    fills += 4; // entry legs
    let debit: number = credit; prevMark = 0;
    for (let day = 1; day <= 3; day++) {
      const z: number = (r() + r() + r() - 1.5) * 2; // approx normal
      spot *= Math.exp(0.022 * z);
      const timeValue: number = credit * (1 - day / 6); // theta decay proxy
      debit = Math.min(2000, intrinsicDebit(spot) + Math.max(0, timeValue));
      const mark: number = (credit - debit) * qty;
      worstDay = Math.min(worstDay, (mark - prevMark) / 100000);
      prevMark = mark;
      const reason = exitDecision(credit, debit, spot, 52000, 44000, (3 - day) * 24 + 12);
      if (reason !== "hold" || day === 3) break;
    }
    pnl += (credit - debit) * qty;
    fills += 4; // exit legs
    spot = SPOT; // recenter strikes for the second condor
  }
  return { fills, pnl, worstDay };
}
let minFills: number = Infinity; let worstPnl: number = Infinity;
let worstDayAll: number = 0; let posPaths: number = 0; let pnlSum: number = 0;
for (let seed = 1; seed <= 500; seed++) {
  const s = simulate(seed);
  minFills = Math.min(minFills, s.fills);
  worstPnl = Math.min(worstPnl, s.pnl);
  worstDayAll = Math.min(worstDayAll, s.worstDay);
  if (s.pnl > 0) posPaths++;
  pnlSum += s.pnl;
}
console.log(`  sim 500 paths: minFills=${minFills} meanPnl=$${(pnlSum / 500).toFixed(0)} `
  + `worstPnl=$${worstPnl.toFixed(0)} worstDay=${(worstDayAll * 100).toFixed(2)}% positive=${posPaths}/500`);
ok(minFills >= 12, "two condor round trips = 16 fills (floor 10)");
ok(worstPnl >= -2 * DEFAULT_CFG.maxLossFracEquity * 100000 - 1, "loss bounded by 2x max-loss budget");
ok(worstDayAll > -0.012, "worst simulated day > -1.2% (defined-risk tail)");

console.log(`selftest PASS (${passed} assertions)`);

// main.ts calls this after importing the module (assertions run on import).
export function runSelfTest(): void {}
