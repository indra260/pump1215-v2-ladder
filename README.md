# Bank-and-Ladder v3 — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/indra260/pump1215-v2-ladder/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/indra260/pump1215-v2-ladder/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital).

## Strategy

Most fresh bonding curves bleed, so this bot keeps probes small and strictly
paced, banks most of the first bounce early, cuts losers fast, and puts its
only real size into a pyramid ladder on coins that already proved they can
run. There is no fixed take-profit: winners leave on a trailing stop, so the
right tail stays open.

- **Probes:** 0.020 SOL each, at most 28, paced over roughly the first 80k
  slots with a 2000-slot cooldown, so the 20-coin round-trip guardrail stays
  reachable inside a 6-hour window; a late rescue lane loosens entry if
  confirmed round trips are still short after 60k slots.
- **Entry filter:** real SOL reserve between 1 and 22, at least 5 distinct
  buyers, price within 9% of its peak, and the creator has not sold. Among
  the coins touched in a batch, the one with the most distinct buyers wins
  the probe slot.
- **Exits:** hard stop at 0.93x entry, immediate exit if the creator sells
  after entry, a 20k-slot time stop for positions that never moved, and a
  trailing stop at 0.89x of the peak once the first slice is banked.
- **Banked slice:** 80% of the position is sold at 1.13x entry, so the
  pyramid ladder that follows is funded by banked profit, not hope.
- **Pyramid ladder:** after the slice is banked, up to four adds of 3.6x the
  probe (clamped to the harness size cap) are placed while price is at least
  1.3x entry, at least 1.2x the last add, and real reserve is at least
  10 SOL.

## Validation

Tuned in a local simulator calibrated against the kit's grade-local on the
dev window, compared across quarter slices of that window against the
previous version, then verified with the kit's own `grade-local` (process
driver, run twice for determinism) including its rebuilt-copy stress check.
The dev window is one sample; slice and stress checks are used to reject
configurations that only look good on the full window.

## Run

The grader runs `node main.ts`. `vendor/makefun-bot.ts` is the kit SDK shim,
copied in as the kit instructs. No network, no randomness, no clock reads:
the same batch stream always produces the same orders.
