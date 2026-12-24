import db from '../db';
import { logger } from '../utils/logger';

type SessionRegistration = {
  userId: string;
  sessionId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  deviceInfo?: Record<string, any> | null;
  expiresAt?: string | null;
};

let sessionTableAvailable: boolean | null = null;

// Every authenticated request used to run a SELECT on active_sessions AND an UPDATE of
// last_activity. With ~6 requests a second that is ~270,000 reads and 270,000 writes per 12 hours,
// all through the shared connection pool. A valid session is now trusted for a few seconds, and the
// last_activity stamp is written at most once a minute per session. A session revoked from this
// server (logout, re-login) is dropped from the cache immediately; one revoked any other way is
// cut off within SESSION_VALID_CACHE_MS.
const SESSION_VALID_CACHE_MS = 10_000;
const SESSION_TOUCH_INTERVAL_MS = 60_000;
const validSessionCache = new Map<string, number>();
const lastTouchAt = new Map<string, number>();
const sessionCacheKey = (sessionId: string, userId: string) => `${sessionId}|${userId}`;
const trimMap = (map: Map<string, number>) => {
  if (map.size < 5000) return;
  const now = Date.now();
  for (const [k, v] of map) if (v < now - SESSION_TOUCH_INTERVAL_MS) map.delete(k);
  if (map.size >= 5000) map.clear();
};

const isMissingRelationError = (error: unknown): boolean => {
  const code = (error as any)?.code;
  return code === '42P01';
};

async function ensureSessionTable(): Promise<boolean> {
  if (sessionTableAvailable !== null) return sessionTableAvailable;
  try {
    const res = await db.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE  table_schema = 'public'
        AND    table_name   = 'active_sessions'
      );
    `);
    sessionTableAvailable = res.rows[0]?.exists === true;
    if (!sessionTableAvailable) {
      logger.warn('active_sessions table not available yet; session registry running in compatibility mode');
    }
  } catch (error) {
    sessionTableAvailable = false;
    logger.warn('active_sessions table not available yet; session registry running in compatibility mode');
  }
  return sessionTableAvailable;
}

export async function registerManagedSession(input: SessionRegistration): Promise<void> {
  if (!(await ensureSessionTable())) return;

  await db.query(
    `
      INSERT INTO active_sessions (
        user_id,
        session_token,
        ip_address,
        user_agent,
        device_info,
        expires_at,
        last_activity,
        is_active
      )
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz, NOW(), TRUE)
      ON CONFLICT (session_token)
      DO UPDATE SET
        user_id = EXCLUDED.user_id,
        ip_address = EXCLUDED.ip_address,
        user_agent = EXCLUDED.user_agent,
        device_info = EXCLUDED.device_info,
        expires_at = EXCLUDED.expires_at,
        last_activity = NOW(),
        is_active = TRUE
    `,
    [
      input.userId,
      input.sessionId,
      input.ipAddress ?? null,
      input.userAgent ?? null,
      JSON.stringify(input.deviceInfo || {}),
      input.expiresAt ?? null
    ]
  );
}

export async function revokeManagedSession(sessionId: string | null | undefined): Promise<void> {
  if (!sessionId || !(await ensureSessionTable())) return;

  for (const key of Array.from(validSessionCache.keys())) {
    if (key.startsWith(`${sessionId}|`)) validSessionCache.delete(key);
  }
  lastTouchAt.delete(sessionId);

  await db.query(
    `
      UPDATE active_sessions
      SET is_active = FALSE, last_activity = NOW()
      WHERE session_token = $1
    `,
    [sessionId]
  );
}

export async function isManagedSessionActive(sessionId: string, userId: string): Promise<boolean | null> {
  if (!(await ensureSessionTable())) return null;

  const cacheKey = sessionCacheKey(sessionId, userId);
  const cachedUntil = validSessionCache.get(cacheKey);
  if (cachedUntil && cachedUntil > Date.now()) return true;

  const result = await db.query(
    `
      SELECT is_active, expires_at
      FROM active_sessions
      WHERE session_token = $1
        AND user_id = $2
      LIMIT 1
    `,
    [sessionId, userId]
  );

  const row = result.rows[0];
  if (!row) return false;
  if (row.is_active !== true) return false;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return false;
  trimMap(validSessionCache);
  validSessionCache.set(cacheKey, Date.now() + SESSION_VALID_CACHE_MS);
  return true;
}

export async function touchManagedSession(sessionId: string | null | undefined): Promise<void> {
  if (!sessionId || !(await ensureSessionTable())) return;

  const now = Date.now();
  const previous = lastTouchAt.get(sessionId) || 0;
  if (now - previous < SESSION_TOUCH_INTERVAL_MS) return;
  trimMap(lastTouchAt);
  lastTouchAt.set(sessionId, now);

  await db.query(
    `
      UPDATE active_sessions
      SET last_activity = NOW()
      WHERE session_token = $1
        AND is_active = TRUE
    `,
    [sessionId]
  );
}
