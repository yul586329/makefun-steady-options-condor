// runner.ts — one check cycle per 6h. Dry-run by default; live only
// with PREDICTED_DRY_RUN=0 + PREDICTED_API_KEY + GIT_COMMIT set.
// Every race order is tagged mf1.<commit8>.<n> (100% tagged target).
// Only instruments from GET /v1/instruments?asset_class=option passing
// strategy.eligible() are ever ordered — purity by construction.
//
// Legging safety: entry buys wings first, then sells shorts (never
// naked); exit buys shorts back first, then sells wings. If a live leg
// order is refused mid-sequence, already-filled legs of that sequence
// are unwound immediately (reverse orders) so the account is never
// left with a naked short or a stranded wing by accident.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fetchOptionQuotes, fetchSpot } from "./market.ts";
import {
  fetchOptionInstruments, placeOrder, predictedCfgFromEnv,
  roundToIncrement, toDecimalString, type Instrument,
} from "./predicted.ts";
import {
  DEFAULT_CFG, closeDebit, eligible, exitDecision, planCondor, raceTag,
  type CondorPlan, type Leg, type LegQuote,
} from "./strategy.ts";

export const SLUG: string = "predicted-options-all-week-01";
const DEADLINE_MS: number = Date.parse(process.env.RACE_END_UTC ?? "2027-01-04T21:30:00Z");
const EQUITY_USD: number = Number(process.env.EQUITY_USD ?? 100000);
const COMMIT8: string = (process.env.GIT_COMMIT ?? "").slice(0, 8);
const STATE_PATH: string = process.env.STATE_PATH ?? "./state.json";

interface OpenCondor {
  expiry: string; qty: number; credit: number; wingWidth: number;
  legs: { symbol: string; role: Leg["role"]; strike: number }[];
  openedMs: number;
}
interface State { tagCounter: number; fills: number; condorsOpened: number; open: OpenCondor | null }

function loadState(): State {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
  return { tagCounter: 0, fills: 0, condorsOpened: 0, open: null };
}
function saveState(s: State): void { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

interface LegOrder { inst: Instrument; side: "buy" | "sell"; effect: "open" | "close"; limit: number; qty: number }

/** One cycle. Returns orders sent (or dry-run printed). */
export async function runOnce(now: Date = new Date()): Promise<number> {
  if (!/^[0-9a-f]{8}$/i.test(COMMIT8)) {
    throw new Error("GIT_COMMIT env must be the real pushed commit (first 8 hex used in mf1.<commit8>.<n> tags).");
  }
  const cfg = DEFAULT_CFG;
  const pcfg = predictedCfgFromEnv();
  const st: State = loadState();
  const hoursLeft: number = (DEADLINE_MS - now.getTime()) / 3600000;
  if (hoursLeft <= 0) { console.log("race over"); return 0; }

  // Instruments first (needs agent key even in dry-run: no key, no list,
  // no orders — that refusal is intentional, see predicted.ts header).
  const instruments: Instrument[] = await fetchOptionInstruments(pcfg, cfg.underlying);
  const universe: Instrument[] = instruments.filter((i) => eligible(i, DEADLINE_MS, cfg));
  const bySymbol: Map<string, Instrument> = new Map(instruments.map((i) => [i.symbol, i]));
  const [spot, quotes] = await Promise.all([fetchSpot(), fetchOptionQuotes()]);
  console.log(`[${now.toISOString()}] spot=${spot.toFixed(0)} instruments=${instruments.length} `
    + `eligible=${universe.length} quotes=${quotes.size} fills=${st.fills} `
    + `open=${st.open ? st.open.expiry : "none"} hoursLeft=${hoursLeft.toFixed(1)}`);

  let sent: number = 0;
  const sendLeg = async (o: LegOrder): Promise<void> => {
    st.tagCounter += 1;
    await placeOrder({
      symbol: o.inst.symbol, assetClass: "option", side: o.side, type: "limit",
      qty: toDecimalString(o.qty), limitPrice: toDecimalString(o.limit),
      positionEffect: o.effect, timeInForce: "gtc",
      clientOrderId: raceTag(COMMIT8, st.tagCounter),
      equityUsd: EQUITY_USD, refPrice: o.limit,
      multiplier: Number(o.inst.multiplier) || 1,
    }, pcfg);
    sent += 1;
    if (!pcfg.dryRun) st.fills += 1; // count only real sends; reconcile vs window API
  };

  // Marketable limit: 1 tick through the public touch, price-protected.
  const limitFor = (inst: Instrument, side: "buy" | "sell", q: LegQuote): number => {
    const inc: number = Number(inst.price_increment) || 5;
    return roundToIncrement(side === "buy" ? q.ask + inc : Math.max(inc, q.bid - inc), inc);
  };

  // Execute a leg sequence; on live refusal, unwind filled legs in reverse.
  const execute = async (orders: LegOrder[], label: string): Promise<boolean> => {
    const done: LegOrder[] = [];
    try {
      for (const o of orders) { await sendLeg(o); done.push(o); }
      console.log(`  ${label}: ${orders.length} legs sent`);
      return true;
    } catch (e: unknown) {
      console.error(`  ${label} failed after ${done.length}/${orders.length} legs:`,
        e instanceof Error ? e.message : String(e));
      for (const o of [...done].reverse()) {
        const q: LegQuote | undefined = quotes.get(o.inst.symbol);
        if (!q) continue;
        try {
          await sendLeg({
            inst: o.inst, side: o.side === "buy" ? "sell" : "buy",
            effect: "close", qty: o.qty,
            limit: limitFor(o.inst, o.side === "buy" ? "sell" : "buy", q),
          });
          console.log(`  unwound ${o.inst.symbol}`);
        } catch (e2: unknown) {
          console.error(`  UNWIND FAILED ${o.inst.symbol} — manual check needed:`,
            e2 instanceof Error ? e2.message : String(e2));
        }
      }
      return false;
    }
  };

  if (st.open) {
    // Manage the open condor: TP / stop / breach / deadline flatten.
    const open: OpenCondor = st.open;
    const legQuotes: { role: Leg["role"]; quote: LegQuote }[] = [];
    let quotesOk: boolean = true;
    for (const l of open.legs) {
      const q: LegQuote | undefined = quotes.get(l.symbol);
      if (!q) { quotesOk = false; break; }
      legQuotes.push({ role: l.role, quote: q });
    }
    const shortCall: number = open.legs.find((l) => l.role === "shortCall")!.strike;
    const shortPut: number = open.legs.find((l) => l.role === "shortPut")!.strike;
    const debit: number = quotesOk ? closeDebit(legQuotes) : NaN;
    const reason = quotesOk
      ? exitDecision(open.credit, debit, spot, shortCall, shortPut, hoursLeft, cfg)
      : (hoursLeft <= 6 ? "deadline-flatten" : "hold");
    console.log(`  open condor credit=${open.credit.toFixed(0)} debit=${quotesOk ? debit.toFixed(0) : "?"} decision=${reason}`);
    if (reason !== "hold") {
      // Buy shorts back first, then sell wings.
      const ordered = [...open.legs].sort((a, b) =>
        (a.role.startsWith("short") ? 0 : 1) - (b.role.startsWith("short") ? 0 : 1));
      const orders: LegOrder[] = [];
      for (const l of ordered) {
        const inst: Instrument | undefined = bySymbol.get(l.symbol);
        const q: LegQuote | undefined = quotes.get(l.symbol);
        if (!inst || !q) { console.error(`  cannot close ${l.symbol}: missing instrument/quote`); orders.length = 0; break; }
        const side: "buy" | "sell" = l.role.startsWith("short") ? "buy" : "sell";
        orders.push({ inst, side, effect: "close", qty: open.qty, limit: limitFor(inst, side, q) });
      }
      if (orders.length === 4 && await execute(orders, `close (${reason})`)) st.open = null;
    }
  } else if (hoursLeft > 24 && st.condorsOpened < cfg.maxCondors) {
    // Flat: try to open a fresh condor (not in the last day).
    const plan: CondorPlan | null = planCondor(universe, quotes, spot, EQUITY_USD, cfg);
    if (!plan) {
      console.log("  no condor passes gates this cycle (credit/spread/strikes) — staying flat");
    } else {
      console.log(`  plan ${plan.expiry} qty=${plan.qty} credit=${plan.netCredit.toFixed(0)} `
        + `wing=${plan.wingWidth} maxLoss=${(plan.maxLossPerContract * plan.qty).toFixed(0)} `
        + `legs=${plan.legs.map((l) => `${l.role}@${l.strike}`).join(" ")}`);
      const orders: LegOrder[] = plan.legs.map((l) => {
        const side: "buy" | "sell" = l.role.startsWith("long") ? "buy" : "sell";
        return { inst: l.inst, side, effect: "open" as const, qty: plan.qty, limit: limitFor(l.inst, side, l.quote) };
      });
      if (await execute(orders, "open condor")) {
        st.condorsOpened += 1;
        st.open = {
          expiry: plan.expiry, qty: plan.qty, credit: plan.netCredit,
          wingWidth: plan.wingWidth, openedMs: now.getTime(),
          legs: plan.legs.map((l) => ({ symbol: l.inst.symbol, role: l.role, strike: l.strike })),
        };
      }
    }
  }

  saveState(st);
  console.log(`[${now.toISOString()}] orders=${sent} fills=${st.fills} condors=${st.condorsOpened}${pcfg.dryRun ? " (dry-run)" : ""}`);
  return sent;
}

export async function runLive(): Promise<void> {
  const pollMs: number = Number(process.env.POLL_MINUTES ?? DEFAULT_CFG.cycleHours * 60) * 60000;
  for (;;) {
    try { await runOnce(); } catch (e: unknown) {
      console.error("cycle error:", e instanceof Error ? e.message : String(e));
    }
    if (Date.now() > DEADLINE_MS + 3600000) { console.log("race window over, exiting"); return; }
    await new Promise((res) => setTimeout(res, pollMs));
  }
}
