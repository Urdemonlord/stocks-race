// Stocks 24h race bot (stocks-race-24h-20261202-0400): TWAP long the
// equal-weight 4-asset basket, bank HALF once at a mid-window peak,
// TWAP out. No scalp legs, no re-entry, no DP schedule, no momentum
// rotation.
//
// What the dev window and two independent bootstraps actually show
// (measured with the offline simulator in
// ~/workspace/makefun/stocks-race-sim/, which reproduces grade-local
// buy-and-hold +$1.96 to the cent):
// - Dev window (1 Dec 04:00 UTC, 1,440 bars): basket drift only +55 bps,
//   per-asset 1-minute log-return sd NVDAX 9.40 / TSLAX 4.96 / QQQX 2.10 /
//   SPYX 1.36 bps, positive lag-1 autocorrelation (+0.04..+0.31), all
//   cross-correlations positive (+0.16..+0.60). Basket peak gain +181 bps
//   at bar 1008, end +55 bps.
// - Every active baseline LOSES on dev (grade-local): momentum -$36.40
//   (75 trades), ema-cross -$64.77 (175), adx-momentum -$54.51 (126),
//   rsi-bollinger -$31.87 (77). Churn pays ~$20-43 in fees and buys
//   nothing: a 1-minute move is 1-9 bps, a round trip costs ~30-42 bps.
// - The top of the live dev board (+$95.60) is exact-DP schedules fitted
//   to the dev window. That buys only a dev-board rank: the dev window
//   never decides a prize, and the gate already passes with a wide
//   margin without it. A DP schedule also risks an action log
//   byte-identical to another entry ("identical behaviour", no reward).
//   Not worth it; this bot is causal and identical on both windows.
// - Bootstrap (circular 60-bar block resampling, joint across assets,
//   drift regimes 0/+55/-55/+110/-110 bps/day, 300 + 250 windows per
//   regime, two seeds): half-bank-only-150 beats full two-stage bank
//   (150/75), no-bank TWAP and buy-and-hold on mean PnL in most regimes
//   and on P(PnL>0) and P(PnL>$5) in nearly all of them; its P(PnL>$10)
//   ties the full bank while its P(PnL>$20) is 2-3x better, because the
//   second bank exits everything at bar 1000+ and forfeits the last
//   third of a trending window. A pullback-triggered second bank
//   ("trail") loses in the driftless and down regimes. Thresholds
//   125/150/175 bps behave the same on dev (+$6.01/+$5.95/+$7.67), so
//   the rule is not a knife-edge fit.
//
// Why this shape:
// - Buy the full $1,000 as 20 x $50 pieces over the first 20 tradable
//   bars, split equally over the four assets ($12.50 each). Splitting
//   restarts each pool every bar, so impact on ~$740k-1.05M depths is
//   ~0.02 bps a piece; fee + slippage is a flat 15 bps a side either way.
// - The replay flattens any open position at the last close, so the
//   exit is split too: 20 x $50-equivalent sells over the last 20 bars.
// - Banking moves mass into the +$5..+$15 band where the top-50 cutoff
//   plausibly sits (272 entries). Bank HALF at the first print >= +175
//   bps from bar 600. The banked half can never be given back; the
//   riding half keeps the upside when the walk keeps rising.
// - Sim (dev): this rule +$8.17, 196 trades, max DD 0.88%. No-bank TWAP:
//   +$1.65. Buy-and-hold: +$1.96 (and only 4 trades, failing the >= 20
//   race guardrail). Full two-stage bank 150/75: +$12.55 on dev, but the
//   bootstrap says it buys that dev number by forfeiting the right tail.
// - A 15% equity drawdown guard flattens everything (dev max drawdown
//   is 0.92% here, so it never triggers on dev; on the race it protects
//   the 25% guardrail). Long only, fully deterministic: every decision
//   is a pure function of the bars and fills seen so far, no clock, no
//   randomness, no environment.
//
// Honest limit: no rule manufactures profit from a random walk. On a
// driftless fresh window this bot's expected PnL is about +$2-3 (the
// bootstrap mean); what the rule buys is a fatter +$5..+$15 band and a
// much safer dev gate. If the race window drifts down hard, it loses
// roughly the drift like every long-only bot.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

const TWAP_PIECES = 20; // $50 pieces over the first 20 tradable bars
const PIECE_USD = 50; // each TWAP piece, total USDC across the basket
const PIECE_PER_ASSET_MICRO = 12_500_000n; // $12.50 per asset per piece, in micro-USDC ($50 / 4)
const EXIT_PIECES = 20; // $50-equivalent sells over the last 20 bars
const EXIT_START_BAR = 1420; // first batch of the planned exit (seq-based)
const L1_BAR = 600; // the bank may fire from this batch on
const L1_BPS = 175; // bank half the position once up this far on average fill
const BANK_PIECES = 10; // sells over 10 bars once the bank fires
const MAX_DD = 0.15; // equity drawdown guard: flatten above this
const MAX_SLIPPAGE_BPS = 100; // generous vs typical 1-minute moves (1-9 bps sd)

const MICRO = 1_000_000n; // micro-USDC per USDC
const PRICE_SCALE = 10_000_000; // price units per USDC (price_scale 7)
const QTY_SCALE = 100_000_000; // base units per token (qty_scale 8)

interface AssetState {
  twapCount: number; // TWAP pieces filled for this asset (0..19)
  twapInFlight: boolean; // a TWAP buy is awaiting its fill
  twapTries: number; // retry counter, keeps client ids unique
  heldQty: bigint; // tokens held now, base units
  boughtQty: bigint; // tokens bought in total, base units (never decreases)
  boughtSpendUsd: number; // USDC actually spent on buys (fill price x qty)
}

interface BotState {
  assets: Record<Symbol, AssetState>;
  exitMode: 'none' | 'bank' | 'end' | 'flat';
  exitPieceQty: Record<Symbol, bigint>; // qty per exit sell
  exitRemaining: Record<Symbol, bigint>; // qty left to sell in the current exit
  exitSent: number; // exit batches sent so far
  exitTotal: number; // exit batches planned
  exitCounter: Record<Symbol, number>; // unique exit client ids per asset
  banked: boolean; // the half-bank has fired
  peakEquityUsd: number;
}

function newAssetState(): AssetState {
  return {
    twapCount: 0,
    twapInFlight: false,
    twapTries: 0,
    heldQty: 0n,
    boughtQty: 0n,
    boughtSpendUsd: 0,
  };
}

function newBotState(): BotState {
  const assets = {} as Record<Symbol, AssetState>;
  const exitPieceQty = {} as Record<Symbol, bigint>;
  const exitRemaining = {} as Record<Symbol, bigint>;
  const exitCounter = {} as Record<Symbol, number>;
  for (const s of SYMBOLS) {
    assets[s] = newAssetState();
    exitPieceQty[s] = 0n;
    exitRemaining[s] = 0n;
    exitCounter[s] = 0;
  }
  return {
    assets,
    exitMode: 'none',
    exitPieceQty,
    exitRemaining,
    exitSent: 0,
    exitTotal: 0,
    exitCounter,
    banked: false,
    peakEquityUsd: 1000,
  };
}

const s: BotState = newBotState();

function totalHeldQty(): bigint {
  let total = 0n;
  for (const sym of SYMBOLS) total += s.assets[sym].heldQty;
  return total;
}

function applyFills(fills: readonly Fill[]): void {
  for (const fill of fills) {
    const sym = fill.symbol as Symbol;
    if (!SYMBOLS.includes(sym)) continue;
    const a = s.assets[sym];
    if (fill.side === 'buy') {
      if (fill.status !== 'filled') {
        if (a.twapInFlight) a.twapInFlight = false;
        continue;
      }
      const qty = BigInt(fill.qty);
      const priceUsd = Number(fill.price) / PRICE_SCALE;
      a.heldQty += qty;
      a.boughtQty += qty;
      a.boughtSpendUsd += (Number(qty) / QTY_SCALE) * priceUsd;
      if (a.twapInFlight) {
        a.twapCount += 1;
        a.twapInFlight = false;
      }
    } else {
      // Every sell this bot sends is an exit or flatten sell.
      if (fill.status === 'filled') {
        a.heldQty -= BigInt(fill.qty);
        s.exitRemaining[sym] -= BigInt(fill.qty);
      }
      if (fill.client_id.startsWith('f')) s.exitMode = 'none';
      else if (fill.status !== 'filled' && s.exitMode !== 'none') {
        // Rejected exit piece: send it again next batch.
        s.exitSent = Math.max(0, s.exitSent - 1);
      }
    }
  }
}

function startExit(fractionNumerator: bigint, fractionDenominator: bigint, pieces: number, mode: 'bank' | 'end'): void {
  s.exitMode = mode;
  s.exitTotal = pieces;
  s.exitSent = 0;
  for (const sym of SYMBOLS) {
    const qtyToSell = (s.assets[sym].heldQty * fractionNumerator) / fractionDenominator;
    s.exitRemaining[sym] = qtyToSell;
    s.exitPieceQty[sym] = qtyToSell / BigInt(pieces);
  }
}

function nextExitOrders(): OrderInput[] {
  const orders: OrderInput[] = [];
  if (s.exitSent >= s.exitTotal) return orders;
  s.exitSent += 1;
  const isLast = s.exitSent >= s.exitTotal;
  for (const sym of SYMBOLS) {
    const a = s.assets[sym];
    if (s.exitRemaining[sym] <= 0n || a.heldQty <= 0n) continue;
    const qty = isLast
      ? (s.exitRemaining[sym] < a.heldQty ? s.exitRemaining[sym] : a.heldQty)
      : (s.exitPieceQty[sym] < a.heldQty ? s.exitPieceQty[sym] : a.heldQty);
    s.exitCounter[sym] += 1;
    orders.push({
      side: 'sell',
      symbol: sym,
      qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: `x${sym}${s.exitCounter[sym]}`,
    });
  }
  return orders;
}

function portfolioGainBps(state: BarsState): number {
  let heldValueUsd = 0;
  let heldCostUsd = 0;
  for (const sym of SYMBOLS) {
    const a = s.assets[sym];
    if (a.heldQty <= 0n || a.boughtQty <= 0n) continue;
    const close = state.close(sym);
    if (close === null) continue;
    const closeUsd = Number(close) / PRICE_SCALE;
    const avgEntryUsd = a.boughtSpendUsd / (Number(a.boughtQty) / QTY_SCALE);
    const heldTokens = Number(a.heldQty) / QTY_SCALE;
    heldValueUsd += heldTokens * closeUsd;
    heldCostUsd += heldTokens * avgEntryUsd;
  }
  return heldCostUsd > 0 ? (heldValueUsd / heldCostUsd - 1) * 10_000 : 0;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  applyFills(batch.fills);

  const equityUsd = Number(state.equity) / Number(MICRO);
  if (equityUsd > s.peakEquityUsd) s.peakEquityUsd = equityUsd;
  const drawdown = (s.peakEquityUsd - equityUsd) / s.peakEquityUsd;

  // Drawdown guard: flatten everything at once, interrupting any bank/end
  // exit already in progress (its remaining pieces are discarded).
  if (drawdown > MAX_DD && totalHeldQty() > 0n && s.exitMode !== 'flat') {
    s.exitMode = 'flat';
    for (const sym of SYMBOLS) {
      s.exitRemaining[sym] = 0n;
      s.assets[sym].twapCount = TWAP_PIECES;
    }
    s.exitSent = 0;
    s.exitTotal = 0;
    return SYMBOLS.filter((sym) => s.assets[sym].heldQty > 0n).map((sym) => ({
      side: 'sell' as const,
      symbol: sym,
      qty: s.assets[sym].heldQty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: `f${sym}`,
    }));
  }
  if (s.exitMode === 'flat') return [];

  // An exit in progress: one sell per asset per batch.
  if (s.exitMode === 'bank' || s.exitMode === 'end') {
    const orders = nextExitOrders();
    if (orders.length > 0) return orders;
    if (totalHeldQty() <= 0n || SYMBOLS.every((sym) => s.exitRemaining[sym] <= 0n)) s.exitMode = 'none';
    return [];
  }

  // Bank trigger, only once TWAP is complete and something is held.
  const twapDone = SYMBOLS.every((sym) => s.assets[sym].twapCount >= TWAP_PIECES);
  if (twapDone && totalHeldQty() > 0n) {
    const gainBps = portfolioGainBps(state);
    if (!s.banked && batch.seq >= L1_BAR && gainBps >= L1_BPS) {
      // Bank half the position, keep the rest riding to the end.
      s.banked = true;
      startExit(1n, 2n, BANK_PIECES, 'bank');
      const orders = nextExitOrders();
      if (orders.length > 0) return orders;
    } else if (batch.seq >= EXIT_START_BAR) {
      startExit(1n, 1n, EXIT_PIECES, 'end');
      const orders = nextExitOrders();
      if (orders.length > 0) return orders;
    }
  }

  // TWAP entry: one $12.50 piece per asset per batch until all twenty
  // are filled for that asset.
  const orders: OrderInput[] = [];
  for (const sym of SYMBOLS) {
    const a = s.assets[sym];
    if (
      a.twapCount < TWAP_PIECES &&
      !a.twapInFlight &&
      state.close(sym) !== null &&
      state.cash >= PIECE_PER_ASSET_MICRO
    ) {
      a.twapInFlight = true;
      const clientId =
        a.twapTries === 0 ? `t${sym}${a.twapCount}` : `t${sym}${a.twapCount}r${a.twapTries}`;
      a.twapTries += 1;
      orders.push({
        side: 'buy',
        symbol: sym,
        notional_quote_units: PIECE_PER_ASSET_MICRO,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: clientId,
      });
    }
  }
  return orders;
}

await runBars({ onBatch });
