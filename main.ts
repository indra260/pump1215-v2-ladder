// Crowd-Confirmed Ladder: a deterministic pump.fun paper-trading bot.
//
// Thesis: most fresh bonding curves bleed, so spend a small paced probe
// budget only on coins that already show a real crowd (five distinct
// buyers, price near its peak, creator still holding), bank half of the
// first bounce early, cut losers at 0.93x, and pyramid extra size only
// into positions that have already proven themselves. There is no fixed
// take-profit: winners ride a trailing stop so the right tail stays open.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const PROBE_LAMPORTS = 22_000_000n; // 0.022 SOL
const ADD_LAMPORTS = 48_400_000n; // 2.2x the probe, winners only
const PROBE_BUDGET = 28;
const PROBE_COOLDOWN_SLOTS = 1500;
const PACE_SPAN_SLOTS = 80_000; // spread probes over most of the 6h window
const RESCUE_AFTER_SLOTS = 60_000;
const RESCUE_NEED = 22; // guardrail is 20 round trips; keep a margin
const MIN_BUYERS = 5;
const REAL_LO_SOL = 1;
const REAL_HI_SOL = 22;
const PEAK_FLOOR = 0.88; // entry price at least 88% of the coin's peak
const HARD_STOP = 0.93;
const SLICE_AT = 1.16;
const SLICE_FRACTION = 0.6;
const TRAIL = 0.89;
const TIME_STOP_SLOTS = 20_000;
const TIME_STOP_REL = 1.25;
const ADD_AT = 1.3;
const ADD_STEP = 1.2;
const ADD_MIN_REAL_SOL = 8;
const MAX_ADDS = 4;
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 5000;

interface CoinView {
  creator: string | null;
  buyers: Set<string>;
  creatorSold: boolean;
  peakPrice: number;
  complete: boolean;
}

interface HeldMeta {
  entryPrice: number;
  peakPrice: number;
  banked: boolean;
  adds: number;
  lastAddPrice: number;
  bornSlot: number;
}

const coins = new Map<string, CoinView>();
const held = new Map<string, HeldMeta>();
const soldMints = new Set<string>();
let firstSlot = -1;
let probesSent = 0;
let lastProbeSlot = -1_000_000_000;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / 1e9 : 0;
}

function view(mint: string): CoinView {
  let v = coins.get(mint);
  if (!v) {
    v = { creator: null, buyers: new Set(), creatorSold: false, peakPrice: 0, complete: false };
    coins.set(mint, v);
  }
  return v;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      const tokens = Number(fill.token_amount);
      const spent = Number(fill.quote_lamports);
      if (tokens > 0 && !held.has(fill.mint)) {
        const px = spent / tokens;
        held.set(fill.mint, {
          entryPrice: px,
          peakPrice: px,
          banked: false,
          adds: 0,
          lastAddPrice: px,
          bornSlot: fill.slot,
        });
      }
    } else {
      soldMints.add(fill.mint);
      if (!state.positions.has(fill.mint)) held.delete(fill.mint);
    }
  }
  for (const event of batch.events) {
    const v = view(event.mint);
    if (event.event === 'CreateEvent') {
      v.creator = event.creator;
    } else if (event.event === 'TradeEvent') {
      if (v.creator === null) v.creator = event.creator;
      if (event.is_buy) v.buyers.add(event.user);
      else if (event.user === v.creator) v.creatorSold = true;
      touched.push(event.mint);
    } else {
      v.complete = true;
    }
    const px = priceOf(state, event.mint);
    if (px > v.peakPrice) v.peakPrice = px;
  }
  return touched;
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function managePositions(state: BotState, orders: OrderInput[]): void {
  for (const [mint, meta] of held) {
    const position = state.positions.get(mint);
    const v = coins.get(mint);
    if (!position || !v || v.complete) continue;
    if (pendingSide(state, mint, 'sell')) continue;
    const px = priceOf(state, mint);
    if (px <= 0 || meta.entryPrice <= 0) continue;
    if (px > meta.peakPrice) meta.peakPrice = px;
    const rel = px / meta.entryPrice;
    const sellAll = (): void => {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    };
    if (v.creatorSold) { sellAll(); continue; }
    if (rel <= HARD_STOP) { sellAll(); continue; }
    if (!meta.banked && rel >= SLICE_AT) {
      meta.banked = true;
      const half = (position.token_amount * BigInt(Math.round(SLICE_FRACTION * 1000))) / 1000n;
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
      continue;
    }
    if (meta.banked && px <= TRAIL * meta.peakPrice) { sellAll(); continue; }
    if (state.slot - meta.bornSlot >= TIME_STOP_SLOTS && rel < TIME_STOP_REL) {
      sellAll();
      continue;
    }
    if (
      meta.banked &&
      meta.adds < MAX_ADDS &&
      rel >= ADD_AT &&
      px >= ADD_STEP * meta.lastAddPrice &&
      realSol(state, mint) >= ADD_MIN_REAL_SOL &&
      !pendingSide(state, mint, 'buy') &&
      ADD_LAMPORTS <= state.maxBuyLamports(mint)
    ) {
      meta.adds += 1;
      meta.lastAddPrice = px;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: ADD_LAMPORTS,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }
}

function maybeProbe(state: BotState, touched: string[], orders: OrderInput[]): void {
  const elapsed = state.slot - firstSlot;
  const rescue =
    elapsed >= RESCUE_AFTER_SLOTS && soldMints.size + held.size < RESCUE_NEED;
  if (probesSent >= PROBE_BUDGET) return;
  if (elapsed > PACE_SPAN_SLOTS && !rescue) return;
  if (state.slot - lastProbeSlot < PROBE_COOLDOWN_SLOTS) return;
  if (!rescue) {
    const allowed =
      PROBE_BUDGET * Math.min(1, (elapsed + PROBE_COOLDOWN_SLOTS) / PACE_SPAN_SLOTS);
    if (probesSent >= allowed + 1) return;
  }
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;

  let best: { mint: string; buyers: number; real: number } | null = null;
  for (const mint of new Set(touched)) {
    if (held.has(mint) || state.positions.has(mint)) continue;
    if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
    const v = coins.get(mint);
    if (!v || v.complete || v.creatorSold) continue;
    const real = realSol(state, mint);
    const px = priceOf(state, mint);
    const buyers = v.buyers.size;
    const ok = rescue
      ? real >= 0.5 && real <= 40 && buyers >= 2 && px >= 0.8 * v.peakPrice
      : real >= REAL_LO_SOL &&
        real <= REAL_HI_SOL &&
        buyers >= MIN_BUYERS &&
        px >= PEAK_FLOOR * v.peakPrice;
    if (!ok) continue;
    if (PROBE_LAMPORTS > state.maxBuyLamports(mint)) continue;
    if (!best || buyers > best.buyers || (buyers === best.buyers && real > best.real)) {
      best = { mint, buyers, real };
    }
  }
  if (!best) return;
  probesSent += 1;
  lastProbeSlot = state.slot;
  orders.push({
    side: 'buy',
    mint: best.mint,
    quote_lamports: PROBE_LAMPORTS,
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = ingest(state, batch);
    const orders: OrderInput[] = [];
    managePositions(state, orders);
    maybeProbe(state, touched, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
