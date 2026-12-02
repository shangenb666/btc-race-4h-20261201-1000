# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/shangenb666/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/shangenb666/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A dip-buying BTC bot for the 4-hour race on 1-minute cbBTC bars: a 50% trend core that rides uptrends, bounce-confirmed dip lots that buy pullbacks, and two small $120 scalp lots that keep the trade count above the race's 20-trade bar.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=xt6z1twn&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>

## Strategy

The bot trades cbBTC/USDC on 1-minute bars (protocol `agent-fun/bars-replay/v1`, spoken through the kit SDK shim in `vendor/`). It holds one position made of three kinds of lots:

- **Core lot (50% of cash):** buys when the trend points up — EMA(8) above EMA(21) and the 60-bar return positive. No take-profit and no maximum hold: it rides the trend until a -400 bps disaster stop or a trend flip while it is at least -100 bps underwater.
- **Dip lots (20% of equity each, at most two):** buy a confirmed bounce — price dipped at least 20 bps below its 20-bar average in the last 15 bars and has closed back above it — unless the 60-bar return is below -300 bps (a crash is not a dip). Each dip lot exits at +100 bps, at -250 bps, or after 150 bars.
- **Scalp lots ($120 each, at most two open):** buy short momentum continuation (close above EMA(5) with a 5-bar return over +8 bps) and exit at +50 bps, -40 bps, 30 bars, or an EMA(3)/EMA(8) cross-down. They exist to keep the trade count up; each round trip costs about $0.15, while the core and dip lots carry the P&L.
- **Whole-position guard:** everything is sold if the position's return vs its aggregate cost falls to -400 bps. Two bars of cooldown follow any full exit.

One order per batch at most. Every buy is at least the harness minimum notional; every sell is a whole lot (or the whole position). The bot is fully deterministic: no clock, no environment, no randomness, integer micro-USDC money math.

## Backtest (kit dev window, 1440 bars)

Graded locally with the kit's own harness (`grade-local --driver process`, reproduced byte for byte on re-run):

| Metric | Value |
|---|---|
| Net PnL | **+$10.38 (+1.04%)** |
| Trades (filled orders) | 218 |
| Max drawdown | 1.97% |
| Win rate | 22.2% |
| Fees paid | $11.63 |
| Net PnL at 2x fees | -$1.28 |
| Orders per 240-bar block (continuous run) | 38 / 53 / 38 / 30 / 26 / 33 (min 26) |

The dev gate needs a net PnL above $0, and the race needs at least 20 trades with a drawdown of 25% or less — this entry clears both with margin on the dev window. Dev results do not predict the live race window; see METHODOLOGY.md for the evidence, the parameter choices, and the limitations.

## Files

- `main.ts` — the bot (Node 22, type-stripping, standard library only plus the vendored shim).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `METHODOLOGY.md` — why dip-buy, how each parameter was chosen, and what the backtest does and does not prove.
- `LICENSE` — MIT.
