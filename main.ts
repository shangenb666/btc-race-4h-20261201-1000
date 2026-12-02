// Dip-Buy BTC bot for btc-race-4h-20261201-1000.
//
// Strategy in one paragraph: the bot trades cbBTC/USDC on 1-minute bars
// in three lots that share one position. A trend CORE lot (50% of cash)
// rides an uptrend — EMA(8) above EMA(21) with a positive 60-bar return —
// behind a wide -400 bps disaster stop and a trend-flip exit, with no
// take-profit, so it keeps the whole of a trending window. DIP lots (20%
// of equity each, at most two) buy a confirmed bounce: price fell at least
// 20 bps below its 20-bar average in the last 15 bars and has closed back
// above it, and the 60-bar return is not a crash (above -300 bps). A dip
// lot exits at +100 bps, at -250 bps, or after 150 bars. SCALP lots
// ($120 each, at most two open at once) buy short momentum continuation
// (close above EMA(5) with a 5-bar return over +8 bps) and exit at
// +50 bps, -40 bps, 30 bars, or an EMA(3)/EMA(8) cross-down. The scalp
// lots exist to keep the bot trading often enough for the race's
// 20-trade bar: they are small, so their expected cost is about $0.15
// per round trip, while the core and dip lots carry the P&L. One order
// per batch at most; every buy is at least the harness minimum notional,
// every sell is a whole lot (or the whole position). See METHODOLOGY.md
// for the evidence behind each number and the dev-window backtest.
//
// The bot is deterministic: every decision is a pure function of the bars,
// fills and account the harness has sent so far. It reads no clock, no
// environment and no randomness (there is no randomness at all), so two
// runs on the same data answer every batch identically. All money
// arithmetic is integer micro-USDC (bigint); indicator arithmetic is
// float64 on the bars' raw integer closes, which is exactly reproducible
// run after run. The bot writes nothing to disk and reads no files.
//
// Protocol: agent-fun/bars-replay/v1, spoken through the kit's SDK shim
// in vendor/makefun-bars.ts (a byte-identical copy of the kit file). One
// reply per batch, echoing its seq; at most one order per reply here, far
// under the 16-order cap. Orders fill at the next bar's open, so every
// entry and exit is decided on a closed bar only.

import {
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from "./vendor/makefun-bars.ts";

// ---------------------------------------------------------------- parameters
// All thresholds are in basis points (1 bp = 0.01%) unless noted otherwise.

/** Core lot: fraction of cash spent when flat and the trend points up. */
const CORE_FRACTION_NUM = 1n;
const CORE_FRACTION_DEN = 2n;
/** Core lot exit: disaster stop vs its own cost, in bps. No take-profit
// and no maximum hold: the core rides the trend until the stop, a trend
// flip while it is losing, or the window ends it. */
const CORE_STOP_BPS = 400n;
/** Core lot exit: sell when EMA(8) has crossed back below EMA(21) and the
// lot is at least this far underwater, in bps. A winning core is never
// sold on a trend flip. */
const CORE_FLIP_EXIT_BPS = 100n;
/** Dip lot: fraction of equity spent per dip lot. */
const DIP_FRACTION_NUM = 1n;
const DIP_FRACTION_DEN = 5n;
/** Dip lots: at most this many open at once, and at least this many bars
// between two dip buys, so the ladder paces itself down a falling price. */
const MAX_DIP_LOTS = 2;
const DIP_GAP_BARS = 5;
/** Dip entry: how far below SMA(20) the price must have dipped, in bps,
// at some point in the last BOUNCE_WINDOW bars, and where the close must
// be back to before the bounce counts (at or above SMA(20)). */
const DIP_BPS = 20;
const BOUNCE_WINDOW = 15;
/** Dip entry: skip the bounce when the 60-bar return is below this, in
// bps (a crash is not a dip to buy). */
const DIP_MOM_FLOOR_BPS = -300;
/** Dip lot exit: take-profit, stop-loss and maximum hold, in bps / bars. */
const DIP_TAKE_BPS = 100n;
const DIP_STOP_BPS = 250n;
const DIP_MAX_HOLD = 150;
/** Scalp lot: fixed stake, 120 USDC = 120,000,000 micro-USDC. Sized just
// above the $100 minimum so that even a stopped-out lot is still worth
// more than the minimum when it is sold. */
const SCALP_NOTIONAL = 120_000_000n;
/** Scalp entry: close above EMA(5) with a 5-bar return over this, in bps. */
const SCALP_MOM_BPS = 8;
/** Scalp entry: bars to wait after the last scalp buy, and the position
// weight cap (as a fraction of equity) above which no scalp lot opens. */
const SCALP_GAP_BARS = 2;
const SCALP_CAP_NUM = 9n;
const SCALP_CAP_DEN = 10n;
/** Scalp lots: at most this many open at once. Two lets the bot hold
// $240 of momentum continuation while a first lot is still working,
// which is what keeps the trade count above the race's 20-trade bar
// on quiet windows; each lot is still only $120, so the bleed per
// round trip stays about $0.15. */
const MAX_SCALP_LOTS = 2;
/** Scalp lot exit: take-profit, stop-loss and maximum hold, in bps / bars,
// plus an EMA(3)/EMA(8) cross-down. */
const SCALP_TAKE_BPS = 50n;
const SCALP_STOP_BPS = 40n;
const SCALP_MAX_HOLD = 30;
/** Whole-position disaster stop: sell everything when the position's
// return vs its aggregate cost falls to this, in bps. */
const AGGREGATE_STOP_BPS = 400n;
/** Bars to wait after the position fully empties before a new entry. */
const COOLDOWN_BARS = 2;
/** Slippage cap on every order, in bps from the latest close (1%): wide
// enough that ordinary 1-minute moves never reject an order, tight enough
// that a fill into a liquidity gap is refused instead of taken. */
const MAX_SLIPPAGE_BPS = 100;

// ---------------------------------------------------------------- indicators
/** One exponential moving average over raw integer closes (float64). Seeded
// as the mean of its first span of closes, then the usual 2 / (span + 1)
// recursion. Deterministic: the same closes always give the same value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function newEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

/** Return over the last `n` closes in the history, in bps, or null when
// the history is too short. Computed from raw closes, so it is scale-free. */
function momentumBps(closes: number[], n: number): number | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - n];
  if (then === 0) return null;
  return ((now - then) / then) * 10_000;
}

// ---------------------------------------------------------------------- lots
// One open slice of the position. Lots are accounting only: the harness
// holds a single position, and a sell order for a lot's qty reduces that
// position. A lot's cost is the cash its buy fill spent (fee included),
// so its return already carries the buy-side cost.

type LotKind = "core" | "dip" | "scalp";

interface Lot {
  id: number;
  kind: LotKind;
  qty: bigint;
  cost: bigint;
  entrySeq: number;
}

const lots: Lot[] = [];
let nextLotId = 1;
/** Client ids of sells still awaiting their fill, mapped to the lot they
// sell, so a fill reduces the lot it was sent for and no other. */
const pendingSells = new Map<string, number>();
/** Client ids of buys still awaiting their fill, mapped to their kind. */
const pendingBuys = new Map<string, LotKind>();
let orderCounter = 1;

const closeHistory: number[] = [];
const dipHistory: number[] = [];
let cooldownUntil = -1;
let lastDipBar = -1_000_000;
let lastScalpBar = -1_000_000;
/** EMA(3) minus EMA(8) after the previous bar, for the cross-down check. */
let gapPrev: number | null = null;
/** Whether EMA(3) crossed down through EMA(8) on this bar. Set in
// onBatch right after the bar is folded, before gapPrev moves on. */
let crossDownNow = false;

const ema3 = newEma(3);
const ema5 = newEma(5);
const ema8 = newEma(8);
const ema21 = newEma(21);

/** Return of a lot vs its own cost, in bps (bigint, truncated toward
// zero). Negative when the lot is underwater. */
function lotReturnBps(
  state: BarsState,
  symbol: string,
  lot: Lot,
): bigint {
  const value = state.value(symbol, lot.qty);
  if (lot.cost <= 0n) return 0n;
  return ((value - lot.cost) * 10_000n) / lot.cost;
}

/** The first lot in `order` whose exit rule has triggered, or null. */
function triggeredLot(
  state: BarsState,
  symbol: string,
  order: LotKind[],
): Lot | null {
  const close = state.close(symbol);
  if (close === null) return null;
  for (const kind of order) {
    for (const lot of lots) {
      if (lot.kind !== kind) continue;
      const ret = lotReturnBps(state, symbol, lot);
      const held = state.seq - lot.entrySeq;
      if (kind === "scalp") {
        if (
          ret >= SCALP_TAKE_BPS ||
          ret <= -SCALP_STOP_BPS ||
          held >= SCALP_MAX_HOLD ||
          crossDownNow
        ) {
          return lot;
        }
      } else if (kind === "dip") {
        if (
          ret >= DIP_TAKE_BPS ||
          ret <= -DIP_STOP_BPS ||
          held >= DIP_MAX_HOLD
        ) {
          return lot;
        }
      } else {
        const trendFlipped =
          ema8.value !== null &&
          ema21.value !== null &&
          ema8.value < ema21.value;
        if (
          ret <= -CORE_STOP_BPS ||
          (trendFlipped && ret <= -CORE_FLIP_EXIT_BPS)
        ) {
          return lot;
        }
      }
    }
  }
  return null;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const symbol = state.hello.symbols[0].symbol;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Fold the fills of the orders sent on the previous batch. A filled
    // buy opens a lot (its fill bar becomes the hold clock); a filled sell
    // reduces the lot its client id names, and a fill that empties the
    // position starts the cooldown.
    for (const fill of batch.fills) {
      if (fill.symbol !== symbol || fill.status !== "filled") continue;
      if (fill.side === "buy") {
        const kind = pendingBuys.get(fill.client_id) ?? "core";
        pendingBuys.delete(fill.client_id);
        // The fill's fill_bar is the bar's timestamp in milliseconds, not
        // its index, so the lot's entry bar is the seq of the batch that
        // reports the fill: the bar whose open it filled at.
        lots.push({
          id: nextLotId++,
          kind,
          qty: BigInt(fill.qty),
          cost: BigInt(fill.notional_quote_units),
          entrySeq: state.seq,
        });
      } else {
        const lotId = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        const filledQty = BigInt(fill.qty);
        let remaining = filledQty;
        if (lotId !== undefined) {
          const lot = lots.find((l) => l.id === lotId);
          if (lot !== undefined && remaining > 0n) {
            const take = remaining < lot.qty ? remaining : lot.qty;
            if (lot.qty > 0n) lot.cost = (lot.cost * (lot.qty - take)) / lot.qty;
            lot.qty -= take;
            remaining -= take;
          }
        }
        for (const lot of lots) {
          if (remaining <= 0n) break;
          const take = remaining < lot.qty ? remaining : lot.qty;
          if (lot.qty > 0n) lot.cost = (lot.cost * (lot.qty - take)) / lot.qty;
          lot.qty -= take;
          remaining -= take;
        }
        for (let i = lots.length - 1; i >= 0; i--) {
          if (lots[i].qty <= 0n) lots.splice(i, 1);
        }
        const held = state.positions.get(symbol);
        if (held === undefined || held.qty <= 0n) {
          lots.length = 0;
          cooldownUntil = state.seq + COOLDOWN_BARS;
        }
      }
    }

    // Reconcile: if the harness holds a position but no lot survived the
    // fills above (a fill the bot did not account for), carry it as one
    // core lot so exits still work. This never fires on a clean run.
    const heldNow = state.positions.get(symbol);
    if (
      heldNow !== undefined &&
      heldNow.qty > 0n &&
      lots.length === 0
    ) {
      lots.push({
        id: nextLotId++,
        kind: "core",
        qty: heldNow.qty,
        cost: heldNow.cost,
        entrySeq: state.seq,
      });
    }

    // Fold this batch's bar, if the symbol has one. A missing bar is a
    // gap: no new information, so no new decision (the account is
    // unchanged).
    let fresh = false;
    for (const bar of batch.bars) {
      if (bar.symbol !== symbol) continue;
      const c = Number(bar.c);
      emaStep(ema3, c);
      emaStep(ema5, c);
      emaStep(ema8, c);
      emaStep(ema21, c);
      closeHistory.push(c);
      if (closeHistory.length > 20) {
        const sma20 =
          closeHistory.slice(-20).reduce((a, x) => a + x, 0) / 20;
        dipHistory.push(((sma20 - c) / sma20) * 10_000);
        if (dipHistory.length > BOUNCE_WINDOW) dipHistory.shift();
      }
      fresh = true;
    }
    // Cross-down is judged on this bar against the previous bar's gap,
    // then the gap moves on for the next batch.
    if (fresh && ema3.value !== null && ema8.value !== null) {
      const gapNow = ema3.value - ema8.value;
      crossDownNow = gapNow < 0 && gapPrev !== null && gapPrev >= 0;
      gapPrev = gapNow;
    } else {
      crossDownNow = false;
    }
    if (state.warmingUp) return [];
    if (!fresh) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const holding = lots.length > 0;
    const mom60 = momentumBps(closeHistory, 60);
    const mom5 = momentumBps(closeHistory, 5);
    const trendUp =
      ema8.value !== null &&
      ema21.value !== null &&
      ema8.value > ema21.value &&
      mom60 !== null &&
      mom60 > 0;
    const bounced =
      dipHistory.length > 0 &&
      Math.max(...dipHistory) >= DIP_BPS &&
      dipHistory[dipHistory.length - 1] <= 0;

    const sellLot = (lot: Lot): void => {
      const cid = `s${orderCounter++}`;
      pendingSells.set(cid, lot.id);
      orders.push({
        side: "sell",
        symbol,
        qty: lot.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: cid,
      });
    };
    const sellAll = (): void => {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty <= 0n) return;
      const cid = `s${orderCounter++}`;
      pendingSells.set(cid, -1);
      orders.push({
        side: "sell",
        symbol,
        qty: held.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: cid,
      });
    };
    const buyLot = (kind: LotKind, stake: bigint): void => {
      const cid = `b${orderCounter++}`;
      pendingBuys.set(cid, kind);
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: stake,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: cid,
      });
    };

    if (holding) {
      // Whole-position disaster stop first: it overrides lot exits.
      const totalCost = lots.reduce((a, l) => a + l.cost, 0n);
      const totalQty = lots.reduce((a, l) => a + l.qty, 0n);
      if (totalCost > 0n) {
        const value = state.value(symbol, totalQty);
        const aggRet = ((value - totalCost) * 10_000n) / totalCost;
        if (aggRet <= -AGGREGATE_STOP_BPS) {
          sellAll();
          return orders;
        }
      }

      // One lot exit per batch, scalp lots first: they are the small,
      // fast-turning slice, and freeing one lets the next scalp in.
      const lot = triggeredLot(state, symbol, ["scalp", "dip", "core"]);
      if (lot !== null) {
        // A lot worth less than the minimum cannot be sold alone (the
        // harness would refuse it); emptying the position is always
        // allowed, so sell everything instead.
        if (
          state.value(symbol, lot.qty) < minNotional &&
          lots.length > 1
        ) {
          sellAll();
        } else {
          sellLot(lot);
        }
        return orders;
      }

      // Dip top-up: a fresh bounce while holding, at most two dip lots,
      // paced five bars apart.
      const dipCount = lots.filter((l) => l.kind === "dip").length;
      if (
        bounced &&
        mom60 !== null &&
        mom60 > DIP_MOM_FLOOR_BPS &&
        dipCount < MAX_DIP_LOTS &&
        state.seq - lastDipBar >= DIP_GAP_BARS &&
        state.cash >= minNotional
      ) {
        const stake = (DIP_FRACTION_NUM * state.equity) / DIP_FRACTION_DEN;
        const sized = stake < minNotional ? minNotional : stake;
        if (sized <= state.cash) {
          buyLot("dip", sized);
          lastDipBar = state.seq;
          return orders;
        }
      }

      // Scalp top-up: small lots, at most two open at once, only while
      // the position leaves room under its weight cap.
      const scalpCount = lots.filter((l) => l.kind === "scalp").length;
      const positionValue = state.value(symbol, totalQty);
      if (
        scalpCount < MAX_SCALP_LOTS &&
        ema5.value !== null &&
        state.close(symbol) !== null &&
        Number(state.close(symbol)) > ema5.value &&
        mom5 !== null &&
        mom5 > SCALP_MOM_BPS &&
        state.seq - lastScalpBar >= SCALP_GAP_BARS &&
        state.cash >= SCALP_NOTIONAL &&
        (positionValue * SCALP_CAP_DEN) / state.equity < SCALP_CAP_NUM
      ) {
        buyLot("scalp", SCALP_NOTIONAL);
        lastScalpBar = state.seq;
        return orders;
      }
      return orders;
    }

    // Flat: no exits to make, only entries. Cooldown first.
    if (state.seq < cooldownUntil) return [];

    // A confirmed dip bounce is the highest-value entry, even flat.
    if (
      bounced &&
      mom60 !== null &&
      mom60 > DIP_MOM_FLOOR_BPS &&
      state.cash >= minNotional
    ) {
      const stake = (DIP_FRACTION_NUM * state.equity) / DIP_FRACTION_DEN;
      const sized = stake < minNotional ? minNotional : stake;
      if (sized <= state.cash) {
        buyLot("dip", sized);
        lastDipBar = state.seq;
        return orders;
      }
    }

    // Trend core: half the cash while the trend points up.
    if (trendUp && state.cash >= minNotional) {
      const stake = (CORE_FRACTION_NUM * state.cash) / CORE_FRACTION_DEN;
      const sized = stake < minNotional ? minNotional : stake;
      if (sized <= state.cash) {
        buyLot("core", sized);
        return orders;
      }
    }

    // Small scalp while flat, same continuation rule as the top-up.
    if (
      ema5.value !== null &&
      state.close(symbol) !== null &&
      Number(state.close(symbol)) > ema5.value &&
      mom5 !== null &&
      mom5 > SCALP_MOM_BPS &&
      state.cash >= SCALP_NOTIONAL
    ) {
      buyLot("scalp", SCALP_NOTIONAL);
      lastScalpBar = state.seq;
      return orders;
    }

    return orders;
  },
});
