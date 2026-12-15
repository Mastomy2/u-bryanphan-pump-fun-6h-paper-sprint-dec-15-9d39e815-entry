# Pump.fun 6H Paper Sprint — selective momentum bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Mastomy2/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Mastomy2/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Competition: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815

Deterministic paper-trading bot for the `pumpfun-replay` / `pumpfun-forward-6h`
template, ranked by net PnL. No network, no randomness, no clock reads;
`vendor/makefun-bot.ts` is the kit SDK shim, copied as instructed.

## Strategy

Most new pump.fun curves die, so the bot is deliberately selective. It only
buys a curve that has already proved demand:

- real SOL reserve of at least 3 SOL, at least 30 trades and 12 distinct buyers;
- recent (~250 slot) buy volume of at least 1.5 SOL, at least 2.5x recent
  sell volume, from at least 10 distinct buyers, with no single wallet
  providing more than half the bid;
- price up 15%–100% from first sight (rising, not parabolic), within 18% of
  its peak, and still rising versus ~200 slots ago.

Sizing is conservative: at most 0.02 SOL per coin and never above 92% of the
harness size cap (1% of real reserve), at most 5 open positions, each mint
bought at most once. On-chain pumps on this template are largely over within
a few slots — faster than the 2-slot fill latency — so the bot deliberately
trades small and exits fast rather than chasing the initial spike.

Exits are mechanical, valued on estimated constant-product sell proceeds net
of fees: stop-loss at −8%, sell half at +15% then a 22% trailing stop on the
rest, full exit at +120%, exit when recent sell flow flips dominant, and time
exits (stale after ~300 slots without progress, hard exit ~900 slots) so
capital rotates enough to clear the 20-coin round-trip guardrail. If the
buying pace falls behind that guardrail, entry thresholds relax one notch;
sizing never does.

## Run

`node main.ts` — speaks the `agent-fun/replay/v2` protocol on stdin/stdout.
