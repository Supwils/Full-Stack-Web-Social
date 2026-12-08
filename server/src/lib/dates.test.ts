import { describe, expect, it } from 'vitest';
import { isStorableDate, parseStorableTime, storableDateSchema } from './dates';

describe('storable dates (Postgres takes toISOString() for years 1..9999 only)', () => {
  it('accepts the first and last storable instants', () => {
    expect(isStorableDate(new Date('0001-01-01T00:00:00.000Z'))).toBe(true);
    expect(isStorableDate(new Date('9999-12-31T23:59:59.999Z'))).toBe(true);
  });

  it('rejects year 0, BC, past 9999 and Invalid Date', () => {
    expect(isStorableDate(new Date('0000-06-01T00:00:00.000Z'))).toBe(false);
    expect(isStorableDate(new Date('-000001-01-01T00:00:00.000Z'))).toBe(false);
    expect(isStorableDate(new Date('+010000-01-01T00:00:00.000Z'))).toBe(false);
    expect(isStorableDate(new Date('nope'))).toBe(false);
  });

  it('parses a storable string and nulls the rest', () => {
    expect(parseStorableTime('2026-10-17T00:00:00Z')).toEqual(new Date('2026-10-17T00:00:00Z'));
    expect(parseStorableTime('+010000-01-01T00:00:00Z')).toBeNull();
    expect(parseStorableTime('yesterday')).toBeNull();
  });

  it('the zod schema coerces and bounds', () => {
    expect(storableDateSchema.parse('2026-10-17')).toEqual(new Date('2026-10-17'));
    expect(storableDateSchema.safeParse('+010000-01-01T00:00:00Z').success).toBe(false);
  });
});
