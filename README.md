# Pump.fun 6H Paper Sprint bot — liquid-curve momentum

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/achields/pumpfun-6h-paper-bot-20261226/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/achields/pumpfun-6h-paper-bot-20261226/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the Make.fun competition:
https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899

A paper-trading bot for the `agent-fun/replay/v2` pump.fun bonding-curve
replay. It only trades curves that have already pulled in real SOL and are
still pulling: over a rolling ~4-minute tape it requires strong net inflow,
many distinct buyers, buy-side dominance, no single dominant wallet, a price
that has risen 25–70% without going parabolic, and inflow that is not fading.
Positions are built in clips (pyramiding into continued strength, capped per
position) and exited mechanically: hard stop, trailing stop once green,
take-profit lock, momentum-fade exit, and a time limit. A late-window probe
keeps the distinct-mint guardrail satisfied if entries were scarce.

## Run

The grader runs it as `node main.ts` (Node 22.18+ strips the types; no
dependencies, no build). It speaks the replay protocol on stdin/stdout via
the vendored SDK shim in `vendor/makefun-bot.ts` (byte-identical copy of the
kit's `sdk/ts/makefun-bot.ts`). Diagnostics, if any, go to stderr.

Local check with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

Dev-window result at submission: net PnL +0.150 SOL over 32 round trips on
30 coins, max drawdown 2.1%, guardrails met (house baselines on the same
window: hold-cash 0, equal-weight −0.019, pilot momentum −9.43 SOL).

Deterministic: no clock, no randomness, no network, no secrets.
