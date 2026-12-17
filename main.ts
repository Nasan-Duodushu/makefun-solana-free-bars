// "Quiet Momentum, Paid in Cash" — hourly Solana bars strategy.
//
// Idea: the scored window is only 72 hours, so the entry must beat an
// equal-weight buy-and-hold of the whole universe without donating the
// margin to fees and impact. It therefore trades rarely and only with
// conviction:
//   * score every symbol by blended 12h/48h log-momentum, penalised by
//     realised hourly volatility, so a smooth climb outranks a spike;
//   * hold at most three names, only while their score stays positive
//     and price sits above its own 24h mean (trend, not a bounce);
//   * rebalance every six bars, sell first and let the proceeds settle
//     before buying, and size each position to a capped slice of equity
//     so pool impact stays a rounding error, not the strategy.
// Deterministic: no clock, no randomness, ties broken by symbol name.
import { runBars, type OrderInput } from "./vendor/makefun-bars.ts";

const HISTORY = 72; // hourly closes kept per symbol
const REBALANCE_EVERY = 6; // bars between decisions
const MAX_NAMES = 3;
const SLIPPAGE_BPS = 250;
const MIN_SCORE = 0.004; // ignore drift too small to clear fees + impact

const closes = new Map<string, number[]>();
let lastDecision = -REBALANCE_EVERY;

function logReturn(series: number[], back: number): number | null {
  if (series.length <= back) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - back];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(series: number[]): number {
  const tail = series.slice(-25);
  if (tail.length < 3) return 0.02;
  let mean = 0;
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    const r = Math.log(tail[i] / tail[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  return Math.sqrt(variance / rets.length) + 1e-9;
}

function score(series: number[]): number | null {
  const fast = logReturn(series, 12);
  const slow = logReturn(series, 48);
  if (fast === null || slow === null) return null;
  const day = series.slice(-24);
  const dayMean = day.reduce((a, b) => a + b, 0) / day.length;
  if (series[series.length - 1] <= dayMean) return null; // no uptrend, no trade
  const momentum = 0.65 * fast + 0.35 * slow;
  return momentum / (1 + 14 * hourlyVol(series));
}

await runBars({
  onBatch(state) {
    for (const symbol of state.hello.symbols.map((s) => s.symbol)) {
      const close = state.close(symbol);
      if (close === null) continue;
      const scale = state.hello.symbols.find((s) => s.symbol === symbol)!;
      const price = Number(close) / 10 ** scale.price_scale;
      const series = closes.get(symbol) ?? [];
      if (series[series.length - 1] !== price || state.seq === 0) {
        series.push(price);
        if (series.length > HISTORY) series.shift();
        closes.set(symbol, series);
      }
    }
    if (state.warmingUp) return [];
    if (state.seq - lastDecision < REBALANCE_EVERY) return [];
    lastDecision = state.seq;

    const ranked = state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => ({ symbol, value: score(closes.get(symbol) ?? []) }))
      .filter((row): row is { symbol: string; value: number } =>
        row.value !== null && row.value > MIN_SCORE)
      .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, MAX_NAMES);
    const wanted = new Set(ranked.map((row) => row.symbol));

    const orders: OrderInput[] = [];
    // Exit anything that fell out of the wanted set; proceeds settle
    // before the next decision, so buys never rely on same-bar sells.
    for (const [symbol, position] of state.positions) {
      if (!wanted.has(symbol) && position.qty > 0n) {
        orders.push({
          side: "sell",
          symbol,
          qty: position.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    if (orders.length > 0) return orders;

    const { caps, fees } = state.hello;
    const room = Math.min(
      ranked.length,
      caps.max_open_positions,
      caps.max_orders_per_bar,
    );
    if (room === 0) return [];
    const byWeight =
      (BigInt(caps.max_weight_bps) * state.equity) / 10_000n;
    const slice = state.cash / BigInt(room);
    const notional = slice < byWeight ? slice : byWeight;
    if (notional < BigInt(fees.min_notional_quote_units)) return [];
    for (const row of ranked.slice(0, room)) {
      if (state.positions.has(row.symbol)) continue;
      orders.push({
        side: "buy",
        symbol: row.symbol,
        notional_quote_units: notional,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
    return orders;
  },
});
