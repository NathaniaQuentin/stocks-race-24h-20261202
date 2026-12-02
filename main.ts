// stocks-race-24h-20261202-0400: a two-sleeve long-only bot for NVDAX / QQQX / SPYX / TSLAX.
//
// Why two sleeves: on 1-minute bars a full round trip costs ~42 bps (10 bps fee + 5 bps
// slippage + pool impact each way), so most 1-minute noise is untradeable. The dev window
// (1 Dec 2026) is a slow hump — every asset dips, then climbs 1-4% over ~7 hours, then gives
// it back — so the money is in (a) riding a confirmed slow trend once, and (b) catching the
// sharp 1-minute drops that snap back. Chasing every wiggle loses to fees (the house
// ema-cross baseline loses $64.77 on dev with 175 trades; momentum loses $36.40 with 75).
//
// Sleeve 1 — slow trend (the money-maker): enter on an EMA(8)/EMA(21) cross up confirmed by
// a strong slow trend (120-bar return >= +60 bps) AND fresh momentum (30-bar return >=
// +40 bps); 35% of equity per position. Add 15% once the position is +50 bps and the trend
// is still confirmed (pyramid a winner, once). Exit on the cross back, a 100 bps trailing
// stop off the position's peak value, or a -150 bps hard stop. Sell half at +150 bps to bank
// the move. The dual confirmation keeps the bot in cash through the falling half of the window.
//
// Sleeve 2 — snap-back (the trade counter): after a sharp 1-minute drop (>= 30 bps) buy
// 20% of equity and sell half the bounce at +50 bps, the rest at +100 bps, with a -80 bps
// stop, a 100 bps trailing stop and a 90-bar max hold. Only the sharpest drops revert far
// enough to clear the ~42 bps round-trip cost, so the threshold stays high.
//
// Both sleeves are long only, deterministic (float64 EMA/return math, no clock, no
// randomness, no environment), and size every order inside the 50% weight cap and the cash
// on hand. No new entries in the last 40 tradable bars: a position opened there would be
// flattened at the window end after paying the full round trip for one bar of movement.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- trend sleeve ---
const FAST_SPAN = 8;
const SLOW_SPAN = 21;
const TREND_LOOKBACK = 120; // bars for the slow-trend confirmation
const TREND_MIN_BPS = 60; // 120-bar return must clear this to enter
const MOMENTUM_LOOKBACK = 30; // bars for the fresh-momentum confirmation
const MOMENTUM_MIN_BPS = 40; // 30-bar return must clear this to enter
const TREND_SIZE_BPS = 3500; // 35% of equity per trend position
const TREND_TRAIL_BPS = 100; // trailing stop below the position's peak value
const TREND_STOP_BPS = 150; // hard stop vs cost
const TREND_SCALE_OUT_BPS = 150; // sell half once this far above cost
const TREND_PYR_BPS = 50; // add to a winner once this far above cost (trend still confirmed)
const TREND_PYR_SIZE_BPS = 1500; // 15% of equity for the pyramid top-up

// --- snap-back sleeve ---
const SNAP_DROP_BPS = 30; // 1-bar drop that triggers a snap buy
const SNAP_SIZE_BPS = 2000; // 20% of equity per snap position
const SNAP_TAKE_BPS = 50; // sell half the snap at this gain
const SNAP_TAKE2_BPS = 100; // sell the rest of the snap at this gain
const SNAP_STOP_BPS = 80; // hard stop vs cost
const SNAP_TRAIL_BPS = 100; // trailing stop below the position's peak value
const SNAP_MAX_HOLD_BARS = 90; // give up on a bounce that never comes
const SNAP_COOLDOWN_BARS = 2; // bars after a sell before the same symbol may snap again

const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const NO_ENTRY_AFTER = 1400; // tradable bars after which no new position is opened
const TREND_COOLDOWN_BARS = 10; // bars after a trend sell before the same symbol re-enters

type Kind = 'trend' | 'snap';

interface Tracked {
  kind: Kind;
  /** Best value/cost ratio seen since entry; the trailing stop hangs off this. */
  peakRatio: number;
  /** True once the scale-out half-sale has been sent (trend sleeve only). */
  halfSold: boolean;
  /** True once the pyramid top-up has been sent (trend sleeve only). */
  pyramided: boolean;
  /** Tradable bar index of the entry (snap sleeve max-hold counts from here). */
  entryBar: number;
}

interface Series {
  fast: number | null;
  fastWarm: number[];
  slow: number | null;
  slowWarm: number[];
  /** fast - slow after the symbol's previous bar, once both EMAs are set. */
  prevGap: number | null;
  /** Closes by batch seq, for lookback returns. */
  closes: Map<number, number>;
  /** Seq of the symbol's most recent bar. */
  lastSeq: number;
  /** Tradable bar index of the symbol's last sell (cooldowns count from here). */
  lastSellBar: number;
}

const series = new Map<string, Series>();
const tracked = new Map<string, Tracked>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { fast: null, fastWarm: [], slow: null, slowWarm: [], prevGap: null, closes: new Map(), lastSeq: -1, lastSellBar: -1_000_000 };
    series.set(symbol, s);
  }
  return s;
}

function stepEma(warm: number[], value: number | null, span: number, close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) return warm.reduce((a, x) => a + x, 0) / span;
  return null;
}

/** Return in bps between the closes at seq and seq - lookback, or null when either is missing. */
function lookbackBps(s: Series, seq: number, lookback: number): number | null {
  const now = s.closes.get(seq);
  const then = s.closes.get(seq - lookback);
  if (now === undefined || then === undefined || then === 0) return null;
  return ((now - then) / then) * 10_000;
}

await runBars({
  onBatch(state, batch) {
    const tradableBar = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];

    // Refresh per-symbol indicators from this batch's bars.
    for (const bar of batch.bars) {
      const s = getSeries(bar.symbol);
      const close = Number(bar.c);
      s.closes.set(batch.seq, close);
      s.fast = stepEma(s.fastWarm, s.fast, FAST_SPAN, close);
      s.slow = stepEma(s.slowWarm, s.slow, SLOW_SPAN, close);
      s.lastSeq = batch.seq;
    }

    if (state.warmingUp) return [];

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.lastSeq !== batch.seq) continue; // no bar for this symbol this minute
      const close = s.closes.get(batch.seq)!;
      const gap = s.fast !== null && s.slow !== null ? s.fast - s.slow : null;
      const crossUp = gap !== null && s.prevGap !== null && gap > 0 && s.prevGap <= 0;
      const crossDown = gap !== null && s.prevGap !== null && gap < 0 && s.prevGap >= 0;
      const held = state.positions.get(symbol);
      const track = tracked.get(symbol);
      const trend120 = lookbackBps(s, batch.seq, TREND_LOOKBACK);
      const mom30 = lookbackBps(s, batch.seq, MOMENTUM_LOOKBACK);
      const trendOk = trend120 !== null && trend120 >= TREND_MIN_BPS && mom30 !== null && mom30 >= MOMENTUM_MIN_BPS;
      const prevClose = s.closes.get(s.lastSeq - 1);

      if (held !== undefined && track !== undefined) {
        // --- manage an open position ---
        const value = state.value(symbol, held.qty);
        const cost = held.cost;
        if (cost > 0n && value > 0n) {
          const ratio = Number(value) / Number(cost);
          if (ratio > track.peakRatio) track.peakRatio = ratio;
          const gainBps = (ratio - 1) * 10_000;
          const fromPeakBps = (1 - ratio / track.peakRatio) * 10_000;
          if (track.kind === 'trend') {
            // Add to a winner while the trend is still confirmed, once per position.
            if (!track.pyramided && gainBps >= TREND_PYR_BPS && trendOk) {
              buys.push({ side: 'buy', symbol, notional_quote_units: 0n, max_slippage_bps: MAX_SLIPPAGE_BPS, kind: 'trend', sizeBps: TREND_PYR_SIZE_BPS, topup: true } as BuyInput & { kind: Kind; sizeBps: number; topup: boolean });
              track.pyramided = true;
            } else if (!track.halfSold && gainBps >= TREND_SCALE_OUT_BPS) {
              sells.push({ side: 'sell', symbol, qty: held.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
              track.halfSold = true;
            } else if (crossDown || fromPeakBps >= TREND_TRAIL_BPS || gainBps <= -TREND_STOP_BPS) {
              sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              tracked.delete(symbol);
              s.lastSellBar = tradableBar;
            }
          } else {
            // Snap-back position: bank half on the bounce, let the rest aim higher,
            // stop the slide, or give up after the max hold.
            if (!track.halfSold && gainBps >= SNAP_TAKE_BPS) {
              sells.push({ side: 'sell', symbol, qty: held.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
              track.halfSold = true;
            } else if (
              (track.halfSold && gainBps >= SNAP_TAKE2_BPS) ||
              gainBps <= -SNAP_STOP_BPS ||
              fromPeakBps >= SNAP_TRAIL_BPS ||
              tradableBar - track.entryBar >= SNAP_MAX_HOLD_BARS
            ) {
              sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              tracked.delete(symbol);
              s.lastSellBar = tradableBar;
            }
          }
        }
      } else if (tradableBar < NO_ENTRY_AFTER) {
        // --- look for a new entry (one position per symbol; a stale track is dropped) ---
        if (track !== undefined) tracked.delete(symbol);
        if (crossUp && trendOk && tradableBar - s.lastSellBar >= TREND_COOLDOWN_BARS) {
          buys.push({ side: 'buy', symbol, notional_quote_units: 0n, max_slippage_bps: MAX_SLIPPAGE_BPS, kind: 'trend', sizeBps: TREND_SIZE_BPS, topup: false } as BuyInput & { kind: Kind; sizeBps: number; topup: boolean });
        } else if (prevClose !== undefined && prevClose > 0 && tradableBar - s.lastSellBar >= SNAP_COOLDOWN_BARS) {
          const dropBps = ((close - prevClose) / prevClose) * 10_000;
          if (dropBps <= -SNAP_DROP_BPS) {
            buys.push({ side: 'buy', symbol, notional_quote_units: 0n, max_slippage_bps: MAX_SLIPPAGE_BPS, kind: 'snap', sizeBps: SNAP_SIZE_BPS, topup: false } as BuyInput & { kind: Kind; sizeBps: number; topup: boolean });
          }
        }
      }
      s.prevGap = gap;
    }

    // Size the buys against the cash on hand (a reply's sells never fund its buys).
    let cash = state.cash;
    const sizedBuys: (BuyInput & { kind: Kind; sizeBps: number; topup: boolean })[] = [];
    for (const buy of buys as (BuyInput & { kind: Kind; sizeBps: number; topup: boolean })[]) {
      const byWeight = state.weightRoom(buy.symbol);
      let slice = (BigInt(buy.sizeBps) * state.equity) / 10_000n;
      if (slice > byWeight) slice = byWeight;
      if (slice > cash) slice = cash;
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      sizedBuys.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, kind: buy.kind, sizeBps: buy.sizeBps, topup: buy.topup });
      cash -= slice;
    }

    // Record the new positions we are about to open, so their exits can be managed.
    // (The fill lands on the next batch; cost/peak are read from the account then.
    // A top-up keeps the existing track: only its pyramided flag was already set.)
    for (const buy of sizedBuys) {
      if (buy.topup) continue;
      tracked.set(buy.symbol, { kind: buy.kind, peakRatio: 1, halfSold: false, pyramided: false, entryBar: tradableBar });
    }

    orders.push(...sells);
    for (const { kind: _kind, sizeBps: _sizeBps, topup: _topup, ...rest } of sizedBuys) orders.push(rest);
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
