import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../db/client';
import { events as eventsTable } from '../../db/schema';
import { optionalUser } from '../../middlewares/auth';
import { asyncHandler } from '../../middlewares/asyncHandler';
import { validate } from '../../middlewares/validate';
import { eventIngestLimiter } from '../../middlewares/rateLimit';
import { ok } from '../../lib/respond';
import { logger } from '../../lib/logger';

/**
 * Lightweight analytics ingest. Accepts a batch (1–50) of client-side events
 * and inserts them with the resolved user (if any) and the requester IP.
 *
 * Best-effort: failures are logged but never surface to the client — analytics
 * loss must never break a session.
 */

/** Per-event ceiling on the stored context, in UTF-8 bytes of its JSON. The
 *  client's largest payload (a web_vital) is ~200 bytes; without a cap an
 *  anonymous caller could write ~100 KB a request. */
export const EVENT_CONTEXT_MAX_BYTES = 2048;

const eventSchema = z.object({
  type: z.string().trim().min(1).max(50),
  sessionId: z.string().trim().min(1).max(100),
  context: z
    .record(z.unknown())
    .refine((c) => Buffer.byteLength(JSON.stringify(c), 'utf8') <= EVENT_CONTEXT_MAX_BYTES, {
      message: `context must serialize to at most ${EVENT_CONTEXT_MAX_BYTES} bytes`,
    })
    .optional(),
});

const batchSchema = z.object({
  events: z.array(eventSchema).min(1).max(50),
});

export const eventsRouter = Router();

eventsRouter.post(
  '/',
  optionalUser,
  eventIngestLimiter,
  validate(batchSchema, 'body'),
  asyncHandler(async (req, res) => {
    const { events } = req.body as z.infer<typeof batchSchema>;
    const userId = req.user?.id ?? null;
    const ip = req.ip ?? null;

    try {
      await db.insert(eventsTable).values(
        events.map((e) => ({
          type: e.type,
          userId,
          sessionId: e.sessionId,
          context: e.context ?? {},
          ip,
        })),
      );
    } catch (err) {
      // Non-fatal — analytics writes never break the request
      logger.warn({ err, count: events.length }, 'event ingest partial failure');
    }
    return ok(res, { received: events.length });
  }),
);
