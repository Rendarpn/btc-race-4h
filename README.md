# btc-race-4h

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Rendarpn/btc-race-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Rendarpn/btc-race-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

DRIFTLINE: a slow trend-following cbBTC scalping bot for make.fun's "BTC scalp race on 1-minute bars" bounty. It trades Coinbase Wrapped BTC against USDC on 1-minute on-chain bars with $1,000 of paper money — simulation only, no real money is traded.

The strategy: a long EMA pair (fast 12, slow 36) with a 5 bps hysteresis band reads the regime; entries and exits are chunked into small orders so each fill stays cheap against the pool depth; a take-profit banks half a run at +80 bps over cost, a trailing stop exits everything when the close falls 40 bps below the highest close since entry, a 6-bar cooldown follows every full exit, and a 10% equity circuit breaker stops trading for the rest of the window. See TEST-REPORT.md for the backtest numbers.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (one JSON line per minute bar, one reply per batch). Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=tybbfbne&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
