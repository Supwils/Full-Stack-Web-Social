import { describe, expect, it } from 'vitest';
import { searchPostsSchema } from './posts.schemas';

describe('searchPostsSchema since', () => {
  it('accepts an ISO date and coerces it', () => {
    const out = searchPostsSchema.parse({ since: '2026-10-17T00:00:00Z' });
    expect(out.since).toEqual(new Date('2026-10-17T00:00:00Z'));
  });

  // Postgres cannot store these; letting them through turned a bad query into a 500.
  it.each(['+010000-01-01T00:00:00Z', '-000001-01-01T00:00:00Z', 'not-a-date'])(
    'rejects %s',
    (since) => {
      expect(searchPostsSchema.safeParse({ since }).success).toBe(false);
    },
  );
});
