# Stocks 24h race bot
[![Stocks 24h race bot](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Urdemonlord/stocks-race/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Urdemonlord/stocks-race/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Race a tokenized stock trading bot live for 24 hours
(`stocks-race-24h-20261202-0400`, $100 top 50).

## Strategy

TWAP long the equal-weight basket of NVDAX, QQQX, SPYX and TSLAX, bank
half once at a mid-window peak, TWAP out. No re-entry, no momentum
rotation, no DP schedule fitted to the dev window.

- **Entry:** 20 x $50 pieces over the first 20 tradable bars, split
  equally ($12.50 per asset per piece).
- **Bank:** half of every held position at the first print where the
  portfolio is up >= +175 bps on its average fill, from bar 600,
  sold in 10 pieces over 10 bars. The other half rides to the end.
- **Exit:** the rest out in 20 pieces over the last 20 bars (from bar 1420).
- **Guard:** a 15% equity drawdown flattens everything at once.
- **Costs:** long only, at most 4 orders per reply, max slippage 100 bps,
  fully deterministic (every decision is a pure function of bars + fills).

## Why

Measured, not guessed (plan: `stocks-race-plan.md`, simulator:
`~/workspace/makefun/stocks-race-sim/`):

- Every active kit baseline loses on the dev window (momentum -$36.40,
  ema-cross -$64.77, adx-momentum -$54.51, rsi-bollinger -$31.87):
  1-minute moves are 1-9 bps while a round trip costs ~30-42 bps.
- Two independent block bootstraps (300 + 250 windows per drift regime)
  show half-bank-only beats the full two-stage bank, no-bank TWAP
  and buy-and-hold on mean PnL in most regimes and on P(PnL > 0) and
  P(PnL > $5) in nearly all of them, while keeping 2-3x the right tail
  of the full bank. A third and fourth bootstrap seed with the fixed
  simulator (250 windows per regime each) show the 175 bps trigger
  edging the 150 bps one on mean PnL and P(PnL > $20).
- Dev window (grade-local, verified): **+$8.17, 196 trades, max drawdown
  0.88%**.

## Files

- `main.ts` — the bot (Node 22, TypeScript with erasable syntax only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
- `LICENSE` — MIT.

## Validate

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Run twice: the two action logs must match byte for byte.
