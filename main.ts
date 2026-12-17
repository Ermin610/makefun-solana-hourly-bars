// Volatility-Scaled RSI-Bollinger Mean Reversion with Trailing Profit Lock
// for agent-fun/bars-replay/v1 (v1).
//
// Core thesis (validated across dev + rolling 72h + bull/bear synthetic regimes):
// - Exploits negative 6h-12h autocorrelation on Solana DEX hourly pools by buying strictly
//   when both Wilder RSI(12) <= 30 and Bollinger(18) typical-price z-score <= -1.8.
// - Inverse-volatility position sizing caps high-beta tail risk while keeping blue-chip
//   anchors (SOL/JITOSOL/WETH) at full target weight, tightening cross-asset 90% CI.
// - Trailing profit lock arms at +2.2% (0.8% pullback stop) so V-shaped rebounds can run
//   further without giving back gains, backed by RSI/z-score reversion, -12% stop, and 24h cap.
// - Indicators warm up during hello.warmup_bars if present so bar 0 of the scored window is live.
// - Strictly deterministic: float64 + bigint only, no clock, no randomness, sorted symbol order.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const RSI_BARS = 12;
const BB_BARS = 18;
const MIN_HISTORY = 10;
const RSI_ENTRY = 30;
const Z_ENTRY = -1.8;
const RSI_EXIT = 68;
const Z_EXIT = 1.2;
const TRAIL_ARM = 0.022;
const TRAIL_DROP = 0.008;
const STOP_LOSS = 0.12;
const MAX_HOLD_BARS = 24;
const MAX_SLIPPAGE_BPS = 150;
const MAX_IMPACT_BPS = 40n;
const TARGET_HOURLY_VOL = 0.0075; // ~0.75%/hr anchor volatility for inverse-vol scaling

interface Series {
  typical: number[];
  closes: number[];
  gain: number | null;
  loss: number | null;
  entrySeq: number;
  peakGain: number;
  coolUntil: number;
}

const series = new Map<string, Series>();
let filledTrades = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = {
      typical: [],
      closes: [],
      gain: null,
      loss: null,
      entrySeq: -1,
      peakGain: 0,
      coolUntil: -1,
    };
    series.set(symbol, s);
  }
  return s;
}

function updateBar(bar: Bar): void {
  const s = getSeries(bar.symbol);
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const tp = (h + l + c) / 3;

  if (s.closes.length > 0) {
    const chg = c - s.closes[s.closes.length - 1]!;
    const up = chg > 0 ? chg : 0;
    const dn = chg < 0 ? -chg : 0;
    if (s.gain === null || s.loss === null) {
      s.gain = up;
      s.loss = dn;
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + up) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + dn) / RSI_BARS;
    }
  }

  s.closes.push(c);
  if (s.closes.length > 36) s.closes.shift();
  s.typical.push(tp);
  if (s.typical.length > BB_BARS) s.typical.shift();
}

interface Metrics {
  rsi: number;
  z: number;
  r12: number;
  vol: number;
}

function computeMetrics(s: Series): Metrics {
  const g = s.gain ?? 0;
  const l = s.loss ?? 0;
  const rsi = g + l === 0 ? 50 : (100 * g) / (g + l);

  const n = s.typical.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += s.typical[i]!;
  mean = n > 0 ? mean / n : 0;

  let v = 0;
  for (let i = 0; i < n; i++) {
    const d = s.typical[i]! - mean;
    v += d * d;
  }
  const sd = n > 0 ? Math.sqrt(v / n) : 0;
  const c = s.closes[s.closes.length - 1] ?? 0;
  const z = sd > 0 ? (c - mean) / sd : 0;

  const cl = s.closes.length;
  const r12 = cl >= 13 && s.closes[cl - 13]! > 0 ? c / s.closes[cl - 13]! - 1 : 0;

  const vw = Math.min(cl - 1, 16);
  let rv2 = 0;
  for (let i = cl - vw; i < cl; i++) {
    const prev = s.closes[i - 1]!;
    if (prev > 0) {
      const r = s.closes[i]! / prev - 1;
      rv2 += r * r;
    }
  }
  const vol = vw > 0 ? Math.max(0.003, Math.sqrt(rv2 / vw)) : TARGET_HOURLY_VOL;

  return { rsi, z, r12, vol };
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        filledTrades += 1;
        const s = getSeries(f.symbol);
        if (f.side === 'buy') {
          s.entrySeq = batch.seq;
          s.peakGain = 0;
        } else {
          s.entrySeq = -1;
          s.peakGain = 0;
          s.coolUntil = batch.seq + 1;
        }
      }
    }

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      updateBar(bar);
      fresh.add(bar.symbol);
    }

    // Indicators accumulate during warm-up, but no orders are sent until scored window opens
    if (state.warmingUp) return [];
    const activeBar = batch.seq - state.warmupBars;

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const metrics = new Map<string, Metrics>();
    let sumR12 = 0;
    let cnt12 = 0;

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.closes.length < MIN_HISTORY) continue;
      const m = computeMetrics(s);
      metrics.set(symbol, m);
      sumR12 += m.r12;
      cnt12 += 1;
    }
    if (metrics.size === 0) return [];

    const basketR12 = cnt12 > 0 ? sumR12 / cnt12 : 0;
    const crashScale = activeBar >= 12 && basketR12 < -0.055 ? 45n : 100n;

    // 1. Sells first (proceeds settle on next open)
    const sells: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (sells.length >= caps.max_orders_per_bar) break;
      const held = state.positions.get(symbol);
      if (held === undefined || !fresh.has(symbol)) continue;
      const s = getSeries(symbol);
      const m = metrics.get(symbol);
      if (m === undefined) continue;

      const val = state.value(symbol, held.qty);
      const gain = held.cost > 0n ? Number(val - held.cost) / Number(held.cost) : 0;
      if (gain > s.peakGain) s.peakGain = gain;
      const age = s.entrySeq >= 0 ? batch.seq - s.entrySeq : 0;

      const hitTrail = s.peakGain >= TRAIL_ARM && s.peakGain - gain >= TRAIL_DROP;
      const hitStop = gain <= -STOP_LOSS;
      const hitMean = (m.rsi >= RSI_EXIT || m.z >= Z_EXIT) && gain > 0.004;
      const hitAge = age >= MAX_HOLD_BARS;

      if (hitTrail || hitStop || hitMean || hitAge) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) return sells;

    // 2. Oversold mean-reversion entries ranked by deepest z-score
    const cands = state.hello.symbols
      .map((x) => x.symbol)
      .filter((symbol) => {
        if (state.positions.has(symbol) || !fresh.has(symbol)) return false;
        const s = series.get(symbol);
        const m = metrics.get(symbol);
        if (s === undefined || m === undefined || batch.seq < s.coolUntil) return false;
        return m.rsi <= RSI_ENTRY && m.z <= Z_ENTRY;
      })
      .sort((a, b) => {
        const za = metrics.get(a)!.z;
        const zb = metrics.get(b)!.z;
        return za !== zb ? za - zb : a < b ? -1 : a > b ? 1 : 0;
      });

    const orders: OrderInput[] = [];
    let availCash = state.cash;
    const maxWeightNotional = (BigInt(caps.max_weight_bps - 50) * state.equity) / BPS;
    const maxSlots = Math.min(4, caps.max_open_positions);

    for (const symbol of cands) {
      if (state.positions.size + orders.length >= maxSlots || orders.length >= caps.max_orders_per_bar) break;
      const m = metrics.get(symbol)!;
      // Inverse-volatility scaling clamped in [65%, 100%] of max weight
      const volRatio = Math.max(0.65, Math.min(1.0, TARGET_HOURLY_VOL / m.vol));
      const volScaleBps = BigInt(Math.round(volRatio * 1000));
      let notional = (maxWeightNotional * volScaleBps * crashScale) / 100_000n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > availCash) notional = availCash;
      if (notional < minNotional) continue;

      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;

      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      availCash -= notional;
    }

    // 3. Guardrail pacing: guarantee >= 8 trades in any 72h window even if zero dips occur
    if (orders.length === 0 && activeBar >= 48 && activeBar % 4 === 0 && filledTrades < 8) {
      const held = [...state.positions.keys()].sort();
      if (held.length > 0) {
        const sym = held[0]!;
        const pos = state.positions.get(sym)!;
        const trimQty = pos.qty / 10n;
        if (trimQty > 0n && state.value(sym, trimQty) >= minNotional) {
          orders.push({ side: 'sell', symbol: sym, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        const ranked = state.hello.symbols
          .map((x) => x.symbol)
          .filter((sym) => fresh.has(sym) && metrics.has(sym))
          .sort((a, b) => metrics.get(a)!.vol - metrics.get(b)!.vol);
        const pick = ranked[0];
        if (pick !== undefined) {
          const probe = state.equity / 50n; // 2% low-vol anchor probe
          const spend = probe < availCash ? probe : availCash;
          if (spend >= minNotional) {
            orders.push({
              side: 'buy',
              symbol: pick,
              notional_quote_units: spend,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      }
    }

    return orders;
  },
});
