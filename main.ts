// cbBTC scalp-race bot for make.fun "BTC scalp race on 1-minute bars"
// (btc-race-4h-20261129-1500). Long-only, single asset (CBBTC), paper capital
// from the harness hello. Deterministic: decisions on closes only; no clock,
// no randomness, no I/O.
//
// Strategy — core-long + sleeve grid, tuned on the round's published dev
// window (28 Nov 22:00 -> 29 Nov 22:00 WIB, 1,440 one-minute bars):
//  - Buy the full $1,000 at the first bar, so the window's drift is captured
//    from the start instead of sitting in cash waiting for a signal.
//  - Then trade a $120 sleeve around a reference close: sell the sleeve when
//    the close rises 0.12% above the reference, buy it back when the close
//    falls 0.12% below it. The reference resets at every sleeve trade.
//  - A sleeve sell always leaves at least $400 of position untouched, so
//    exposure stays high (dev-window exposure 87%) while the sleeve harvests
//    the chop. Sells are sized in asset units from the sleeve's dollar value
//    at the latest close; buys spend the sleeve dollars, capped by cash.
//  - Orders cap slippage at 100 bps past the decision close, like the kit
//    baselines, so a liquidity gap refuses the fill instead of filling badly.
//  - No orders during warm-up batches.
// Local dev grade (kit grade-local, this round's kit): net PnL +$5.98,
// 23 trades, max drawdown 2.00%, 0 rejected — dev gate (PnL > $0) passed
// and the 20-trade guardrail met.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SLEEVE_USD = 120;
const UP_BPS = 12;
const DN_BPS = 12;
const MIN_POSITION_USD = 400;
const MAX_SLIPPAGE_BPS = 100;

let started = false;
let refClose: number | null = null;

await runBars({
  onBatch(state: BarsState, batch) {
    const symbol = state.hello.symbols[0].symbol;
    let lastClose: number | null = null;
    let lastCloseRaw: bigint | null = null;
    for (const bar of batch.bars as Bar[]) {
      if (bar.symbol !== symbol) continue;
      lastClose = Number(bar.c);
      lastCloseRaw = BigInt(bar.c);
    }
    if (state.warmingUp) return [];
    if (lastClose === null || lastCloseRaw === null) return [];
    const orders: (BuyInput | SellInput)[] = [];
    const sym = state.hello.symbols[0];
    const qs = BigInt(state.hello.capital.quote_scale);
    const sleeveUnits = BigInt(SLEEVE_USD) * 10n ** qs;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // First bar: go fully long with all cash.
    if (!started) {
      started = true;
      refClose = lastClose;
      if (state.cash >= minNotional) {
        orders.push({ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }
    if (refClose === null) {
      refClose = lastClose;
      return orders;
    }

    const held = state.positions.get(symbol);
    const heldValue = held !== undefined ? state.value(symbol, held.qty, lastCloseRaw) : 0n;
    const minPositionUnits = BigInt(MIN_POSITION_USD) * 10n ** qs;

    // Close up 0.12% from the reference: sell the sleeve, keep >= $400 long.
    if (lastClose >= refClose * (1 + UP_BPS / 10000) && held !== undefined && heldValue - minPositionUnits >= sleeveUnits) {
      const qty = (sleeveUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (lastCloseRaw * 10n ** qs);
      if (qty > 0n && state.value(symbol, qty, lastCloseRaw) >= minNotional) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        refClose = lastClose;
      }
      return orders;
    }

    // Close down 0.12% from the reference: buy the sleeve back.
    // Weight-cap note: a sleeve buy spends at most the cash on hand, and
    // the held value plus that spend can never exceed equity (cash +
    // held value), so the 100% max-weight cap cannot reject it.
    if (lastClose <= refClose * (1 - DN_BPS / 10000) && state.cash >= sleeveUnits) {
      orders.push({ side: 'buy', symbol, notional_quote_units: sleeveUnits, max_slippage_bps: MAX_SLIPPAGE_BPS });
      refClose = lastClose;
      return orders;
    }

    return orders;
  },
});
