/**
 * Minimal deterministic SVG charts rendered to PNG headlessly with resvg (no browser).
 * Every chart carries title, axis labels, units, data basis (feed/adjustment) and a reference CSV name.
 * Gaps (null values) break the line; no interpolated or invented lines.
 */
import { Resvg } from '@resvg/resvg-js';

export interface Line {
  name: string;
  values: (number | null)[];
  color?: string;
  dashed?: boolean;
}

export interface ChartSpec {
  title: string;
  subtitle: string; // feed / adjustment / as-of / source CSV
  dates: string[];
  lines: Line[];
  yLabel: string;
  hlines?: { y: number; label: string; color?: string }[];
  markers?: { date: string; label: string }[];
  bars?: { values: (number | null)[]; label: string }; // lower panel (e.g. volume)
  width?: number;
  height?: number;
  percentAxis?: boolean;
}

const PALETTE = ['#1f5fbf', '#d9822b', '#2e8b57', '#b03a48', '#6a4c93', '#5c6f7b'];

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function niceTicks(min: number, max: number, n = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) return [min];
  const span = max - min;
  const step0 = span / n;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) ?? step0;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-12; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

export function svgChart(spec: ChartSpec): string {
  const W = spec.width ?? 1000;
  const H = spec.height ?? 520;
  const padL = 70;
  const padR = 140;
  const padT = 62;
  const lowerH = spec.bars ? 90 : 0;
  const padB = 50 + lowerH;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = spec.dates.length;
  const all = spec.lines.flatMap((l) => l.values).concat((spec.hlines ?? []).map((h) => h.y)).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  let lo = all.length ? Math.min(...all) : 0;
  let hi = all.length ? Math.max(...all) : 1;
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const pad = (hi - lo) * 0.05;
  lo -= pad;
  hi += pad;
  const x = (i: number) => padL + (n <= 1 ? 0 : (i / (n - 1)) * plotW);
  const y = (v: number) => padT + plotH - ((v - lo) / (hi - lo)) * plotH;
  const fmt = (v: number) => (spec.percentAxis ? `${(v * 100).toFixed(0)}%` : Math.abs(v) >= 1000 ? v.toExponential(1) : v.toFixed(Math.abs(v) < 10 ? 2 : 1));
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Arial, Helvetica, sans-serif">`);
  parts.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);
  parts.push(`<text x="${padL}" y="24" font-size="17" font-weight="bold" fill="#111">${esc(spec.title)}</text>`);
  parts.push(`<text x="${padL}" y="44" font-size="11" fill="#555">${esc(spec.subtitle)}</text>`);
  for (const t of niceTicks(lo, hi)) {
    parts.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="#e5e5e5"/>`);
    parts.push(`<text x="${padL - 6}" y="${(y(t) + 4).toFixed(1)}" font-size="10" text-anchor="end" fill="#444">${fmt(t)}</text>`);
  }
  // x ticks: up to 8 dates
  const step = Math.max(1, Math.floor(n / 8));
  for (let i = 0; i < n; i += step) parts.push(`<text x="${x(i).toFixed(1)}" y="${padT + plotH + 16}" font-size="10" text-anchor="middle" fill="#444">${spec.dates[i]}</text>`);
  parts.push(`<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="#999"/>`);
  parts.push(`<text transform="translate(16 ${padT + plotH / 2}) rotate(-90)" font-size="11" text-anchor="middle" fill="#333">${esc(spec.yLabel)}</text>`);
  parts.push(`<text x="${padL + plotW / 2}" y="${padT + plotH + 34}" font-size="11" text-anchor="middle" fill="#333">Session date (America/New_York)</text>`);
  spec.lines.forEach((l, k) => {
    const color = l.color ?? PALETTE[k % PALETTE.length];
    let d = '';
    let pen = false;
    l.values.forEach((v, i) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        pen = false;
        return;
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `;
      pen = true;
    });
    parts.push(`<path d="${d.trim()}" fill="none" stroke="${color}" stroke-width="1.6"${l.dashed ? ' stroke-dasharray="5 4"' : ''}/>`);
    parts.push(`<rect x="${padL + plotW + 12}" y="${padT + k * 18}" width="12" height="3" fill="${color}"/>`);
    parts.push(`<text x="${padL + plotW + 28}" y="${padT + k * 18 + 5}" font-size="11" fill="#222">${esc(l.name)}</text>`);
  });
  // horizontal levels: labels nudged apart and kept below the legend block
  const legendBottom = padT + spec.lines.length * 18 + 6;
  let lastLabelY = -Infinity;
  for (const h of [...(spec.hlines ?? [])].filter((z) => Number.isFinite(z.y)).sort((p1, p2) => p2.y - p1.y)) {
    parts.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y(h.y).toFixed(1)}" y2="${y(h.y).toFixed(1)}" stroke="${h.color ?? '#b03a48'}" stroke-dasharray="4 3"/>`);
    const ly = Math.max(y(h.y) + 4, lastLabelY + 12, legendBottom + 10);
    lastLabelY = ly;
    parts.push(`<text x="${padL + plotW + 4}" y="${ly.toFixed(1)}" font-size="10" fill="${h.color ?? '#b03a48'}">${esc(h.label)}</text>`);
  }
  for (const m of spec.markers ?? []) {
    const i = spec.dates.indexOf(m.date);
    if (i < 0) continue;
    parts.push(`<line x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${padT}" y2="${padT + plotH}" stroke="#888" stroke-dasharray="2 3"/>`);
    parts.push(`<text x="${(x(i) + 3).toFixed(1)}" y="${padT + 12}" font-size="9" fill="#555">${esc(m.label)}</text>`);
  }
  if (spec.bars) {
    const top = padT + plotH + 44;
    const vals = spec.bars.values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const vmax = vals.length ? Math.max(...vals) : 1;
    const bw = Math.max(1, plotW / Math.max(1, n) - 0.5);
    spec.bars.values.forEach((v, i) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || vmax <= 0) return;
      const h = (v / vmax) * (lowerH - 10);
      parts.push(`<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(top + lowerH - 10 - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="#9db3d1"/>`);
    });
    parts.push(`<text x="${padL}" y="${top - 2}" font-size="10" fill="#444">${esc(spec.bars.label)}</text>`);
  }
  parts.push('</svg>');
  return parts.join('\n');
}

export function renderPng(svg: string): Buffer {
  const r = new Resvg(svg, { fitTo: { mode: 'original' }, font: { loadSystemFonts: true, defaultFontFamily: 'Arial' } });
  return Buffer.from(r.render().asPng());
}
