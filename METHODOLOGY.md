# Methodology: why this bot buys dips

## What the previous race taught us

The previous entry in this race family (`btc-race-4h-20261129-1500`) used
EMA(3)/EMA(8) momentum scalping: $100 stakes, +30 bps take-profit,
-25 bps stop, 15-bar maximum hold. It made 34 trades on the race window
and lost -0.28% (rank 353/5592). The winners were dip-buyers: the
champion made 20 trades for +0.64%, and 7 of the top 10 titles say
dip-buy / dip-reversion / pullback outright. The gap was not direction
judgement but frequency and size: at roughly 15 bps of round-trip cost
per trade, 34 small trades bled the account, and a -25 bps stop is just
repeatedly realising noise. This bot is built on the winners' shape
instead: few, full-size, patient round trips with a wide take-profit.

## Evidence for each piece

All numbers below were measured on the kit's frozen 24-hour dev window
(1440 one-minute bars of cbBTC, 2026-11-30 10:00 UTC to 2026-12-01
10:00 UTC, +2.90% start to close, 1-minute return sd 7.5 bps) with an
offline replay that fills at the next bar's open and charges the
harness's 4 bps fee, 2 bps slippage and pool-depth price impact. The
final numbers were then confirmed with the kit's own `grade-local`.

- **Dip entries need confirmation.** Buying every dip below SMA(20)
  loses on this window (forward 60-bar return +15.6 bps gross, before
  ~30 bps of round-trip cost). Requiring the price to have dipped
  >= 20 bps below SMA(20) in the last 15 bars *and* closed back above
  it — the bounce — and the 60-bar return to be positive lifts the
  forward 60-bar return to +50.4 bps gross (median +28.0 bps, 37% of
  signals running past +100 bps, none of 51 signals losing more than
  50 bps). The bot's dip filter is looser (60-bar return above
  -300 bps) so it still trades when the trend is flat to mildly down,
  accepting a somewhat weaker edge there in exchange for not sitting
  out a whole window.
- **Let winners run.** The dip signal's forward returns are
  right-skewed (median +37 bps, 75th percentile +107 bps at 60 bars),
  so a +30/+50 bps take-profit caps the winners and leaves the losers.
  The dip lot's take-profit is +100 bps with a 150-bar maximum hold
  and a -250 bps stop.
- **Ride the trend with a core.** A plain buy-and-hold of the dev
  window makes about +$19-29. The core lot (50% of cash, EMA(8) above
  EMA(21) and 60-bar return positive, no take-profit, -400 bps
  disaster stop) captures most of that while leaving cash for dip
  lots. It is never sold on a trend flip while it is winning.
- **The scalp lots buy the trade count.** The race needs at least 20
  filled orders in 240 bars, and genuine dip setups appear only about
  once per 240 bars on this window. The scalp lots ($120, momentum
  continuation, +50/-40 bps, 30 bars) are roughly break-even to
  slightly negative on their own — about $0.15 per round trip — but
  they lift every 240-bar block to 26-53 filled orders. Two may be
  open at once; one alone left two dev blocks at 19 orders, one short
  of the bar.

## Parameters

| Parameter | Value |
|---|---|
| Core entry | EMA(8) > EMA(21) and 60-bar return > 0; 50% of cash |
| Core exit | -400 bps disaster stop; trend flip (EMA(8) < EMA(21)) while <= -100 bps; no take-profit, no max hold |
| Dip entry | dip >= 20 bps vs SMA(20) in last 15 bars and close back >= SMA(20); 60-bar return > -300 bps; 20% of equity, max 2 lots, >= 5 bars apart |
| Dip exit | +100 bps take-profit, -250 bps stop, 150-bar max hold |
| Scalp entry | close > EMA(5) and 5-bar return > +8 bps; $120; max 2 lots; position < 90% of equity |
| Scalp exit | +50 bps take-profit, -40 bps stop, 30-bar max hold, EMA(3)/EMA(8) cross-down |
| Whole-position stop | -400 bps vs aggregate cost; 2-bar cooldown after a full exit |
| Max slippage | 100 bps on every order |

All thresholds are round numbers chosen from the evidence above, not
fitted to the third decimal: the aim is a shape that survives a
different 4-hour window, not the argmax of this one.

## Costs

A full-size round trip pays about 26-30 bps (4 bps fee + 2 bps
slippage each way, plus price impact against the bar's open depth,
about 13 bps per $1,000 at the median depth of ~$754k). Slicing the
entries keeps each fill's impact small. The bot's dev-window fees were
$11.63 on 218 trades; at doubled fees the same run makes -$1.28, so
the edge is real but thin — it depends on catching moves larger than
the round-trip cost, not on trading often.

## What the backtest does and does not prove

The dev gate (net PnL above $0 on the 1440-bar dev window) is passed
with margin: +$10.38, 218 trades, 1.97% maximum drawdown, and the
run reproduces byte for byte. The per-240-bar order counts (38 / 53 /
38 / 30 / 26 / 33) clear the race's 20-trade bar on every block. But
the dev window is one calm, rising day, and the previous entry's dev
result (+0.25%) turned into a live loss (-0.28%): dev profit does not
predict race profit. The race window is an unseen 4 hours; if it is a
steady grind with no pullbacks, the dip lots will sit out and the
scalp lots will carry the trade count at roughly break-even. If it
crashes, the -300 bps dip filter and the -400 bps position stop are
the only protection, and the bot can still lose. Nothing here is
fitted to the race window, because it cannot be — nobody has seen it.

## Determinism and the one protocol trap

The bot is a pure function of the bars, fills and account it has been
sent: no clock, no environment, no randomness, integer micro-USDC
arithmetic, float64 indicators on raw integer closes. Two runs on the
same data produce identical replies (verified: the kit's L1 regrade
reproduced byte for byte).

One trap cost a full debugging round: a fill's `fill_bar` is the bar's
timestamp in milliseconds, not its bar index. The first version stored
it as the lot's entry bar, so every maximum-hold exit silently never
fired (the hold clock read as a huge negative number) and dip lots
were held for 840 bars. Lots now take their entry bar from the seq of
the batch reporting the fill, which is the bar whose open they filled
at. The fill's `qty`, `notional_quote_units` and `client_id` are the
fields the lot bookkeeping trusts; a rejected fill changes nothing.
