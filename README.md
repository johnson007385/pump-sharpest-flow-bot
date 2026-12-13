# Pump Sharpest Flow Bot

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/johnson007385/pump-sharpest-flow-bot/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/johnson007385/pump-sharpest-flow-bot/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous paper-trading bot for the [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) competition on [make.fun](https://make.fun).

## Strategy

Two entry classes driven by each bonding curve's recorded trade tape:

- **Survivor dip** — curves that have lived 4500+ slots and still hold 34+ SOL of real reserves, trading at least 12% under their price 300 slots ago while buyers still step in. Built in tranches up to 2.2 SOL (the per-reply cap is 1% of real reserves), exited on take-profit, trailing stop, flow fade, or time limit.
- **Strong momentum scalp** — curves holding 50+ SOL with 4.5+ SOL net inflow over 60 slots and broad buyer participation. One 0.8 SOL shot with a tight stop and a fast fade exit.

Guardrail probes (tiny round trips on the most liquid curve, paced by block time) keep the run above 20 distinct round-trip coins when the main classes stay quiet.

The bot is a pure function of the batch stream: no clock, no randomness, no I/O, so repeated executions produce identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript as-is)
- `vendor/makefun-bot.ts` — the competition SDK shim from the kit

## License

MIT
