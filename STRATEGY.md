# Strategy: early-reserve sniper with paced probes

## What it does

An autonomous paper-trading agent for pump.fun bonding curves. On every batch
(one per slot) it reads the slot's events, updates what it knows about each
launch, manages open positions, and answers with its orders for that batch.

## Sniper entries

A launch qualifies only while it is at most 3 slots old and:

- its real SOL reserve is between **8 and 25 SOL**,
- at most **2 distinct non-creator buyers** have bought so far,
- the creator has bought at most **0.5 SOL** in total,
- the creator has **not sold**.

It buys `min(0.2 SOL, 1% of real reserve)` — the harness caps any batch's buys
on one mint at 1% of its real reserve, so the stake is effectively cap-bound.
At most 5 positions are open at once; a buy needs cash for the stake plus the
transaction fee.

## Exits

- **Take profit:** sell everything when the position's marked value reaches
  **+25%** over its cost (fees included).
- **Creator sell:** sell everything the moment the creator sells any amount.
- **Max hold:** sell everything after **30 slots** (~12 seconds).

No stop loss: the take-profit and the short hold do the risk work, and the
stake is small.

## Probes (guardrail)

The guardrail needs a round trip of at least 0.01 SOL on at least 20 distinct
coins. Launches the sniper passes over become probe candidates once their
3-slot sniper window closes. The bot fires tiny probe buys
(`min(0.02 SOL, 1% cap)`, never below 0.01 SOL) on candidates aged 4–10 slots
with at least 1 SOL of real reserve, paced to about **25 probes across the
54,000 slots (~6 hours)** of the final window, and sells each probe the moment
its buy fills. Probes are deliberately cheap: worst case they cost a few
hundredths of a SOL in fees across the whole run.

## Determinism

No clock, no randomness, no network. Every decision follows from the hello
message and the batches, so the two grading executions produce identical
action logs.

## Costs

Each order pays the base + priority fee (0.000105 SOL). Curve fees are about
0.95% protocol + 0.30% creator per trade. A sniper round trip therefore needs
roughly +1.3% of price move plus fees to break even; the +25% take-profit
target leaves ample margin.
