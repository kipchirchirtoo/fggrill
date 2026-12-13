import { NextFunction, Request, Response } from 'express';
import { logger } from './logger';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<void> | void;
type Replay = { status: number; body: any };

/**
 * Wraps a "create something" route so an identical submission repeated within a few
 * seconds (double tap, touchscreen double-touch, client retry) is answered with the
 * FIRST request's response instead of creating a second record.
 *
 * The first request is registered before any work starts, so a copy that arrives while
 * the first is still being saved waits for it — a plain "look in the database first"
 * check loses that race when the copies are only ~0.1 s apart.
 *
 * - Only successful (2xx) first responses are replayed; if the first attempt failed, the
 *   next one runs normally (so a legitimate retry is never blocked).
 * - keyFn returns null to skip the guard for a request (e.g. nothing to compare).
 * - In-memory: it covers one server process, which is how the backend runs on Render.
 */
export function duplicateSubmitGuard(
  handler: Handler,
  keyFn: (req: Request) => string | null,
  options: { windowMs?: number; label?: string } = {}
): Handler {
  const windowMs = options.windowMs ?? 4000;
  const label = options.label ?? 'duplicateSubmitGuard';
  const recent = new Map<string, { at: number; done: Promise<Replay | null> }>();

  return async (req, res, next) => {
    const now = Date.now();
    for (const [key, entry] of recent) {
      if (now - entry.at > windowMs) recent.delete(key);
    }

    const key = keyFn(req);
    if (!key) {
      await handler(req, res, next);
      return;
    }

    const earlier = recent.get(key);
    if (earlier && now - earlier.at <= windowMs) {
      const replay = await earlier.done;
      if (replay && replay.status >= 200 && replay.status < 300) {
        logger.warn(`${label}: duplicate submission suppressed; returning the first response`);
        res.status(replay.status).json({ ...replay.body, duplicate_suppressed: true });
        return;
      }
      // First attempt failed: fall through and process this one normally.
    }

    let settle!: (value: Replay | null) => void;
    const done = new Promise<Replay | null>((resolve) => {
      settle = resolve;
    });
    recent.set(key, { at: now, done });

    const originalJson = res.json.bind(res);
    res.json = ((body: any) => {
      settle({ status: res.statusCode, body });
      return originalJson(body);
    }) as typeof res.json;
    res.once('close', () => settle(null));
    res.once('finish', () => {
      // A failed request must not block a legitimate retry.
      if (res.statusCode >= 400 && recent.get(key)?.done === done) recent.delete(key);
      settle(null);
    });

    await handler(req, res, next);
  };
}
