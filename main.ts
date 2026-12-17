// Bank-and-Ladder v3 — Pump.fun 6H paper sprint.
//
// Thesis: most fresh bonding curves bleed, so probes stay small and strictly
// paced, the first bounce is banked hard (80% at 1.13x), and the only place
// real size goes is a pyramid ladder into coins that already proved they can
// run. There is no fixed take-profit: winners exit on a trailing stop, so the
// right tail stays open while the bleed from dead probes stays bounded.
//
// Deterministic: no clock, no randomness, no network. The same batch stream
// always produces the same orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing and pacing -------------------------------------------------
const PROBE_LAMPORTS = 20_000_000n; // 0.020 SOL per probe
const PROBE_BUDGET = 28; // funnel width: comfortably above the 20-coin guardrail
const PACE_SPAN_SLOTS = 80_000; // probes are spread over roughly this span
const PROBE_COOLDOWN_SLOTS = 2_000; // minimum gap between two probes
const MAX_CONCURRENT = 5; // held plus in-flight positions we allow ourselves

// ---- entry filter -------------------------------------------------------
const REAL_LO_SOL = 1; // real SOL reserve window for a probe
const REAL_HI_SOL = 22;
const MIN_DISTINCT_BUYERS = 5; // a real crowd, not one wallet wash-trading
const MIN_PRICE_OF_PEAK = 0.91; // still near its high, not already dumped

// ---- late rescue lane (only if the guardrail is at risk) ----------------
const RESCUE_AFTER_SLOTS = 60_000;
const RESCUE_NEED = 22; // confirmed round trips + open positions
const RESCUE_REAL_LO_SOL = 0.5;
const RESCUE_REAL_HI_SOL = 40;
const RESCUE_MIN_BUYERS = 2;
const RESCUE_MIN_PRICE_OF_PEAK = 0.8;

// ---- exits --------------------------------------------------------------
const HARD_STOP = 0.93; // cut a probe that falls 7% under entry
const BANK_AT = 1.13; // first bounce: bank most of the position
const BANK_FRACTION_BPS = 8_000n; // 80% banked, 20% rides
const TRAIL_OF_PEAK = 0.89; // after banking, trail 11% under the peak
const TIME_STOP_SLOTS = 20_000; // a position that never moved is dead weight
const TIME_STOP_MAX_REL = 1.25;

// ---- pyramid ladder ------------------------------------------------------
const MAX_ADDS = 4;
const ADD_LAMPORTS = 72_000_000n; // 3.6x the probe, into proven winners only
const ADD_MIN_REL = 1.3; // price at least 1.3x the original entry
const ADD_STEP = 1.2; // and at least 1.2x the previous add
const ADD_MIN_REAL_SOL = 10; // deep enough reserve to absorb the add

const SLIPPAGE_BPS = 10_000; // wide open: latency moves are part of the game
const LAMPORTS = 1_000_000_000;

interface CoinWatch {
  creator: string | null;
  buyers: Set<string>;
  peakPrice: number;
  creatorSold: boolean;
}

interface PositionMeta {
  entryPrice: number;
  peakPrice: number;
  banked: boolean;
  adds: number;
  lastAddPrice: number;
  bornSlot: number;
  costLamports: bigint;
}

const watch = new Map<string, CoinWatch>();
const meta = new Map<string, PositionMeta>();
const roundTripped = new Set<string>();

let firstSlot: number | null = null;
let probesSent = 0;
let lastProbeSlot = -1_000_000_000;

function watchOf(mint: string): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = { creator: null, buyers: new Set(), peakPrice: 0, creatorSold: false };
    watch.set(mint, w);
  }
  return w;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into the per-coin watch table.
    for (const e of batch.events) {
      const w = watchOf(e.mint);
      if (e.event === 'CreateEvent') {
        w.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        if (w.creator === null) w.creator = e.creator;
        if (e.is_buy) w.buyers.add(e.user);
        else if (e.user === w.creator) w.creatorSold = true;
        touched.add(e.mint);
      }
    }
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const w = watchOf(mint);
      if (price > w.peakPrice) w.peakPrice = price;
    }

    // Learn entries and exits from fills. A buy fill fixes the entry price
    // the exits are measured from; a full sell closes the bookkeeping.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const tokens = BigInt(fill.token_amount);
      if (fill.side === 'buy' && tokens > 0n) {
        const price = Number(BigInt(fill.quote_lamports)) / Number(tokens);
        const existing = meta.get(fill.mint);
        if (existing === undefined) {
          meta.set(fill.mint, {
            entryPrice: price,
            peakPrice: price,
            banked: false,
            adds: 0,
            lastAddPrice: price,
            bornSlot: fill.slot,
            costLamports: BigInt(fill.quote_lamports),
          });
        } else {
          existing.costLamports += BigInt(fill.quote_lamports);
          if (price > existing.peakPrice) existing.peakPrice = price;
        }
      } else if (fill.side === 'sell') {
        const m = meta.get(fill.mint);
        if (m !== undefined && m.costLamports >= 10_000_000n) roundTripped.add(fill.mint);
        if (!state.positions.has(fill.mint)) meta.delete(fill.mint);
      }
    }

    const pendingMints = new Set<string>();
    const pendingBuys = new Set<string>();
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
      if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
    }
    const orderRoom = () => orders.length < state.hello.caps.max_orders_per_batch;

    // Manage open positions: cut losers, bank the bounce, trail winners,
    // ladder into strength. One decision per position per batch.
    for (const [mint, holding] of state.positions) {
      const m = meta.get(mint);
      const curve = state.curves.get(mint);
      if (m === undefined || curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint) || !orderRoom()) continue;
      if (curve.virtual_token_reserves === 0n) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (price > m.peakPrice) m.peakPrice = price;
      const rel = m.entryPrice > 0 ? price / m.entryPrice : 0;
      const w = watchOf(mint);
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;

      const sellAll = () =>
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });

      if (w.creatorSold) {
        sellAll(); // the creator is exiting; do not be the last one holding
        continue;
      }
      if (rel <= HARD_STOP) {
        sellAll();
        continue;
      }
      if (!m.banked && rel >= BANK_AT) {
        m.banked = true;
        const slice = (holding.token_amount * BANK_FRACTION_BPS) / 10_000n;
        if (slice > 0n) {
          orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: SLIPPAGE_BPS });
        }
        continue;
      }
      if (m.banked && price <= TRAIL_OF_PEAK * m.peakPrice) {
        sellAll();
        continue;
      }
      if (slot - m.bornSlot >= TIME_STOP_SLOTS && rel < TIME_STOP_MAX_REL) {
        sellAll();
        continue;
      }
      if (
        m.banked &&
        m.adds < MAX_ADDS &&
        rel >= ADD_MIN_REL &&
        price >= ADD_STEP * m.lastAddPrice &&
        realSol >= ADD_MIN_REAL_SOL
      ) {
        const cap = state.maxBuyLamports(mint);
        const amount = ADD_LAMPORTS < cap ? ADD_LAMPORTS : cap;
        if (amount >= 10_000_000n && state.freeCashLamports() >= amount + state.txFeeLamports()) {
          m.adds += 1;
          m.lastAddPrice = price;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    }

    // Spend the probe budget: paced, one crowd-confirmed coin at a time.
    const rescue =
      elapsed >= RESCUE_AFTER_SLOTS && roundTripped.size + state.positions.size < RESCUE_NEED;
    let paceOk =
      probesSent < PROBE_BUDGET &&
      (elapsed <= PACE_SPAN_SLOTS || rescue) &&
      slot - lastProbeSlot >= PROBE_COOLDOWN_SLOTS;
    if (paceOk && !rescue) {
      const allowed = PROBE_BUDGET * Math.min(1, (elapsed + PROBE_COOLDOWN_SLOTS) / PACE_SPAN_SLOTS);
      if (probesSent >= allowed + 1) paceOk = false;
    }
    const committed = state.positions.size + pendingBuys.size;
    if (paceOk && committed < MAX_CONCURRENT && orderRoom()) {
      let bestMint: string | null = null;
      let bestBuyers = -1;
      let bestReal = -1;
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.virtual_token_reserves === 0n) continue;
        const w = watchOf(mint);
        if (w.creatorSold) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const buyers = w.buyers.size;
        const lo = rescue ? RESCUE_REAL_LO_SOL : REAL_LO_SOL;
        const hi = rescue ? RESCUE_REAL_HI_SOL : REAL_HI_SOL;
        const minBuyers = rescue ? RESCUE_MIN_BUYERS : MIN_DISTINCT_BUYERS;
        const minOfPeak = rescue ? RESCUE_MIN_PRICE_OF_PEAK : MIN_PRICE_OF_PEAK;
        if (realSol < lo || realSol > hi) continue;
        if (buyers < minBuyers) continue;
        if (w.peakPrice > 0 && price < minOfPeak * w.peakPrice) continue;
        if (state.maxBuyLamports(mint) < PROBE_LAMPORTS) continue;
        if (buyers > bestBuyers || (buyers === bestBuyers && realSol > bestReal)) {
          bestMint = mint;
          bestBuyers = buyers;
          bestReal = realSol;
        }
      }
      if (bestMint !== null && state.freeCashLamports() >= PROBE_LAMPORTS + state.txFeeLamports()) {
        probesSent += 1;
        lastProbeSlot = slot;
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: PROBE_LAMPORTS,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }

    return orders;
  },
});
