import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';

/**
 * Short-lived, in-process response cache + request coalescing for the hot polling endpoints.
 *
 * Why: every till, kitchen screen and cashier station polls the same handful of list endpoints
 * every few seconds, and several tills often fire the identical request in the same instant.
 * Each one used to run its own set of database queries (0.7 – 2 s each), which starved the
 * connection pool and slowed every branch.
 *
 * Safety rules:
 *  - The key includes a hash of the caller's Authorization header, so one user's response is
 *    only ever replayed to the SAME session (these handlers filter by the caller's role,
 *    outlets and branch, so responses must never be shared across users).
 *  - Only GET, only HTTP 200, only the allow-listed paths below.
 *  - Any successful write (POST/PUT/PATCH/DELETE) anywhere bumps a global epoch which is part
 *    of the key, so a screen that just paid / voided / marked something never reads older data
 *    than its own change. Requests that arrive while an identical one is running share it
 *    (only when no write happened in between).
 *  - Per process and bounded in size. Nothing is persisted.
 */

interface Rule { test: RegExp; ttlMs: number }

// Paths are relative to /api.
const RULES: Rule[] = [
  { test: /^\/cashier\/unpaid-orders\/?$/, ttlMs: 3000 },
  { test: /^\/cashier\/unpaid-bills\/?$/, ttlMs: 3000 },
  { test: /^\/cashier\/stats\/?$/, ttlMs: 5000 },
  { test: /^\/cashier\/shifts\/?$/, ttlMs: 5000 },
  { test: /^\/cashier\/shifts\/[0-9a-f-]{36}\/?$/i, ttlMs: 5000 },
  { test: /^\/pos\/captain-orders\/?$/, ttlMs: 3000 },
  { test: /^\/restaurant\/kitchen\/orders\/?$/, ttlMs: 3000 },
  { test: /^\/restaurant\/kitchen\/orders\/history\/?$/, ttlMs: 4000 },
  { test: /^\/pos-terminals\/device\/status\/?$/, ttlMs: 5000 },
  { test: /^\/notifications\/unread-count\/?$/, ttlMs: 5000 },
  { test: /^\/notifications\/?$/, ttlMs: 4000 },
  { test: /^\/payments-verification\/?$/, ttlMs: 5000 },
];

const NO_INVALIDATE = /^\/(auth|pos-terminals\/device)\//;

const MAX_ENTRIES = 300;
const MAX_BODY_CHARS = 1_500_000;

interface Entry { status: number; body: string; expiresAt: number; epoch: number }
interface Flight { epoch: number; promise: Promise<Entry | null> }

const store = new Map<string, Entry>();
const flights = new Map<string, Flight>();
let epoch = 0;

const hashAuth = (req: Request): string | null => {
  const auth = String(req.headers.authorization || '');
  if (!auth) return null;
  return crypto.createHash('sha1').update(auth).digest('hex').slice(0, 20);
};

const sweep = () => {
  const now = Date.now();
  for (const [k, v] of store) if (v.expiresAt <= now || v.epoch !== epoch) store.delete(k);
  while (store.size > MAX_ENTRIES) {
    const first = store.keys().next().value;
    if (first === undefined) break;
    store.delete(first);
  }
};

const replay = (res: Response, entry: Entry, tag: string) => {
  res.setHeader('X-Short-Cache', tag);
  res.status(entry.status).type('application/json').send(entry.body);
};

export function shortResponseCache(req: Request, res: Response, next: NextFunction): void {
  const method = req.method;

  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    // Any successful write invalidates everything cached here.
    // (Logins / device handshakes change nothing the cached lists show, and happen constantly.)
    if (!NO_INVALIDATE.test(req.path)) {
      res.on('finish', () => { if (res.statusCode < 400) epoch++; });
    }
    next();
    return;
  }
  if (method !== 'GET') { next(); return; }

  const path = req.path;
  const rule = RULES.find((r) => r.test.test(path));
  const who = hashAuth(req);
  if (!rule || !who) { next(); return; }

  const key = `${who}|${req.originalUrl}`;
  const startEpoch = epoch;

  const hit = store.get(key);
  if (hit && hit.epoch === epoch && hit.expiresAt > Date.now()) {
    replay(res, hit, 'HIT');
    return;
  }

  const running = flights.get(key);
  if (running && running.epoch === epoch) {
    running.promise.then((entry) => {
      if (res.headersSent) return;
      if (entry) replay(res, entry, 'SHARED');
      else next();
    }).catch(() => { if (!res.headersSent) next(); });
    return;
  }

  let settle: (e: Entry | null) => void = () => {};
  const promise = new Promise<Entry | null>((resolve) => { settle = resolve; });
  const flight: Flight = { epoch: startEpoch, promise };
  flights.set(key, flight);
  const done = (e: Entry | null) => {
    if (flights.get(key) === flight) flights.delete(key);
    settle(e);
  };

  const originalJson = res.json.bind(res);
  res.json = (payload: unknown): Response => {
    let text: string | null = null;
    try { text = JSON.stringify(payload); } catch { text = null; }
    if (text === null || res.statusCode !== 200 || text.length > MAX_BODY_CHARS) {
      done(null);
      return originalJson(payload);
    }
    // A write that finished while this request was running makes the result possibly stale.
    if (epoch === startEpoch) {
      const entry: Entry = { status: 200, body: text, expiresAt: Date.now() + rule.ttlMs, epoch: startEpoch };
      store.set(key, entry);
      if (store.size > MAX_ENTRIES) sweep();
      done(entry);
    } else {
      done(null);
    }
    res.setHeader('X-Short-Cache', 'MISS');
    return res.type('application/json').send(text);
  };
  res.on('close', () => done(null));
  next();
}
