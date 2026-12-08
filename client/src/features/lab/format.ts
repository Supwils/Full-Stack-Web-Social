/** Number and date formatting shared by every lab panel (Era 2 and Era 3). */
const DASH = '—';

export const finite = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v);

/** Similarities, slopes and SDs: 3 decimals by default; null/NaN render as a dash. */
export function fmtNum(v: number | null | undefined, digits = 3): string {
  return finite(v) ? v.toFixed(digits) : DASH;
}

/**
 * Slopes, SDs and between/within spreads: `sig` significant digits, so a slope
 * of 0.0014 does not read as 0.001 and a small mean does not collapse to 0.000.
 * Exact zero (and negative zero) prints `0`; null/NaN render as a dash.
 */
export function fmtSig(v: number | null | undefined, sig = 4): string {
  if (!finite(v)) return DASH;
  if (v === 0) return '0';
  const decimals = Math.max(0, sig - 1 - Math.floor(Math.log10(Math.abs(v))));
  return v.toFixed(Math.min(decimals, 20));
}

/** Shares and rates: a percentage with one decimal. */
export function fmtPct(v: number | null | undefined): string {
  return finite(v) ? `${(v * 100).toFixed(1)}%` : DASH;
}

/** Observed ÷ expected. */
export function fmtRatio(v: number | null | undefined): string {
  return finite(v) ? `${v.toFixed(2)}×` : DASH;
}

/** ISO instant → `YYYY-MM-DD`, the convention every lab panel uses. */
export function day(iso: string | null): string {
  return iso ? iso.slice(0, 10) : DASH;
}
