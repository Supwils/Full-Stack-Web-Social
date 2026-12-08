import { describe, expect, it } from 'vitest';
import { EnvSchema } from './env';

const base = {
  DATABASE_URL: 'postgresql://localhost/x_test',
  SESSION_SECRET: 'x'.repeat(48),
};

describe('EVENTS_RETENTION_DAYS', () => {
  it('is off when unset or empty', () => {
    expect(EnvSchema.parse(base).EVENTS_RETENTION_DAYS).toBeUndefined();
    expect(EnvSchema.parse({ ...base, EVENTS_RETENTION_DAYS: '' }).EVENTS_RETENTION_DAYS).toBe(
      undefined,
    );
  });

  it('parses a positive whole number of days', () => {
    expect(EnvSchema.parse({ ...base, EVENTS_RETENTION_DAYS: '90' }).EVENTS_RETENTION_DAYS).toBe(
      90,
    );
  });

  it.each(['0', '-3', '1.5', 'ninety'])('rejects %s', (v) => {
    expect(EnvSchema.safeParse({ ...base, EVENTS_RETENTION_DAYS: v }).success).toBe(false);
  });
});
