# Clean Pump.fun 6H Paper Trading Bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Joppy26/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Joppy26/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Bounty: https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280

A deterministic Node 22 bot for the `pumpfun-replay/v2` harness: 10 SOL of paper
capital, at most 5 open positions, orders capped at 100 bps of a curve's real
reserve, 2-slot latency, and roughly 125 bps of curve fees per side.

## Strategy

Two momentum entry types, one entry per coin, small fixed-risk sizes:

- **Early ignition** — a young curve (0.8–6.5 SOL real reserve) whose last ~200
  slots show broad, buy-dominated flow (many distinct buyers, no single whale),
  a rising price that is not yet vertical, and no creator selling. Size at most
  0.06 SOL, wide stop-loss, loose trailing take-profit: most such coins die, a
  few run many multiples.
- **Established momentum** — a curve with 6.5–55 SOL real reserve still
  attracting buy-dominated flow, up over the last ~130 slots but not extended
  far from birth or dumping off its peak. Size 0.09–0.20 SOL by conviction,
  never above the order cap, with a tighter stop and trailing exit.

Exits combine stop-loss, trailing take-profit off the peak net mark, a hard
spike bank, momentum-reversal and creator-dump exits, dead-coin and
drained-reserve exits, and time stops that recycle the five position slots
across many distinct coins so the 20-coin round-trip guardrail is met. Late in
the window, if fewer than 20 distinct round trips are banked, entry filters
loosen at reduced size; equity drawdown first halves, then halts, new risk.

Decisions use only the hello/batch stream and slot numbers: no clock, no
randomness, no network. `main.ts` implements the `agent-fun/replay/v2` wire
protocol inline and runs as `node main.ts`.
