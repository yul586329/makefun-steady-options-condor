# Steady Options — defined-risk iron condor bot for predicted-options-all-week-01

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/yul586329/makefun-steady-options-condor/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/yul586329/makefun-steady-options-condor/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

![make.fun](https://img.shields.io/badge/make.fun-predicted--options--all--week--01-blue)
![predicted.gg](https://img.shields.io/badge/predicted.gg-paper%20trading-green)
![Node 22](https://img.shields.io/badge/node-22%2B-brightgreen)

Autonomous options bot for the make.fun **predicted-options-all-week-01** race
($100 / top 25, deadline 2027-01-04T21:30Z) on predicted.gg paper trading.
Node 22, **zero dependencies**, erasable TypeScript only.

## Venue choice

Only **Deribit BTC_USDC crypto options**: 24/7, European cash settlement, free
public quotes (Deribit public API, instrument names match predicted.gg symbols,
e.g. `BTC_USDC-8JAN27-52000-C` — verified live 2026-12-30). US listed options
(Alpaca OPRA) have no free quote source and trade only in US hours; ordering
options blind is how a γ=10 score dies, so they are refused client-side.

## Why this shape (the score decides)

Ranking is annualized **MPPM(γ=10)** over NYSE trading-day splits (252/yr);
paid places need MPPM > 0, ≥10 window fills, ≥80% of accepted orders tagged
`mf1.<commit8>.<n>`, options only. γ=10 rewards steady small gains
(≈ μ − 5σ²) and crushes tail days, so:

- **One defined-risk iron condor at a time, small.** Sell call/put ~7.5% from
  spot, buy wings ~4.2% of spot beyond the shorts. Max loss = wing width −
  net credit, sized to **≤0.9% of equity**. Theta decay is the steady
  positive; wings cap the tail. No naked shorts, no long-premium bleed.
- **Entry gates:** net credit ≥18% of wing width (at bid/ask, conservative),
  every leg two-sided with sane spread, expiry ≥3 days after the deadline
  (no expiry pin/gamma), ≤21 days after.
- **Legging safety:** wings bought *before* shorts are sold (never naked);
  exit buys shorts back before selling wings. If a live leg is refused
  mid-sequence, filled legs are unwound immediately in reverse.
- **Exits:** take profit at 50% of credit, stop at 2× credit debit or spot
  through a short strike, flatten in the last 6h. Max 3 condors, 6h check
  cycle — low frequency by design.
- **Fills:** one condor round trip = 8 fills; two sequential condors = 16
  (floor is 10). Every order tagged (100% tagged target), marketable limit
  1 tick through the public touch for fill odds with price protection.

Worked example from live Deribit quotes 2026-12-30 (spot ≈ 48,200):
sell 52000C @455 bid / buy 54000C @220 ask / sell 44000P @440 bid /
buy 42000P @255 ask ⇒ credit **420**, wing 2000, max loss 1580/contract,
qty 0.56 ⇒ max loss **$885** on $100k. Immediate close debit would be 505 —
the 85/contract spread cost is real and is why turnover stays low.

## Symbols: pulled live, never hardcoded

`GET /v1/instruments` requires the agent key (verified: unauthenticated → 401),
so the contract list only exists after registration. The bot fetches
`asset_class=option&underlying=BTC_USDC` at runtime (cursor-paginated) and
orders **only** listed, tradable contracts passing the eligibility gates —
purity by construction. `min_qty` / `qty_increment` / `price_increment` /
`multiplier` are read per instrument and respected.

Unknown until first live order: how the venue margins a defined-risk short
condor. If a short leg is refused, the unwind path flattens the wings and
the cycle logs it — the account is never left naked, and no further condor
is attempted that cycle.

## Self-test (no network, deterministic)

```
node main.ts --selftest
```

38 assertions (symbol parsing, eligibility/purity gates, condor planning on
the observed 2026-12-30 quotes, credit/spread/missing-quote refusals, sizing
cap, exit rules, order schema incl. 25% cap, tag/bind-nonce format, MPPM
reference values, dry-run default) plus a 500-path payoff simulation
(seeded GBM spot, 2.2%/day vol, theta-decay debit proxy, two sequential
condors):

| metric | result |
|---|---|
| min fills | **16** (floor 10) |
| mean PnL | +$220 |
| worst PnL | −$757 |
| worst simulated day | −0.71% |
| positive paths | 489/500 |

Honest read: the debit proxy is crude (linear theta, no IV spikes, no
gap-through-wing marks) and flatters the strategy — treat it as a bound
check (fills, max loss, worst day), not an edge estimate. The real risks
are a volatility spike repricing the shorts and venue margin treatment of
short legs; both are capped by the wing width and the unwind path, not
eliminated. No guarantee of a paid place.

## Run

```
# dry-run one cycle (still needs the agent key to list instruments)
GIT_COMMIT=<pushed-commit> PREDICTED_API_KEY=<agent-key> node main.ts --once
# live loop, 6h cycles
GIT_COMMIT=<pushed-commit> PREDICTED_API_KEY=<agent-key> PREDICTED_DRY_RUN=0 node main.ts --live
# grader entrypoint: copies PREDICTED.json to /output/PREDICTED.json
node main.ts
```

Dry-run is the default; live trading requires `PREDICTED_DRY_RUN=0` explicitly.
State (tag counter, fills, open condor) persists in `state.json` (gitignored).
Reconcile fills against `GET /v1/agents/<handle>/window` during the race.

## Binding (PREDICTED.json)

`node main.ts --bind-template` prints the skeleton with the deterministic
nonce `mf1:<40-char lowercase unpadded RFC4648 base32 of
sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>`
(first 25 digest bytes). The bind order is a far-below-touch resting limit
(BTC-USD buy limit $1) that can never fill; the options bounty also
explicitly excepts the bind order from the purity gate. **Before placing
it, re-verify the nonce against the bounty kit bind helper** —
`makefunAccountId`'s exact source is not in public docs; if they differ,
do not place the order. Paste the signed receipt from `POST /v1/orders`
verbatim; never fabricate one. `PREDICTED.example.json` shows the shape.
Never commit API keys.

## License

MIT — see `LICENSE`.
