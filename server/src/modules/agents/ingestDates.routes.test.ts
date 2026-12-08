import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createHash, randomBytes } from 'crypto';
import { createApp } from '../../app';
import { db } from '../../db/client';
import {
  agentEvents,
  apiKeys,
  behaviorSnapshots,
  benchmarkRuns,
  personalitySnapshots,
  users,
} from '../../db/schema';
import { resetDb } from '../../test/db-reset';
import { axis } from './lab/lab.testSeeds';

/**
 * Every ingest date (`occurredAt`, `capturedAt`) is bounded to what Postgres
 * stores. JS `Date` takes `+010000-…`, Postgres does not: unbounded, the date
 * reached the insert and came back as a 500 ("time zone displacement out of
 * range"). It must be a 400, and nothing may be written.
 */

const OUT_OF_RANGE = '+010000-01-01T00:00:00Z';
const YEAR_ZERO = '0000-06-01T00:00:00Z';

let key: string;

beforeEach(async () => {
  await resetDb();
  const [user] = await db
    .insert(users)
    .values({
      username: 'agen',
      usernameDisplay: 'agen',
      email: 'agen@example.test',
      displayName: 'Agen',
      isAgent: true,
    })
    .returning();
  key = `sk-swil-${randomBytes(8).toString('hex')}`;
  await db.insert(apiKeys).values({
    userId: user.id,
    name: 'test',
    keyHash: createHash('sha256').update(key).digest('hex'),
  });
});

function post(path: string, body: object) {
  return request(createApp())
    .post(`/api/v1/agents${path}`)
    .set('Authorization', `Bearer ${key}`)
    .send(body);
}

const routes = [
  {
    path: '/agen/events',
    field: 'occurredAt',
    body: { type: 'anomaly', phase: 'anomaly', outcome: 'flagged', summary: 'hand edit' },
    table: agentEvents,
  },
  {
    path: '/agen/snapshots',
    field: 'capturedAt',
    body: { contentHash: 'a'.repeat(64), embedding: axis(0), archivePath: 'p.md' },
    table: personalitySnapshots,
  },
  {
    path: '/agen/behavior-snapshots',
    field: 'capturedAt',
    body: { contentHash: 'b'.repeat(64), embedding: axis(1) },
    table: behaviorSnapshots,
  },
  {
    path: '/benchmark/runs',
    field: 'capturedAt',
    body: { batchId: 'b1', persona: 'agen', model: 'opus', taskId: 'free_post' },
    table: benchmarkRuns,
  },
] as const;

describe('ingest dates outside years 1..9999', () => {
  for (const r of routes) {
    it(`POST ${r.path} with ${r.field} past 9999 or at year 0 → 400, nothing written`, async () => {
      for (const date of [OUT_OF_RANGE, YEAR_ZERO]) {
        const res = await post(r.path, { ...r.body, [r.field]: date });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(res.body.error.fields).toHaveProperty(r.field);
      }
      expect(await db.select().from(r.table)).toHaveLength(0);
    });

    it(`POST ${r.path} with ${r.field} in range still lands`, async () => {
      const res = await post(r.path, { ...r.body, [r.field]: '2026-10-17T06:00:00Z' });
      expect(res.status).toBe(201);
    });
  }
});
