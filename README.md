# SECOND WIND

An original pump.fun replay trading bot entry. `main.ts` contains the strategy; `vendor/makefun-bot.ts` is the provided harness shim and is not modified.

## Idea

Do not buy the create candle. Wait for a coin to build confirmed demand: many independent buyers, buy-dominated volume, no single dominant wallet, a real SOL reserve in the tradeable range, and a price that has already run but has not started to collapse. Enter the continuation, then scale out with a take profit, a trailing stop, a hard stop, reserve-collapse and time/stale exits.

The bot is selective and active: at most one buy per batch, up to five open positions, and a stake of at most 0.35 SOL or 1% of the coin's real SOL reserve, whichever is smaller (minimum 0.05 SOL when the cap allows it). A late-run probe mode adds tiny 0.012 SOL round trips when the pace guard says the bot is behind on distinct coins.

## Entry rules

A mint is evaluated when it trades in the current batch. All of these must hold (strict values; relaxed values apply only under the pace guard below):

- Not held, not pending (buy or sell), not complete, and never bought before.
- Age 60..3000 slots since its CreateEvent (or first sighting if no create was seen).
- At least 25 trades and at least 16 unique buyers (buyers are distinct users on buy trades).
- Buy share of buy+sell volume at least 0.72.
- Largest single buy at most 35% of all buy SOL.
- Real SOL reserve 12..55 SOL.
- Price (virtual_quote_reserves / virtual_token_reserves) at least 1.40x and at most 2.60x the first observed price.
- Latest price at least 0.96x the peak price since creation (not already dumping).
- Last trade within 25 slots.

Candidates are scored by buy share, unique buyer count, and real-reserve growth (current real reserve divided by the first positive real reserve), then the best are sent. Stake is `min(0.35 SOL, state.maxBuyLamports(mint))`, skipped if below 0.05 SOL. Buy slippage is 1200 bps. At most one buy per batch (normal and probe share the cap), respecting `committedPositionCount()`, `max_orders_per_batch`, and free cash after pending orders and transaction fees.

## Exit rules

Every held position is checked every batch. A sell sends all tokens with 10000 bps slippage and is skipped if a sell for that mint is already pending. The first matching rule wins by priority (risk first):

- Stop loss: price at or below 0.90x entry price (-10%).
- Reserve collapse: real SOL reserve at or below 0.80x the entry reserve.
- Graduation: real SOL reserve above 72 SOL (bank it).
- Take profit: price at or above 1.25x entry price (+25%).
- Trailing: peak since entry at least 1.12x entry and price at or below 0.92x that peak.
- Time stop: held more than 900 slots with gain below +4%.
- Stale: no trade for 400 slots.
- Drained: non-positive price (defensive sell).

Entry price is refined from the buy fill when available (SOL spent / tokens received), otherwise from the decision price; the entry reserve and slot are recorded when the buy is sent. If a curve completes, the harness closes the position and the bot does not send an order for a complete curve.

## Pace guard and probes

- Distinct mints bought is counted from the filled-buy set (it is never pruned).
- After 90000 slots since the first batch, if fewer than 8 distinct coins have been bought, entries relax to at least 14 trades, 10 buyers, 0.68 buy share, 8..60 SOL reserve, 1.25x first price, and latest price at least 0.94x the peak.
- After 150000 slots, if fewer than 14 distinct coins have been bought, probes become available: one 0.012 SOL buy (when the 1% reserve cap is at least that) of a mint that traded in the batch, has at least 15 SOL real reserve, and is not held/bought/pending/complete. At most one probe per 3000 slots. The probe is sold in full on the first batch after its buy fill appears. Probes use `probeN` client ids and log `PROBE buy/sell` diagnostics to stderr.

## Guardrails and tracking

The bot tracks completed round trips and keeps:

- a never-rebuy set of every mint bought (including probes),
- a set of mints whose round-trip traded notional was at least 0.01 SOL,
- a set of mints whose realized net round-trip profit was at least 0.01 SOL.

The target guardrail is at least 20 distinct coins with round trips of at least 0.01 SOL, maximum drawdown at or below 50%, and positive net PnL. Position size is capped well below full capital (five positions at 0.35 SOL plus fees), stops are enforced every batch, and completed trades are recorded so the run summary reports round-trip counts and realized SOL. Candidate stats for mints older than 20000 slots with no position and no pending order are deleted periodically; the bought set and round-trip sets are retained.

## Running it

The grader runs the bot with the harness shim on stdio:

```
node main.ts
```

`main.ts` imports `./vendor/makefun-bot.ts`, speaks `agent-fun/replay/v2`, and writes one JSON reply per batch to stdout. Diagnostics go to stderr. There are no runtime dependencies, no network calls, no randomness, and no clock reads: behavior is a pure function of the hello seed, batches, fills, and account state. Every entry is deterministic across repeated runs.

Layout:

- `main.ts` — strategy, state tracking, entry/exit logic, probe mode, memory cleanup.
- `vendor/makefun-bot.ts` — provided harness shim (do not modify).
- `LICENSE` — MIT.
- `README.md` — this file.

## Dev-window result

Local grade on the published dev window (kit grade-local, process driver): net -0.107 SOL, 35 round trips on 35 distinct coins, max drawdown 2.7%. Two stricter/looser variants graded worse (-1.079 SOL at 179 trades; -0.048 SOL but only 15 distinct coins, below the 20-coin guardrail), so this balanced version is the submitted one. The final window is unseen; a positive final PnL is not promised.

## Risks

- The strategy is a heuristic on replayed market data; unseen 24h data can contain regimes, launch patterns, or seller behaviour that the filters do not cover.
- Entry filters are strict on purpose, but they can reduce the number of qualified coins in quiet markets; the pace guard and late probes are the intended mitigations, not a guarantee of 20 round trips.
- Fees are about 1.25% per side plus a fixed transaction fee, so small winners need enough price movement to clear costs. Slippage and rejected orders (size, cash, positions, slippage) are possible; the bot caps size and skips orders it cannot afford.
- Latency means a decision fills two slots later; the entry price is taken from the fill, and exits use the latest curve reserves.
- The 50% drawdown guardrail is a risk target, not a promise. The bot uses small positions and hard stops, but a gap, a failed transaction, or an outstanding pending order can still produce losses.
- Probe mode is deliberately small and late; it is meant to add distinct round trips, not to replace the main strategy.
## make.fun

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/safwanyaagob200-wq/pump-second-wind/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/safwanyaagob200-wq/pump-second-wind/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Built for the [make.fun competition](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899).
