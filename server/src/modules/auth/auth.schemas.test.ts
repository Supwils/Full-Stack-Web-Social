import { describe, expect, it } from 'vitest';
import { loginSchema, passwordSchema } from './auth.schemas';

describe('loginSchema', () => {
  it('trims the identifier', () => {
    expect(loginSchema.parse({ usernameOrEmail: '  alice ', password: 'pw' })).toEqual({
      usernameOrEmail: 'alice',
      password: 'pw',
    });
  });

  it('rejects a whitespace-only identifier and one longer than an email can be', () => {
    expect(loginSchema.safeParse({ usernameOrEmail: '   ', password: 'pw' }).success).toBe(false);
    expect(
      loginSchema.safeParse({ usernameOrEmail: 'a'.repeat(255), password: 'pw' }).success,
    ).toBe(false);
    expect(
      loginSchema.safeParse({ usernameOrEmail: 'a'.repeat(254), password: 'pw' }).success,
    ).toBe(true);
  });

  it('accepts every password register accepts and nothing longer', () => {
    const longest = 'p'.repeat(128);
    expect(passwordSchema.safeParse(longest).success).toBe(true);
    expect(loginSchema.safeParse({ usernameOrEmail: 'alice', password: longest }).success).toBe(
      true,
    );
    expect(
      loginSchema.safeParse({ usernameOrEmail: 'alice', password: `${longest}p` }).success,
    ).toBe(false);
  });
});
