# stocks-race-24h-20261202

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/NathaniaQuentin/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/NathaniaQuentin/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A long-only trading bot for the [make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400)
competition **"Race a tokenized stock trading bot live for 24 hours"**. It trades the four
tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain prices with
$1,000 of paper USDC, minute by minute, under the `agent-fun/bars-replay/v1` protocol.

## What the bot does

Two sleeves, both long only:

- **Slow trend** — the money-maker. Enters on an EMA(8)/EMA(21) cross up confirmed by a
  strong slow trend (120-bar return ≥ +60 bps) *and* fresh momentum (30-bar return ≥
  +40 bps), at 25% of equity per position. Exits on the cross back, a 100 bps trailing stop
  off the position's peak value, or a −150 bps hard stop. Sells half at +150 bps to bank the
  move. The dual confirmation keeps the bot in cash through falling stretches.
- **Snap-back** — the trade counter. After a sharp 1-minute drop (≥ 30 bps) buys 15% of
  equity and sells the bounce (+50 bps), with a −80 bps stop, a 100 bps trailing stop and a
  90-bar max hold. Only the sharpest drops revert far enough to clear the ~42 bps round-trip
  cost (10 bps fee + 5 bps slippage + pool impact each way), so the threshold stays high.

No new entries in the last 40 tradable bars, so no position is opened just to be flattened
at the window end after paying the full round trip for one bar of movement. The bot is
fully deterministic: float64 EMA/return math, no clock, no randomness, no environment reads.

## Why this shape

On the frozen dev window (1 Dec 2026) every asset traces a slow hump — dip, climb 1–4%
over ~7 hours, give it back — so most 1-minute noise is untradeable and chasing it loses to
fees: the house EMA-cross baseline loses $64.77 on dev with 175 trades, momentum loses
$36.40 with 75. This bot trades rarely and only on confirmed moves, and sits in cash when
nothing is trending.

## How to grade locally

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

(from the kit directory; `--driver process` when Docker is unavailable). The kit grades the
bot twice on the frozen dev window and the two action logs must match byte for byte.

## Links

- Competition: https://make.fun/bounty/stocks-race-24h-20261202-0400
- Repository: https://github.com/NathaniaQuentin/stocks-race-24h-20261202

## License

MIT — see [LICENSE](LICENSE).
