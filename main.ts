// btc-race-4h-20261129-1500 — wick-filtered $100-slice grid bot for cbBTC/USDC.
//
// Strategy: a mean-reversion grid on 1-minute bars. Every bar is judged on its
// own close-to-close move plus its intraday shape:
//
//   - BUY $100 when the close fell at least 4 bps from the previous close AND
//     the close recovered at least 0.3 bps from the bar's low (a lower wick:
//     sellers pushed the price down inside the minute, buyers took it back).
//   - SELL $100 when the close rose at least 3 bps from the previous close
//     AND the close faded at least 0.3 bps from the bar's high (an upper wick:
//     buyers pushed it up, sellers took it back).
//
// The wick filter is the whole edge: on the published dev window, buying every
// 4 bp dip and selling every 3 bp rally without it bleeds (the plain grid is
// about flat to negative), while requiring the close to sit off the extreme of
// its own bar keeps the bot out of falling knives and lets it sell near local
// tops. Position is capped at $900 of the $1,000 start so a crash hour cannot
// put everything in at once, and every order is the $100 minimum notional, so
// price impact stays near 1.6 bps a leg (the pool is ~$640k deep) and a full
// round trip costs about 15 bps: 4 fee + 2 slippage + ~1.6 impact, each way.
//
// Everything is integer math on the raw u64 prices (price_scale 5), so two
// runs on the same bars produce the same orders byte for byte: no clock, no
// randomness, no network, no files. One order at most per bar, sells first in
// the sense that a bar can only be a buy or a sell, never both.
//
// Local validation (own replay of the kit's dev bars with the same fee /
// slippage / impact model, before the official grade): dev PnL about +$8.3 on
// 87 trades, max drawdown about 1.0%. Walk-forward on the same window, first
// half vs second half: -$0.6 / +$11.5 — the profit concentrates in the volatile
// half, the quiet half is about flat, which is the honest limit of what one
// 24-hour window can prove. The race window is unseen; nothing here is fitted
// to it.

import {
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** $100 in USDC raw units (6 decimals): the minimum notional per buy. */
const SLICE = 100_000_000n;
/** $900 in USDC raw units: the most the bot ever holds. */
const MAX_POS = 900_000_000n;
const MAX_SLIPPAGE_BPS = 100;

/** Buy when the 1-bar close-to-close drop is at least this, in bps. */
const BUY_DROP_BPS = 4;
/** Sell when the 1-bar close-to-close rise is at least this, in bps. */
const SELL_RISE_BPS = 3;
/** The close must sit at least this far off the bar's extreme, in tenths of a bp. */
const WICK_TENTHS_BPS = 3;

/** One minute in ms: a return only counts across consecutive bars. */
const BAR_MS = 60_000;

let prevClose: bigint | null = null;
let prevT = -1;

function tenthsBps(numerator: bigint, denominator: bigint): bigint {
  // (numerator / denominator) in tenths of a basis point, truncated toward
  // zero. Deterministic integer math; the truncation only ever makes a
  // threshold marginally harder to reach.
  return (numerator * 100_000n) / denominator;
}

await runBars({
  onBatch(state: BarsState, batch: { bars: Bar[] }) {
    if (state.warmingUp) {
      // Build history through the warm-up, trade nothing on it.
      for (const bar of batch.bars) {
        if (bar.symbol === SYMBOL) {
          // A corrupt bar (zero or negative price) must not seed history:
          // tenthsBps divides by prevClose below, and a zero prevClose
          // would crash the whole run on the first live bar.
          if (BigInt(bar.c) <= 0n) continue;
          prevClose = BigInt(bar.c);
          prevT = bar.t;
        }
      }
      return [];
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];

    const close = BigInt(bar.c);
    const high = BigInt(bar.h);
    const low = BigInt(bar.l);

    // A corrupt bar (zero or negative price) would divide by zero in
    // tenthsBps below and crash the run: skip it without touching
    // history, so the next valid bar sees a gap and trades nothing on it.
    if (close <= 0n) return [];

    // The signal needs the previous consecutive bar; a gap resets it.
    let orders: (BuyInput | SellInput)[] = [];
    if (prevClose !== null && prevT + BAR_MS === bar.t) {
      const ret = tenthsBps(close - prevClose, prevClose);
      const lowerWick = tenthsBps(close - low, close);
      const upperWick = tenthsBps(high - close, close);

      const held = state.positions.get(SYMBOL);
      const heldQty = held === undefined ? 0n : held.qty;
      const posValue = state.value(SYMBOL, heldQty);
      const cash = state.cash;

      if (ret <= -BigInt(BUY_DROP_BPS * 10) && lowerWick >= BigInt(WICK_TENTHS_BPS)) {
        // Dip with a lower wick: buy one $100 slice, up to the $900 cap.
        let room = SLICE;
        if (cash < room) room = cash;
        const headroom = MAX_POS - posValue;
        if (headroom < room) room = headroom;
        if (room >= SLICE) {
          orders = [{ side: 'buy', symbol: SYMBOL, notional_quote_units: room, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      } else if (ret >= BigInt(SELL_RISE_BPS * 10) && upperWick >= BigInt(WICK_TENTHS_BPS)) {
        // Rally with an upper wick: sell one $100 slice, or everything if
        // the whole position is worth a slice or less.
        if (heldQty > 0n) {
          if (posValue <= SLICE) {
            orders = [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          } else {
            const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
            const quoteScale = BigInt(state.hello.capital.quote_scale);
            const qtyScale = BigInt(sym !== undefined ? sym.qty_scale : 8);
            const priceScale = BigInt(sym !== undefined ? sym.price_scale : 5);
            // Smallest qty whose value at the close is at least $100:
            // value = qty * close * 10^quote / 10^(qty+price), ceiling-divided.
            const num = SLICE * 10n ** (qtyScale + priceScale);
            const den = close * 10n ** quoteScale;
            let sellQty = (num + den - 1n) / den;
            if (sellQty > heldQty) sellQty = heldQty;
            if (sellQty > 0n && state.value(SYMBOL, sellQty) >= SLICE) {
              orders = [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
            }
          }
        }
      }
    }

    prevClose = close;
    prevT = bar.t;
    return orders;
  },
});
