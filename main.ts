// SlowGrid + activity floor: a BTC scalping bot for make.fun's
// "BTC scalp race on 1-minute bars" (btc-race-4h-20261129-1500).
//
// Why this shape (found by backtesting the kit's frozen 24h dev window,
// 1,440 one-minute cbBTC bars, with the harness's own fill model):
//   - A 1-minute bar moves ~5.7 bps (std), while one round trip costs
//     ~15-20 bps on a $100-400 trade (4 bps fee + 2 bps slippage + pool
//     impact), so fast 1-minute scalping loses money on this window.
//     Every fast strategy tested (EMA crosses, 5-30 bar momentum,
//     breakouts) ended the dev window below $0, and the dev gate needs
//     net PnL above $0 to race at all.
//   - The money in the window is in the slow swings (the window rose
//     +1.04% overall, with a -1.57% slide and a +2.22% rally in its last
//     4 hours). Staying mostly long and buying dips / trimming rallies
//     against a slow reference captures it.
//   - The race guardrail needs at least 20 filled orders on the 4-hour
//     race window, so the bot must also trade often. It does that two
//     ways: every position change is executed in $100 tranches, one per
//     bar (a real TWAP: each bar's pool is fresh, so a tranche pays less
//     impact than one big order), and an activity floor tops up trading
//     with small mean-reversion trades when the last 120 bars were quiet.
//
// Rules, per batch (one bar per batch):
//   - Grid: reference = the close 240 bars ago (the first close while
//     fewer than 240 bars are known). target weight = 70% - 10% for
//     every 16 bps the close sits above the reference, clamped 0-100%.
//     Each batch moves at most $100 toward the target (one buy or one
//     sell order), so a big move is worked off over several bars.
//   - Floor: when the grid sent nothing this batch and fewer than 8
//     trades happened in the last 120 bars, trade $100 against the
//     20-bar mean: buy when the close is 12+ bps below it, sell when
//     12+ bps above it.
//   - Every order caps slippage at 100 bps from the latest close, so a
//     fill into a gap is refused rather than filled for almost nothing.
//   - Long only, at most one open position, never more than the cash
//     held; sells are sized to be worth $105 at the close so they clear
//     the $100 minimum notional even if the next open gaps a little.
//   - Deterministic: integer arithmetic on the raw bar prices and
//     bigint amounts only; no clock, no environment, no randomness, so
//     two executions on the same bars produce the same orders.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** The grid's target weight at the reference price, in percent. */
const GRID_BASE_PCT = 70;
/** One grid step: 10 percentage points of weight per this many bps of move. */
const GRID_STEP_BPS = 16;
/** How far back the grid's reference close sits, in bars. */
const GRID_REF_BARS = 240;
/** One tranche: every order moves the position by at most this much. */
const TRANCHE_US = 100_000_000n; // $100 in micro-USDC
/** A sell is sized to be worth this much at the close, so it clears the
 *  $100 minimum notional with room for the fill to gap a little. */
const SELL_WORTH_US = 105_000_000n; // $105 in micro-USDC
/** The smallest a sell may be worth at the close and still be sent. */
const SELL_MIN_US = 99_000_000n; // $99 in micro-USDC
/** Every order's max slippage from the latest close, in bps. */
const MAX_SLIPPAGE_BPS = 100;
/** The activity floor: fewer than this many trades in the last
 *  FLOOR_WINDOW bars counts as quiet. */
const FLOOR_MIN_TRADES = 8;
const FLOOR_WINDOW = 120;
/** The floor's mean-reversion band, in bps from the 20-bar mean. */
const FLOOR_BAND_BPS = 12;
const FLOOR_MEAN_BARS = 20;

/** Whole-number division that floors toward -infinity (like Python //). */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b === 0n || (a >= 0n) === (b >= 0n) ? q : q - 1n;
}

/** The closes seen so far, raw units (price_scale 5), oldest first. */
const closes: bigint[] = [];
/** The batch seqs on which this bot sent at least one order. */
const tradeSeqs: number[] = [];

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];
    closes.push(BigInt(bar.c));
    const close = BigInt(bar.c);

    const orders: (BuyInput | SellInput)[] = [];
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const heldValue = state.value(SYMBOL, heldQty);
    const cash = state.cash;
    const equity = state.equity;
    const sym = state.symbols.get(SYMBOL)!;
    const qtyScale = BigInt(sym.qty_scale + sym.price_scale);
    const quoteScale = BigInt(state.hello.capital.quote_scale);
    /** Quantity worth `worth` micro-USDC at the latest close. */
    const qtyFor = (worth: bigint): bigint => (worth * 10n ** qtyScale) / (close * 10n ** quoteScale);

    // --- Grid: target weight from the close 240 bars ago. ---
    const ref = closes.length > GRID_REF_BARS ? closes[closes.length - 1 - GRID_REF_BARS]! : closes[0]!;
    const devBps = divFloor((close - ref) * 10000n, ref);
    const steps = divFloor(devBps, BigInt(GRID_STEP_BPS));
    let targetPct = GRID_BASE_PCT - Number(steps) * 10;
    if (targetPct < 0) targetPct = 0;
    if (targetPct > 100) targetPct = 100;
    const targetValue = (equity * BigInt(targetPct)) / 100n;
    const diff = targetValue - heldValue;

    if (diff >= TRANCHE_US && cash >= TRANCHE_US) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_US, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (diff <= -TRANCHE_US && heldQty > 0n) {
      // Sell $105 worth at the close (more than the $100 minimum).
      let qty = qtyFor(SELL_WORTH_US);
      if (qty > heldQty) qty = heldQty;
      if (qty > 0n && state.value(SYMBOL, qty) >= SELL_MIN_US) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // --- Activity floor: only when the grid sent nothing and the last
    // 120 bars were quiet. Mean-reversion against the 20-bar mean. ---
    if (orders.length === 0 && closes.length > FLOOR_MEAN_BARS) {
      const recent = tradeSeqs.filter((s) => s > batch.seq - FLOOR_WINDOW).length;
      if (recent < FLOOR_MIN_TRADES) {
        // The mean of the 20 bars before this one (not including it).
        let sum = 0n;
        for (let i = closes.length - 1 - FLOOR_MEAN_BARS; i < closes.length - 1; i++) sum += closes[i]!;
        const mean = sum / BigInt(FLOOR_MEAN_BARS);
        const bandBps = divFloor((close - mean) * 10000n, mean);
        if (bandBps <= -FLOOR_BAND_BPS && cash >= TRANCHE_US) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_US, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (bandBps >= FLOOR_BAND_BPS && heldQty > 0n) {
          let qty = qtyFor(SELL_WORTH_US);
          if (qty > heldQty) qty = heldQty;
          if (qty > 0n && state.value(SYMBOL, qty) >= SELL_MIN_US) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }

    if (orders.length > 0) tradeSeqs.push(batch.seq);
    return orders;
  },
});
