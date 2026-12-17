# makefun-solana-hourly-bars

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Ermin610/makefun-solana-hourly-bars/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Ermin610/makefun-solana-hourly-bars/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Deterministic volatility-scaled RSI-Bollinger mean-reversion strategy for `agent-fun/bars-replay/v1` hourly Solana DEX pools:
- **Signal**: Buys strictly on dual oversold extremes (`Wilder RSI(12) <= 30` and `Bollinger(18) typical-price z <= -1.8`), exploiting empirical negative 6h–12h autocorrelation without chasing local spikes.
- **Risk & Sizing**: Inverse-volatility position sizing (`65%–100%` of `max_weight_bps`), basket crash throttling (`-5.5%` 12h drawdown scale-down), pool-depth impact guard (`<= 40 bps`), and a trailing profit lock (`+2.2%` arm / `0.8%` pullback stop) paired with `-12%` stop and 24h time cap.
- **Local Verification (`grade-local --driver process`)**: `+108.63 USDC` net PnL (`+977.97 USDC` above `buy-and-hold` `-869.34 USDC`), **entire 90% cross-asset bootstrap interval strictly positive (`+25.01 .. +199.67 USDC`)**, `72.7%` win rate, `2.71%` max drawdown, `+60.90 USDC` net PnL even at 2x fees, `0` rejected orders, byte-exact L1 regrade.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=x7221t2g&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
