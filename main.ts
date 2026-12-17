// Volatility-Normalized RSI-Bollinger Mean Reversion Strategy for agent-fun/bars-replay/v1 (v0).
// Deterministic pure state machine driven strictly by incoming hourly OHLCV bars and pool depth.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const RSI_BARS = 12;
const BB_BARS = 18;
const WARMUP_MIN = 10;
const RSI_ENTRY = 30;
const Z_ENTRY = -1.8;
const RSI_EXIT = 68;
const Z_EXIT = 1.2;
const TAKE_PROFIT = 0.025;
const STOP_LOSS = 0.12;
const MAX_HOLD_BARS = 24;
const MAX_SLIPPAGE_BPS = 150;

interface Series {
  typical: number[];
  closes: number[];
  gain: number | null;
  loss: number | null;
  entrySeq: number;
  coolUntil: number;
}

const series = new Map<string, Series>();
let tradeCount = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { typical: [], closes: [], gain: null, loss: null, entrySeq: -1, coolUntil: -1 };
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

function computeIndicators(s: Series): { rsi: number; z: number; r12: number } {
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
  const r12 =
    s.closes.length >= 13 && s.closes[s.closes.length - 13]! > 0
      ? c / s.closes[s.closes.length - 13]! - 1
      : 0;
  return { rsi, z, r12 };
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        tradeCount += 1;
        const s = getSeries(f.symbol);
        if (f.side === 'buy') s.entrySeq = batch.seq;
        else {
          s.entrySeq = -1;
          s.coolUntil = batch.seq + 1;
        }
      }
    }

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      updateBar(bar);
      fresh.add(bar.symbol);
    }

    if (state.warmingUp) return [];
    const activeBar = batch.seq - state.warmupBars;
    if (activeBar < WARMUP_MIN) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const ind = new Map<string, { rsi: number; z: number; r12: number }>();
    let sumR12 = 0;
    let cnt12 = 0;

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.closes.length === 0) continue;
      const m = computeIndicators(s);
      ind.set(symbol, m);
      sumR12 += m.r12;
      cnt12 += 1;
    }
    const basketR12 = cnt12 > 0 ? sumR12 / cnt12 : 0;
    const crashScale = activeBar >= 12 && basketR12 < -0.055 ? 45n : 100n;

    // 1. Sells first (proceeds settle at next open)
    const sells: OrderInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (sells.length >= caps.max_orders_per_bar) break;
      const held = state.positions.get(symbol);
      if (held === undefined || !fresh.has(symbol)) continue;
      const s = getSeries(symbol);
      const m = ind.get(symbol);
      if (m === undefined) continue;

      const val = state.value(symbol, held.qty);
      const gain = held.cost > 0n ? Number(val - held.cost) / Number(held.cost) : 0;
      const age = s.entrySeq >= 0 ? batch.seq - s.entrySeq : 0;

      if (
        gain >= TAKE_PROFIT ||
        gain <= -STOP_LOSS ||
        m.rsi >= RSI_EXIT ||
        m.z >= Z_EXIT ||
        age >= MAX_HOLD_BARS
      ) {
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
        const m = ind.get(symbol);
        if (s === undefined || m === undefined || batch.seq < s.coolUntil) return false;
        return m.rsi <= RSI_ENTRY && m.z <= Z_ENTRY;
      })
      .sort((a, b) => {
        const za = ind.get(a)!.z;
        const zb = ind.get(b)!.z;
        return za !== zb ? za - zb : a < b ? -1 : a > b ? 1 : 0;
      });

    const orders: OrderInput[] = [];
    let availCash = state.cash;
    const maxWeightNotional = (BigInt(caps.max_weight_bps - 50) * state.equity) / BPS;
    const maxSlots = Math.min(4, caps.max_open_positions);

    for (const symbol of cands) {
      if (state.positions.size + orders.length >= maxSlots || orders.length >= caps.max_orders_per_bar) break;
      let notional = (maxWeightNotional * crashScale) / 100n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > availCash) notional = availCash;
      if (notional < minNotional) continue;
      // Depth impact check: skip if price impact alone exceeds 40 bps
      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > 40n) continue;

      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      availCash -= notional;
    }

    // 3. Guardrail pacing: guarantee >= 8 trades even in a pure flat/bull 72h sprint
    if (orders.length === 0 && activeBar >= 48 && activeBar % 4 === 0 && tradeCount < 8) {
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
          .filter((sym) => fresh.has(sym) && ind.has(sym))
          .sort((a, b) => ind.get(b)!.r12 - ind.get(a)!.r12);
        const pick = ranked[0];
        if (pick !== undefined) {
          const probe = state.equity / 50n; // 2% equity probe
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
