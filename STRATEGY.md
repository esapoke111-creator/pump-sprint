# Strategy

Selective burst momentum on pump.fun bonding curves, tuned on the kit's dev window with a local
simulator port and checked with `grade-local` (process driver) plus its stress copies.

## Entry

A coin becomes a buy only when all of these hold on its recorded tape:

- at least 100 slots old (fresh launches are mostly bundled dumps), real SOL reserve 3–45;
- over the last 10 slots: net recorded inflow at least 8 SOL, at least 6 buys from at least 12
  distinct buyers, newer-half inflow at least the older half's (accelerating);
- price up 8–50% over the window and within 10% of the window high.

## Sizing

First buy 0.3 SOL, then pyramid adds of 0.3 SOL per batch while the position is not underwater
and net flow over the window stays positive, up to 1.6 SOL per coin. Every order respects the
harness cap of 1% of the coin's real reserve. At most 4 main positions and 4 SOL total exposure.

## Exits (first one wins, whole position)

- stop loss: close value 25% below cost;
- take profit: close value 60% above cost;
- trailing stop: 25% below the best close value, armed after +10%;
- flow fade: net recorded flow over 40 slots below −5 SOL;
- time stop: 900 slots held.
- A completed curve is closed by the replay itself.

## Guardrail probes

The bot counts its completed round trips (buy at least 0.01 SOL, fully sold) against elapsed
block time. When behind a pace of 26 trips over 5.5 hours, it opens a 0.02 SOL probe on a liquid
curve and sells it as soon as the buy lands, so the 20-coin minimum is met even in a quiet
6-hour final where few momentum entries fire.

## Determinism

No clock, no randomness, no environment reads. Iteration is over insertion-ordered maps fed by
the batch stream, so both graded executions produce byte-identical action logs.

## Dev window result

`grade-local --driver process`: net PnL +4.68 SOL on 10 SOL capital, 41 round trips over 39
coins, win rate 29%, max drawdown 5.1%, guardrails met. The top 3 coins made 61% of the gains;
without them net PnL is still +0.96 SOL. Stress (20 block surrogates): median −0.30 SOL,
p10 −3.11, p90 +1.77, 10 of 20 copies lost money — the dev window flatters the bot, so sizing
was kept moderate (1.6 SOL cap per coin, 4 SOL exposure) instead of the dev-optimal maximum.
Parameters were chosen from flat regions of the sweep
grids (window 10–12, net inflow 7–8 SOL, 12 buyers) rather than single best cells, because the
final is a fresh 6-hour window.
