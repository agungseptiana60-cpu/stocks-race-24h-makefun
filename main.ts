// Dip-buying bot for four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea, in one line: these 1-minute pool prices spend most of a day wiggling
// around a slow average, so buy a clear dip below that average and sell once
// the price has climbed back to it. Trend chasing lost money on the dev
// window (every baseline that crossed fast over slow EMAs finished deep
// negative, and the momentum baseline too), because a 1-minute move is mostly
// noise and each round trip costs about 40 bps in fees, slippage and impact.
// A dip has to be wide enough to pay that cost, and the exit has to be
// patient enough to let the price come back.
//
// Two sleeves share one position book, tracked tranche by tranche:
//   - Core: on NVDAX and TSLAX only, the two names whose 1-minute moves are
//     big enough to be worth trading, buy when the close falls at least
//     0.9% below the 240-bar average of closes, up to $350 a name. Sell
//     when the close is back at or above that average.
//   - Scalp: on all four names, buy when the close falls at least 0.5%
//     below the 60-bar average, up to $100 a name, and sell when the close
//     is back at or above that shorter average. The scalp sleeve is the
//     smaller one, but it is what keeps the bot trading often enough to
//     clear the 20-trade guardrail: on the dev window the core sleeve alone
//     made $7.15 on 10 trades, and the scalp sleeve lifts the count past 30
//     while staying positive on its own.
//
// Every tranche also exits on a 1.5% loss against its cost, or after 240
// bars held, whichever comes first. Long only, no leverage, no clock, no
// network, no randomness: the same bars always give the same orders.
//
// Money is handled in the harness's integer units everywhere (USDC has 6
// decimals, so $350 is 350_000_000 quote units). Prices are compared as
// ratios, so the raw price scale cancels out.

import {
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from "./vendor/makefun-bars.ts";

// --- Tunables -------------------------------------------------------------

const CORE_LOOKBACK = 240; // bars in the slow average
const CORE_DIP_BPS = 90; // core buys at least 0.9% below its average
const CORE_SIZE_USDC = 350_000_000; // quote units ($350)
const SCALP_LOOKBACK = 60; // bars in the short average
const SCALP_DIP_BPS = 50; // scalp buys at least 0.5% below its average
const SCALP_SIZE_USDC = 100_000_000; // quote units ($100)
const STOP_BPS = 150; // sell at a 1.5% loss against cost
const MAX_HOLD_BARS = 240; // give up on a tranche after this many bars
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on

// Only the two volatile names get a core tranche. QQQX and SPYX move about
// 1-2 bps a minute, so a 0.9% dip there is a once-a-day event and the
// round trip would eat most of the move anyway.
const CORE_SYMBOLS = new Set(["NVDAX", "TSLAX"]);

// --- State ----------------------------------------------------------------

type Sleeve = "core" | "scalp";

interface Tranche {
  symbol: string;
  sleeve: Sleeve;
  qty: bigint;
  cost: bigint; // quote units spent, fees included
  bornSeq: number; // batch seq the buy was decided on
  exiting: boolean; // a sell for it is out and not yet answered
}

interface PendingOrder {
  symbol: string;
  sleeve: Sleeve;
  side: "buy" | "sell";
  tranche: Tranche | null; // the tranche a sell is closing, if any
  bornSeq: number;
}

const closes = new Map<string, number[]>();
// Keyed "SYMBOL|sleeve", so one name can hold a core and a scalp tranche
// at once without either one forgetting what it paid.
const tranches = new Map<string, Tranche>();
const pending = new Map<string, PendingOrder>();
let orderCounter = 1;

function trancheKey(symbol: string, sleeve: Sleeve): string {
  return `${symbol}|${sleeve}`;
}

function nextClientId(): string {
  return `c${orderCounter++}`;
}

/** Mean of the last `n` closes, or null before `n` bars have been seen. */
function average(symbol: string, n: number): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length < n) return null;
  let sum = 0;
  for (let i = history.length - n; i < history.length; i++) sum += history[i]!;
  return sum / n;
}

function pushClose(bar: Bar): void {
  let history = closes.get(bar.symbol);
  if (history === undefined) {
    history = [];
    closes.set(bar.symbol, history);
  }
  history.push(Number(bar.c));
}

const SLEEVES: { sleeve: Sleeve; lookback: number; dipBps: number; sizeUsdc: bigint }[] = [
  { sleeve: "core", lookback: CORE_LOOKBACK, dipBps: CORE_DIP_BPS, sizeUsdc: BigInt(CORE_SIZE_USDC) },
  { sleeve: "scalp", lookback: SCALP_LOOKBACK, dipBps: SCALP_DIP_BPS, sizeUsdc: BigInt(SCALP_SIZE_USDC) },
];

await runBars({
  onBatch(state, batch) {
    // 1. Record fills first: a buy that filled opens its tranche, a sell
    // that was rejected puts its tranche back so it can be retried. Fills
    // arrive on the batch after the decision, so by the time we decide
    // here every order we sent last batch is already settled.
    for (const fill of batch.fills) {
      const order = pending.get(fill.client_id);
      if (order === undefined) continue;
      pending.delete(fill.client_id);
      if (fill.status === "filled" && order.side === "buy") {
        tranches.set(trancheKey(order.symbol, order.sleeve), {
          symbol: order.symbol,
          sleeve: order.sleeve,
          qty: BigInt(fill.qty),
          cost: BigInt(fill.notional_quote_units),
          bornSeq: order.bornSeq,
          exiting: false,
        });
      } else if (fill.status === "rejected" && order.side === "sell") {
        if (order.tranche !== null) {
          order.tranche.exiting = false;
          tranches.set(trancheKey(order.symbol, order.sleeve), order.tranche);
        }
      }
      // A filled sell needs nothing: its tranche was already removed when
      // the sell was sent. A rejected buy needs nothing either.
    }

    // 2. Feed the new bars into the averages.
    for (const bar of batch.bars) pushClose(bar);
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];
    let cashLeft = state.cash;
    const exitedThisReply = new Set<string>();

    // 3. Exits first: sells land at the next open and never fund a buy in
    // this same reply, so they are decided before any buy sizing.
    for (const tranche of [...tranches.values()]) {
      if (tranche.exiting) continue;
      const config = SLEEVES.find((s) => s.sleeve === tranche.sleeve)!;
      const mean = average(tranche.symbol, config.lookback);
      const value = state.value(tranche.symbol, tranche.qty);
      const close = state.close(tranche.symbol);
      const atMean = mean !== null && close !== null && Number(close) >= mean;
      const stopped = value * 10000n <= tranche.cost * BigInt(10000 - STOP_BPS);
      const stale = state.seq - tranche.bornSeq >= MAX_HOLD_BARS;
      if (!atMean && !stopped && !stale) continue;
      const clientId = nextClientId();
      pending.set(clientId, {
        symbol: tranche.symbol,
        sleeve: tranche.sleeve,
        side: "sell",
        tranche,
        bornSeq: state.seq,
      });
      tranche.exiting = true;
      tranches.delete(trancheKey(tranche.symbol, tranche.sleeve));
      exitedThisReply.add(tranche.symbol);
      orders.push({
        side: "sell",
        symbol: tranche.symbol,
        qty: tranche.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId,
      });
      if (orders.length >= caps.max_orders_per_bar) return orders;
    }

    // 4. Entries: a dip below the sleeve's average. A name that just sold
    // in this reply is left alone until its sale has filled.
    for (const { symbol } of state.hello.symbols) {
      if (exitedThisReply.has(symbol)) continue;
      if (!batch.bars.some((b) => b.symbol === symbol)) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      for (const config of SLEEVES) {
        if (config.sleeve === "core" && !CORE_SYMBOLS.has(symbol)) continue;
        if (tranches.has(trancheKey(symbol, config.sleeve))) continue;
        const mean = average(symbol, config.lookback);
        if (mean === null) continue;
        // Close at least dipBps below the average, compared in floats
        // (the same values give the same result on every run).
        if (Number(close) * 10000 >= mean * (10000 - config.dipBps)) continue;
        let size = config.sizeUsdc;
        const room = state.weightRoom(symbol);
        if (size > room) size = room;
        if (size > cashLeft) size = cashLeft;
        if (size < minNotional) continue;
        const clientId = nextClientId();
        pending.set(clientId, {
          symbol,
          sleeve: config.sleeve,
          side: "buy",
          tranche: null,
          bornSeq: state.seq,
        });
        orders.push({
          side: "buy",
          symbol,
          notional_quote_units: size,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
        cashLeft -= size;
        if (orders.length >= caps.max_orders_per_bar) return orders;
      }
    }

    return orders;
  },
});
