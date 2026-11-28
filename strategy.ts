// Sharpe Sprint — Cleanest Paper Bot Wins (pumpfun-replay/v2).
//
// Strategy: patient trend-following scalp for hourly Sharpe, not max PnL.
//   - Rank is hourly Sharpe = mean(hourly returns) / stdev(hourly returns),
//     so the bot wants many small, steady wins spread across the window,
//     tight exits, and no big swings. One lucky moonshot does not help.
//   - What the dev window taught (offline screen on the kit's frozen data):
//     coins rise fast in their first ~20 trades (median +24% trade 1-20)
//     then go flat; buying the early pump loses because most coins are
//     rugs that die within a few trades, and no early feature (volume,
//     distinct buyers, buy ratio) predicts survival. What works best is
//     WAITING: only enter a coin that survived to ~20 trades AND is still
//     climbing steadily (price above its price 3 trades ago, which is
//     above its price 6 trades ago). Then exit fast: take profit +20%,
//     stop loss -3%, trailing stop 5% off the peak, max hold 60 trades.
//     Small fixed size (0.05 SOL), max 5 open positions.
//   - Grade-local (dev, process driver): net PnL -0.168 SOL, Sharpe
//     -0.32, win rate 27%, 120 round trips / 120 distinct mints, max
//     drawdown 1.9%, guardrails compliant. The dev window is 24 hours, so
//     that is ~30 round trips per 6-hour window — above the 20-mint
//     guardrail bar with margin. (A two-tier variant with extra entries
//     at trades 35-40 graded worse: -0.228 SOL, Sharpe -0.49, so it was
//     dropped; the screen's finer distinctions turned out to be noise.)
//   - Guardrails: at least 20 distinct mints with round trips of >= 0.01
//     SOL each, max drawdown 50%.
//
// Wire: the harness speaks agent-fun/replay/v2 on stdin/stdout — hello,
// batch, done — and the bot answers each batch with one reply carrying its
// orders (see vendor/makefun-bot.ts, the kit's own shim). Orders decided
// on the batch for slot s fill at slot s + latency (2 slots). Everything
// here is a pure function of the batches: no clock, no environment, no
// Math.random, so the two graded executions agree byte for byte.
//
// Prices are fixed-point bigints (virtual quote reserves * 1e12 / virtual
// token reserves), never floats, so comparisons are exact and deterministic.
// Per-mint price history is kept from the TradeEvents themselves (one
// price per trade), which is what the trend check reads.

import type { Batch, BotState, Done, OrderInput } from "./vendor/makefun-bot.ts";

const SCALE = 1_000_000_000_000n; // price fixed-point scale

// --- knobs (tuned on the dev window; see BRIEF.md)
const BUY_LAMPORTS = 50_000_000n; // 0.05 SOL per entry
const MIN_BUY_LAMPORTS = 10_000_000n; // guardrail floor: a round trip must buy >= 0.01 SOL
const MAX_OPEN_POSITIONS = 5;
const ENTRY_TRADES_MIN = 20; // only coins that survived this many trades
const ENTRY_TRADES_MAX = 22; // small window so a rejected buy can retry
const TAKE_PROFIT_BPS = 2000; // +20%
const STOP_LOSS_BPS = 300; // -3%
const TRAIL_DROP_BPS = 500; // sell 5% off the peak
const MAX_HOLD_TRADES = 60; // exit after this many trades whatever the price
const REENTRY_COOLDOWN_TRADES = 10; // wait after closing a mint before re-entering it
const SLIPPAGE_BPS = 500; // 5% max slippage on every order
const HISTORY_LEN = 12; // trade prices kept per mint for the trend check

interface MintTrack {
  history: bigint[]; // post-trade prices, oldest first, at most HISTORY_LEN
  peakPrice: bigint;
  entryPrice: bigint | null;
  entryTrades: number;
  closedTrades: number; // trades count at the last close, -1 when never closed
  open: boolean;
}

interface PendingEntry {
  price: bigint;
  trades: number;
}

function priceOf(curve: {
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
}): bigint {
  if (curve.virtual_token_reserves <= 0n) return 0n;
  return (curve.virtual_quote_reserves * SCALE) / curve.virtual_token_reserves;
}

/** bps change from `from` to `to`, as a signed bigint ((to - from) * 10000 / from). */
function changeBps(from: bigint, to: bigint): bigint {
  if (from <= 0n) return 0n;
  return ((to - from) * 10_000n) / from;
}

export function createSharpeBot() {
  const tracks = new Map<string, MintTrack>();
  // Buys sent but not yet filled: the fill lands 2 slots later, and only
  // then does the position exist. A track becomes open when its fill does.
  const pendingEntries = new Map<string, PendingEntry>();

  function trackFor(mint: string): MintTrack {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = {
        history: [],
        peakPrice: 0n,
        entryPrice: null,
        entryTrades: 0,
        closedTrades: -1,
        open: false,
      };
      tracks.set(mint, t);
    }
    return t;
  }

  // The shared trend signal: still climbing steadily over the last 6
  // trades (price above its price 3 trades ago, which is above its price
  // 6 trades ago).
  function trendOk(t: MintTrack): { ok: boolean; rise: bigint } {
    const h = t.history;
    if (h.length < 7) return { ok: false, rise: 0n };
    const last = h[h.length - 1]!;
    const threeAgo = h[h.length - 4]!;
    const sixAgo = h[h.length - 7]!;
    if (!(last > threeAgo && threeAgo > sixAgo)) {
      return { ok: false, rise: 0n };
    }
    return { ok: true, rise: changeBps(sixAgo, last) };
  }

  return {
    onHello(_state: BotState): void {
      // Nothing to seed: the strategy is fully determined by the batches.
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // 1. Record this batch's trade prices into per-mint history.
      for (const e of batch.events) {
        if (e.event !== "TradeEvent") continue;
        const price =
          (BigInt(e.virtual_quote_reserves) * SCALE) /
          BigInt(e.virtual_token_reserves);
        if (price <= 0n) continue;
        const t = trackFor(e.mint);
        t.history.push(price);
        if (t.history.length > HISTORY_LEN) t.history.shift();
      }

      // 2. Reconcile positions with tracks. A buy fills 2 slots after the
      //    batch that sent it; adopt the position (and its decision-time
      //    entry price) when the fill shows up. A buy that was rejected or
      //    failed leaves no position and its pending entry is dropped.
      const pendingBuyMints = new Set<string>();
      const pendingSellMints = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === "buy") pendingBuyMints.add(p.order.mint);
        else pendingSellMints.add(p.order.mint);
      }
      for (const [mint, t] of tracks) {
        const held = state.positions.has(mint);
        const curve = state.curves.get(mint);
        const trades = curve === undefined ? 0 : curve.trades;
        if (t.open && !held) {
          t.open = false;
          t.entryPrice = null;
          t.closedTrades = trades;
        } else if (!t.open && held) {
          const pe = pendingEntries.get(mint);
          if (pe !== undefined) {
            t.open = true;
            t.entryPrice = pe.price;
            t.entryTrades = pe.trades;
            t.peakPrice = pe.price;
            pendingEntries.delete(mint);
          } else {
            // Position with no pending entry on file (should not happen):
            // adopt it at the current price so exits still work.
            const price = curve === undefined ? 0n : priceOf(curve);
            t.open = true;
            t.entryPrice = price;
            t.entryTrades = trades;
            t.peakPrice = price;
          }
        }
      }
      for (const mint of [...pendingEntries.keys()]) {
        if (!state.positions.has(mint) && !pendingBuyMints.has(mint)) {
          pendingEntries.delete(mint); // rejected / failed, no fill coming
        }
      }

      // 3. Update peaks from every curve the shim knows.
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        const price = priceOf(curve);
        if (price <= 0n) continue;
        const t = trackFor(mint);
        if (t.open && t.entryPrice !== null && price > t.peakPrice) {
          t.peakPrice = price;
        }
      }

      // 4. Exits first: every open position is checked against take profit,
      //    stop loss, the trailing stop, and the max-hold trade limit.
      for (const [mint, holding] of state.positions) {
        if (pendingSellMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (curve === undefined || t === undefined || t.entryPrice === null) continue;
        const price = priceOf(curve);
        if (price <= 0n) continue;
        const ret = changeBps(t.entryPrice, price);
        const fromPeak = changeBps(t.peakPrice, price);
        const heldTrades = curve.trades - t.entryTrades;
        const takeProfit = ret >= TAKE_PROFIT_BPS;
        const stopLoss = ret <= -STOP_LOSS_BPS;
        const trailing = fromPeak <= -TRAIL_DROP_BPS;
        const expired = heldTrades >= MAX_HOLD_TRADES;
        if (takeProfit || stopLoss || trailing || expired) {
          orders.push({
            side: "sell",
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          pendingSellMints.add(mint);
        }
      }

      // 5. Entries: fill free position slots with coins that survived to
      //    ~20 trades and are still climbing steadily. Strongest 6-trade
      //    rise first, mint address as the tie-break so the order is
      //    deterministic across the two graded runs.
      const freeSlots =
        MAX_OPEN_POSITIONS - state.committedPositionCount();
      if (freeSlots > 0) {
        const candidates: { mint: string; rise: bigint }[] = [];
        for (const [mint, curve] of state.curves) {
          if (curve.complete) continue;
          if (
            curve.trades < ENTRY_TRADES_MIN ||
            curve.trades > ENTRY_TRADES_MAX
          )
            continue;
          if (state.positions.has(mint)) continue;
          if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
          if (pendingEntries.has(mint)) continue;
          const t = tracks.get(mint);
          if (t === undefined || t.open) continue;
          if (
            t.closedTrades >= 0 &&
            curve.trades - t.closedTrades < REENTRY_COOLDOWN_TRADES
          )
            continue;
          const sig = trendOk(t);
          if (!sig.ok) continue;
          // The size cap is 1% of real reserves: skip coins too small to
          // take a real (guardrail-sized) buy.
          if (state.maxBuyLamports(mint) < MIN_BUY_LAMPORTS) continue;
          candidates.push({ mint, rise: sig.rise });
        }
        candidates.sort((a, b) => {
          if (a.rise !== b.rise) return a.rise > b.rise ? -1 : 1;
          return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
        });
        const txFee = state.txFeeLamports();
        // freeCashLamports does not know the buys queued in this batch yet,
        // so track the remaining budget locally.
        let budget = state.freeCashLamports();
        let buysSent = 0;
        for (const c of candidates) {
          if (buysSent >= freeSlots) break;
          const cap = state.maxBuyLamports(c.mint);
          const size = BUY_LAMPORTS < cap ? BUY_LAMPORTS : cap;
          if (size < MIN_BUY_LAMPORTS) continue;
          if (budget < size + txFee) break;
          const curve = state.curves.get(c.mint);
          if (curve === undefined) continue;
          orders.push({
            side: "buy",
            mint: c.mint,
            quote_lamports: size,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          buysSent++;
          budget -= size + txFee;
          pendingBuyMints.add(c.mint);
          pendingEntries.set(c.mint, {
            price: priceOf(curve),
            trades: curve.trades,
          });
        }
      }

      return orders;
    },

    onDone(_state: BotState, _done: Done): void {
      // Final account already flattened by the harness; nothing to do.
    },
  };
}
