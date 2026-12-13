// Pump.fun 6h Free Paper Replay — regime-gated momentum continuation, time-boxed.
// Fresh implementation: skip first 30m, VWAP+EMA regime, volume breakout,
// chase filter, ATR stop/trail, TP1 partial, time-stop, DD governor,
// adaptive 2-10 trades, hour-5 fallback, kill-switch.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export interface Bar {
  t: number; // ms epoch
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  buyVolume?: number;
  sellVolume?: number;
}

export interface TradeSignal {
  index: number;
  time: number;
  side: "long";
  entry: number;
  stop: number;
  takeProfit1: number;
  sizeFraction: number;
  reason: string;
}

const P = {
  skipMs: 30 * 60_000,
  netBuyMin: 0.55,
  volZMin: 2.0,
  breakoutBars: 15,
  breakoutPct: 0.005,
  chaseSlipMax: 0.015,
  stopPct: 0.018,
  atrStopMult: 1.2,
  tp1Pct: 0.03,
  tp1Fraction: 0.5,
  breakevenPlus: 0.003,
  trailAtrMult: 1.5,
  timeStopMs: 60 * 60_000,
  riskPerTrade: 0.015,
  riskCap: 0.02,
  maxTrades: 10,
  minTrades: 2,
  fallbackHourMs: 5 * 60 * 60_000,
  killSwitchPnl: -0.06,
  killLosers: 4,
  ddSoft: -0.12,
  ddHard: -0.18,
} as const;

function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0] ?? 0;
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0] : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function atr(bars: Bar[], period = 14): number[] {
  const out: number[] = new Array(bars.length).fill(0);
  let prev = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const pc = i > 0 ? bars[i - 1].close : b.open;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    prev = i === 0 ? tr : (prev * (period - 1) + tr) / period;
    out[i] = prev;
  }
  return out;
}

function vwapSeries(bars: Bar[]): number[] {
  const out: number[] = [];
  let pv = 0;
  let vol = 0;
  for (const b of bars) {
    const typical = (b.high + b.low + b.close) / 3;
    pv += typical * Math.max(b.volume, 0);
    vol += Math.max(b.volume, 0);
    out.push(vol > 0 ? pv / vol : b.close);
  }
  return out;
}

function meanStd(xs: number[]): { mean: number; std: number } {
  if (!xs.length) return { mean: 0, std: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const varr = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length;
  return { mean, std: Math.sqrt(varr) };
}

export interface SimResult {
  signals: TradeSignal[];
  pnlFraction: number;
  trades: number;
  maxDrawdown: number;
  killed: boolean;
}

export function runStrategy(barsIn: Bar[]): SimResult {
  const bars = [...barsIn].filter((b) => b.close > 0).sort((a, b) => a.t - b.t);
  if (bars.length < 20) return { signals: [], pnlFraction: 0, trades: 0, maxDrawdown: 0, killed: false };
  const start = bars[0].t;
  const closes = bars.map((b) => b.close);
  const emas = ema(closes, 21);
  const atrs = atr(bars);
  const vwaps = vwapSeries(bars);

  let equity = 1;
  let peak = 1;
  let maxDD = 0;
  let losers = 0;
  let killed = false;
  const signals: TradeSignal[] = [];

  let i = 0;
  while (i < bars.length && signals.length < P.maxTrades && !killed) {
    const b = bars[i];
    const elapsed = b.t - start;
    const dd = equity / peak - 1;
    if (dd <= P.ddHard) break;
    const riskScale = dd <= P.ddSoft ? 0.5 : 1;

    const inSkip = elapsed < P.skipMs;
    const fallbackDue = elapsed >= P.fallbackHourMs && signals.length === 0;
    let enter = false;
    let reason = "";

    if (!inSkip && i >= P.breakoutBars) {
      const priorHigh = Math.max(...bars.slice(i - P.breakoutBars, i).map((x) => x.high));
      const breakout = b.close >= priorHigh * (1 + P.breakoutPct);
      const volWindow = bars.slice(Math.max(0, i - 30), i).map((x) => x.volume);
      const { mean, std } = meanStd(volWindow);
      const volZ = std > 0 ? (b.volume - mean) / std : 0;
      const buy = b.buyVolume ?? b.volume * 0.5;
      const sell = b.sellVolume ?? b.volume * 0.5;
      const netBuy = buy + sell > 0 ? buy / (buy + sell) : 0.5;
      const emaSlopeUp = i >= 3 && emas[i] > emas[i - 3];
      const regime = b.close > vwaps[i] && emaSlopeUp && netBuy > P.netBuyMin;
      const slip = priorHigh > 0 ? b.close / priorHigh - 1 : 0;
      const chaseOk = slip <= P.chaseSlipMax;
      if (regime && breakout && volZ > P.volZMin && chaseOk) {
        enter = true;
        reason = `regime+breakout volZ=${volZ.toFixed(2)} netBuy=${netBuy.toFixed(2)}`;
      } else if (fallbackDue && b.close > vwaps[i] && emaSlopeUp && chaseOk) {
        enter = true;
        reason = "hour5-fallback regime";
      }
    }

    if (!enter) { i++; continue; }

    // Entry at next bar open (fill realism), else current close.
    const entryBar = bars[i + 1] ?? b;
    const entry = entryBar.open > 0 ? entryBar.open : b.close;
    const atrNow = atrs[i] || entry * 0.01;
    const stopDist = Math.max(entry * P.stopPct, P.atrStopMult * atrNow);
    const stop = entry - stopDist;
    const risk = Math.min(P.riskPerTrade, P.riskCap) * riskScale;
    const sizeFraction = Math.min(1, risk / Math.max(stopDist / entry, 1e-9));
    signals.push({
      index: i, time: entryBar.t, side: "long", entry, stop,
      takeProfit1: entry * (1 + P.tp1Pct), sizeFraction, reason,
    });

    // Simulate exit: TP1 partial 50% -> breakeven+0.3%, ATR trail, time-stop 60m.
    let remaining = 1;
    let realized = 0;
    let curStop = stop;
    let highWater = entry;
    let exitIdx = Math.min(bars.length - 1, i + 1);
    for (let j = i + 1; j < bars.length; j++) {
      const bar = bars[j];
      exitIdx = j;
      highWater = Math.max(highWater, bar.high);
      if (remaining === 1 && bar.high >= entry * (1 + P.tp1Pct)) {
        realized += P.tp1Fraction * P.tp1Pct;
        remaining = 1 - P.tp1Fraction;
        curStop = Math.max(curStop, entry * (1 + P.breakevenPlus));
      }
      const trail = highWater - P.trailAtrMult * (atrs[j] || atrNow);
      if (remaining < 1) curStop = Math.max(curStop, trail);
      if (bar.low <= curStop) {
        realized += remaining * (curStop / entry - 1);
        remaining = 0;
        break;
      }
      if (bar.t - entryBar.t >= P.timeStopMs) {
        realized += remaining * (bar.close / entry - 1);
        remaining = 0;
        break;
      }
      if (j === bars.length - 1) {
        realized += remaining * (bar.close / entry - 1);
        remaining = 0;
      }
    }
    const tradePnl = realized * sizeFraction;
    equity *= 1 + tradePnl;
    peak = Math.max(peak, equity);
    maxDD = Math.min(maxDD, equity / peak - 1);
    losers = tradePnl < 0 ? losers + 1 : 0;
    if (equity - 1 <= P.killSwitchPnl || losers >= P.killLosers) killed = true;
    i = Math.max(exitIdx + 1, i + 1);
  }

  return { signals, pnlFraction: equity - 1, trades: signals.length, maxDrawdown: maxDD, killed };
}

// Held-out halves freeze: params are constants above; halves only validate.
export function heldOutCheck(bars: Bar[]): { first: SimResult; second: SimResult } {
  const mid = Math.floor(bars.length / 2);
  return { first: runStrategy(bars.slice(0, mid)), second: runStrategy(bars.slice(mid)) };
}

export default runStrategy;

const isMain = (() => {
  try { return process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]; }
  catch { return false; }
})();

if (isMain) {
  const here = dirname(fileURLToPath(import.meta.url));
  void here;
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  mkdirSync(outDir, { recursive: true });
  // Deterministic synthetic smoke series (no external data dependency).
  const bars: Bar[] = [];
  let price = 1;
  for (let k = 0; k < 360; k++) {
    const drift = k > 60 && k < 180 ? 0.004 : k >= 180 ? -0.001 : 0.0002;
    const open = price;
    price = Math.max(0.01, price * (1 + drift + Math.sin(k / 7) * 0.002));
    bars.push({
      t: k * 60_000, open, high: Math.max(open, price) * 1.003,
      low: Math.min(open, price) * 0.997, close: price,
      volume: k % 47 === 0 && k > 60 ? 5000 : 1000 + (k % 5) * 50,
      buyVolume: 700, sellVolume: 300,
    });
  }
  const result = runStrategy(bars);
  writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ trades: result.trades, pnlFraction: result.pnlFraction }));
}
