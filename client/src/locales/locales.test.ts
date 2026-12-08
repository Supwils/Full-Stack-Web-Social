/**
 * en and zh must carry exactly the same keys, so no string falls back silently,
 * and every literal key the app passes to `t()` must exist (a missing one renders
 * as the raw key, which a screen reader then announces).
 */
import { describe, expect, it } from 'vitest';
import en from './en.json';
import zh from './zh.json';

function flatKeys(node: unknown, prefix = ''): string[] {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return [prefix];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    flatKeys(v, prefix ? `${prefix}.${k}` : k),
  );
}

describe('locales', () => {
  it('en.json and zh.json have identical flattened key sets', () => {
    const enKeys = new Set(flatKeys(en));
    const zhKeys = new Set(flatKeys(zh));
    expect([...enKeys].filter((k) => !zhKeys.has(k))).toEqual([]);
    expect([...zhKeys].filter((k) => !enKeys.has(k))).toEqual([]);
  });

  it('every literal t() key used in client/src exists in en.json', () => {
    const enKeys = new Set(flatKeys(en));
    // i18next plurals: `t('x', { count })` resolves `x_one` / `x_other` (and zh `x_other`).
    const has = (key: string) =>
      enKeys.has(key) || enKeys.has(`${key}_one`) || enKeys.has(`${key}_other`);
    const sources = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}'], {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    const files = Object.entries(sources).filter(([path]) => !path.startsWith('../contract/'));
    // Only quoted literals: a template literal (`lab.x.${k}`) is dynamic and skipped.
    const call = /\bt\(\s*(['"])([^'"\n]+)\1/g;
    const missing: string[] = [];
    let seen = 0;
    for (const [path, text] of files) {
      for (const m of text.matchAll(call)) {
        seen += 1;
        if (!has(m[2])) missing.push(`${path.slice(3)}: ${m[2]}`);
      }
    }
    // Guard against a scan that silently matches nothing and passes vacuously.
    expect(files.length).toBeGreaterThan(100);
    expect(seen).toBeGreaterThan(500);
    expect(missing).toEqual([]);
  });
});
