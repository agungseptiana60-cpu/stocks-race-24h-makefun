# Stocks Race Bot — dip-buying mean reversion

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/agungseptiana60-cpu/stocks-race-24h-makefun/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/agungseptiana60-cpu/stocks-race-24h-makefun/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Entry for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400) (`stocks-race-24h-20261202-0400`).

Bot for the make.fun bounty **Race a tokenized stock trading bot live for
24 hours** (`stocks-race-24h-20261202-0400`). It trades four tokenized US
stocks on Solana (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars with $1,000 of
paper money. Simulation only — nothing is traded for real.

## Idea

1-minute pool prices mostly wiggle around a slow average, so the bot buys a
clear dip below that average and sells once the price has climbed back to
it. Trend chasing lost money on the dev window (all EMA/momentum baselines
finished deep negative), because a 1-minute move is mostly noise and each
round trip costs about 40 bps in fees, slippage and impact.

Two sleeves, tracked tranche by tranche:

- **Core** — NVDAX and TSLAX only (the two names whose 1-minute moves are
  big enough to be worth trading): buy at least 0.9% below the 240-bar
  average, up to $350 a name, sell back at the average.
- **Scalp** — all four names: buy at least 0.5% below the 60-bar average,
  up to $100 a name, sell back at that shorter average. This is what keeps
  the bot trading often enough to clear the 20-trade guardrail.

Every tranche also exits on a 1.5% loss against its cost, or after 240 bars
held. Long only, no leverage, no clock, no network, no randomness.

## Dev grade (local, kit harness, `--driver process`)

- Net PnL: **+$6.42** on the frozen 24h dev window (dev gate: > $0 — passes)
- Trades: **34** (guardrail: >= 20)
- Max drawdown: **0.7%** (guardrail: <= 25%)
- Core sleeve alone: +$7.15 on 10 trades; the scalp sleeve adds the trades.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim

## Grade it

From the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
