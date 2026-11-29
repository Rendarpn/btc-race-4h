// DRIFTLINE: a slow trend-following cbBTC scalping bot for make.fun's
// "BTC scalp race on 1-minute bars" (btc-race-4h-20261129-1500).
//
// The idea, in one paragraph: on 1-minute bars the price is mostly noise
// (28% of dev-window bars are flat, 1-minute returns have a 5.66 bps
// standard deviation), and every round trip pays roughly 15-43 bps in
// fees, slippage and pool impact, so fast signals churn themselves to
// death -- every active baseline in the kit loses money on the dev window.
// DRIFTLINE therefore trades only slow regime changes: a long EMA pair
// (fast 12, slow 36) with a hysteresis band, entered and exited in small
// chunks so each fill is cheap against the pool depth, with a take-profit
// that banks half a run, a trailing stop that caps give-back, a cooldown
// after every full exit, and a hard circuit breaker on equity.
//
// Money is BigInt micro-USDC everywhere; the trend filter is float64 EMA
// on closes (IEEE 754, deterministic). No clock, no environment, no
// randomness, no network, no files outside the repository: the bot is a
// pure function of the bar stream, so two runs agree byte for byte.

import {
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// ---- Tuned parameters (see TEST-REPORT.md for the tuning rounds) ----
const FAST_SPAN = 12; // EMA spans in bars; tuned inside the design lock's ranges
const SLOW_SPAN = 36;
const HYST_BPS = 5; // hysteresis band on the EMA gap, in bps of price
const CHUNK_QUOTE = 250_000_000n; // $250 per entry chunk (micro-USDC)
const CHUNKS = 4; // entry chunks per episode (4 x $250 = up to 100% equity)
const TRAIL_BPS = 50; // trailing stop: exit all when the position falls this far below its peak
const TP_BPS = 80; // take-profit: bank half the position this far above cost
const COOLDOWN_BARS = 12; // bars to wait after a full exit before re-entering
const BREAKER_BPS = 1000; // circuit breaker: stop trading if equity falls 10% below its peak
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on

// ---- Strategy state (all derived from the bar stream alone) ----
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

let fast: Ema = { span: FAST_SPAN, warm: [], value: null };
let slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
let gapPrev: number | null = null; // EMA gap after the previous bar
let trend: -1 | 0 | 1 = 0; // regime with hysteresis: -1 down, 0 unknown, +1 up
let entryChunks = 0; // buy chunks placed in the current entry episode
let exitChunks = 0; // sell chunks placed in the current exit episode
let exitTotalQty = 0n; // position size when the chunked exit started
let tpTaken = false; // take-profit already banked in this episode
let peakPosValue = 0n; // highest position value (at a close) since entry
let cooldown = 0; // bars left before re-entry is allowed
let stopped = false; // circuit breaker tripped: never trade again
let peakEquity = 0n; // highest equity (at a close) seen so far

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

/** Update the EMAs with one bar and refresh the hysteresis trend state. */
function pushBar(bar: Bar, priceScale: number): void {
  const close = Number(bar.c) / 10 ** priceScale;
  stepEma(fast, close);
  stepEma(slow, close);
  if (fast.value === null || slow.value === null) return;
  const gap = fast.value - slow.value;
  const band = (close * HYST_BPS) / 10_000;
  if (trend <= 0 && gap > band) trend = 1;
  else if (trend >= 0 && gap < -band) trend = -1;
  gapPrev = gap;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Log every fill the harness reports, so the saved run carries real
    // paper-trading evidence (client id, side, fill price, size, fee).
    for (const f of batch.fills) {
      if (f.status === "filled") {
        console.error(
          `FILL seq=${f.fill_bar} id=${f.client_id} ${f.side} ${f.symbol} ` +
            `price=${f.price} qty=${f.qty} notional=${f.notional_quote_units} fee=${f.fee_quote_units}`,
        );
      }
    }

    const priceScale = state.symbols.get(SYMBOL)?.price_scale ?? 5;
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) pushBar(bar, priceScale);
    }

    // Warm-up batches exist to build history: the replay rejects every
    // order decided on one, so send none -- but the EMAs above already
    // consumed the warm-up bars.
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const cost = held?.cost ?? 0n;
    const value = qty > 0n ? state.value(SYMBOL, qty) : 0n;

    // ---- Risk guard: equity circuit breaker (hard cap is 25% DD) ----
    if (peakEquity === 0n || state.equity > peakEquity) peakEquity = state.equity;
    if (!stopped && state.equity * 10_000n < peakEquity * (10_000n - BigInt(BREAKER_BPS))) {
      stopped = true;
      if (qty > 0n) {
        // Flatten everything at once (two half-size orders, one reply).
        const half = qty / 2n;
        const sells: SellInput[] = [
          { side: "sell", symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS },
          { side: "sell", symbol: SYMBOL, qty: qty - half, max_slippage_bps: MAX_SLIPPAGE_BPS },
        ];
        return sells;
      }
      return [];
    }
    if (stopped) return [];

    if (cooldown > 0) cooldown -= 1;

    // A flat book resets the per-episode trackers.
    if (qty === 0n) {
      entryChunks = 0;
      exitChunks = 0;
      exitTotalQty = 0n;
      tpTaken = false;
      peakPosValue = 0n;
    } else if (value > peakPosValue) {
      peakPosValue = value;
    }

    const orders: (BuyInput | SellInput)[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (qty > 0n) {
      // ---- Holding: take-profit, trailing stop, trend exit ----
      // Take-profit: bank half the position once it is TP_BPS above cost.
      if (!tpTaken && value * 10_000n >= cost * (10_000n + BigInt(TP_BPS))) {
        tpTaken = true;
        const quarter = qty / 4n;
        orders.push(
          { side: "sell", symbol: SYMBOL, qty: quarter, max_slippage_bps: MAX_SLIPPAGE_BPS },
          { side: "sell", symbol: SYMBOL, qty: quarter, max_slippage_bps: MAX_SLIPPAGE_BPS },
        );
        return orders;
      }
      // Trailing stop: the position fell TRAIL_BPS below its peak -- sell all.
      if (peakPosValue > 0n && value * 10_000n < peakPosValue * (10_000n - BigInt(TRAIL_BPS))) {
        const half = qty / 2n;
        orders.push(
          { side: "sell", symbol: SYMBOL, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS },
          { side: "sell", symbol: SYMBOL, qty: qty - half, max_slippage_bps: MAX_SLIPPAGE_BPS },
        );
        cooldown = COOLDOWN_BARS;
        return orders;
      }
      // Trend flipped down: exit in 4 chunks, one per bar, 25% each.
      if (trend === -1) {
        if (exitChunks === 0) exitTotalQty = qty;
        exitChunks += 1;
        if (exitChunks >= CHUNKS) {
          orders.push({ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cooldown = COOLDOWN_BARS;
        } else {
          const chunk = exitTotalQty / BigInt(CHUNKS);
          const sellQty = chunk < qty ? chunk : qty;
          if (sellQty > 0n) {
            orders.push({ side: "sell", symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
        return orders;
      }
      // Trend still up and the book is not full yet: keep building.
      if (trend === 1 && entryChunks < CHUNKS) {
        const room = state.weightRoom(SYMBOL);
        let slice = CHUNK_QUOTE < room ? CHUNK_QUOTE : room;
        if (slice > state.cash) slice = state.cash;
        if (slice >= minNotional) {
          orders.push({ side: "buy", symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          entryChunks += 1;
        }
        return orders;
      }
      return orders;
    }

    // ---- Flat: enter only on an up trend, after the cooldown ----
    if (trend === 1 && cooldown === 0 && entryChunks < CHUNKS) {
      const room = state.weightRoom(SYMBOL);
      let slice = CHUNK_QUOTE < room ? CHUNK_QUOTE : room;
      if (slice > state.cash) slice = state.cash;
      if (slice >= minNotional) {
        orders.push({ side: "buy", symbol: SYMBOL, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryChunks += 1;
      }
    }
    return orders;
  },
});
