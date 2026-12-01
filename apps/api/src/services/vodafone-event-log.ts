// ============================================================
// Vodafone (VI) event log: everything VI sends us, in one place.
//
//   - the voicebot WebSocket: connect (ip, user agent), every non-audio
//     message as received, socket errors, close (code, reason, duration,
//     message and audio-frame counts). A stream that connects and never sends
//     `start` is logged too: nothing else records it.
//   - VI's HTTP APIs (OBD Campaign API, Pull Report API): every reply with
//     its status, duration and body, and requests that got no reply.
//
// Each event goes to the app log (msg "vodafone-event", always) and to the
// vodafone_event_log table (migration 029), so it can be read without SSH
// and survives PM2 log rotation. Passwords and tokens are redacted.
//
// Never on the call's critical path: every write is fire-and-forget (not
// awaited, errors caught), on its own small database pool so a call's own
// queries never wait behind a log write, and with at most
// MAX_PENDING_WRITES queued (beyond that the row is skipped; the app log
// line is still written). Missing table (migration 029 not run): one
// warning, then the app log alone until the table exists.
// Off switch: VODAFONE_EVENT_LOG=false. Rows are deleted
// VODAFONE_EVENT_LOG_RETENTION_DAYS (default 15) after they were added.
// ============================================================

import { Pool } from "pg";
import { env } from "../config/env";

type Log = {
  info: (o: object, m: string) => void;
  warn: (o: object, m: string) => void;
};

export type VodafoneEventSource = "ws" | "obd_api" | "report_api";
export type VodafoneEventName = "ws_connect" | "ws_message" | "ws_error" | "ws_close" | "api_response" | "api_error";

export interface VodafoneEvent {
  source: VodafoneEventSource;
  event: VodafoneEventName;
  customerId?: string | null;
  streamId?: string | null;
  callId?: string | null;
  remoteIp?: string | null;
  httpStatus?: number | null;
  durationMs?: number | null;
  payload?: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_KEY_RE = /pass(word)?|token|secret|authorization|api[_-]?key/i;
/** Cap per stored payload: a pull report can be large. */
const MAX_DB_PAYLOAD_CHARS = 256_000;
/** Cap per app-log line. */
const MAX_LOG_PAYLOAD_CHARS = 16_384;
const MISSING_TABLE_RETRY_MS = 10 * 60_000;
const MAX_PENDING_WRITES = 500;
const DEFAULT_RETENTION_DAYS = 15;

// Separate from the app pool (config/db.ts, max 20): logging can use at most
// two connections and never takes one a call needs.
let logPool: Pool | null = null;
function getLogPool(): Pool {
  if (!logPool) {
    logPool = new Pool({
      host: env.pg.host,
      port: env.pg.port,
      user: env.pg.user,
      password: env.pg.password,
      database: env.pg.database,
      max: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
    logPool.on("error", () => {
      // An idle connection dropped: the pool replaces it. Never crash for logging.
    });
  }
  return logPool;
}
let pendingWrites = 0;
let skippedWrites = 0;

let logger: Log = {
  info: (o, m) => console.log(m, JSON.stringify(o)),
  warn: (o, m) => console.warn(m, JSON.stringify(o)),
};
let tableMissingSince: number | null = null;
let retentionTimer: NodeJS.Timeout | null = null;

export function vodafoneEventLogEnabled(): boolean {
  return !/^(0|false|off|no)$/i.test(String(process.env.VODAFONE_EVENT_LOG ?? "true").trim());
}

/** Use the app's logger and start the retention cleanup. Safe to call more than once. */
export function initVodafoneEventLog(log: Log): void {
  logger = log;
  if (retentionTimer || !vodafoneEventLogEnabled()) return;
  const days = Number(process.env.VODAFONE_EVENT_LOG_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS);
  if (!(days > 0)) return;
  const purge = () => {
    if (tableMissingSince) return;
    getLogPool()
      .query(`DELETE FROM vodafone_event_log WHERE created_at < now() - ($1::int * interval '1 day')`, [Math.floor(days)])
      .catch(() => {
        // Missing table or DB hiccup: the next run tries again.
      });
  };
  setTimeout(purge, 60_000).unref?.();
  retentionTimer = setInterval(purge, 3_600_000);
  retentionTimer.unref?.();
}

/** Replaces the values of password / token / authorization keys, at any depth. */
export function redactVodafonePayload(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => redactVodafonePayload(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) && v != null && v !== "" ? "[redacted]" : redactVodafonePayload(v, depth + 1);
  }
  return out;
}

/** A JSON string becomes its parsed value; anything else is kept as text. */
export function parseVodafoneBody(text: string | null | undefined): unknown {
  if (text == null || text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function capped(payload: unknown, max: number): unknown {
  const json = JSON.stringify(payload ?? null);
  if (json.length <= max) return payload ?? null;
  return { truncated: true, originalChars: json.length, head: json.slice(0, max) };
}

/** Logs one event (app log now, database in the background). Never throws. */
export function logVodafoneEvent(e: VodafoneEvent): void {
  if (!vodafoneEventLogEnabled()) return;
  try {
    const payload = redactVodafonePayload(e.payload ?? null);
    logger.info(
      {
        source: e.source,
        event: e.event,
        customerId: e.customerId ?? null,
        streamId: e.streamId ?? null,
        callId: e.callId ?? null,
        remoteIp: e.remoteIp ?? null,
        httpStatus: e.httpStatus ?? null,
        durationMs: e.durationMs ?? null,
        payload: capped(payload, MAX_LOG_PAYLOAD_CHARS),
      },
      "vodafone-event"
    );

    if (tableMissingSince && Date.now() - tableMissingSince < MISSING_TABLE_RETRY_MS) return;
    if (pendingWrites >= MAX_PENDING_WRITES) {
      // Database slow or down: skip the row rather than queue without limit.
      if (skippedWrites++ % 100 === 0) {
        logger.warn({ skippedWrites }, "vodafone-event-log: database writes backed up, skipping rows (app log still written)");
      }
      return;
    }
    const customerId = e.customerId && UUID_RE.test(e.customerId) ? e.customerId : null;
    pendingWrites += 1;
    getLogPool()
      .query(
        `INSERT INTO vodafone_event_log
           (customer_id, source, event, stream_id, call_id, remote_ip, http_status, duration_ms, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          customerId,
          e.source,
          e.event,
          e.streamId || null,
          e.callId || null,
          e.remoteIp || null,
          e.httpStatus ?? null,
          e.durationMs != null ? Math.round(e.durationMs) : null,
          JSON.stringify(capped(payload, MAX_DB_PAYLOAD_CHARS)),
        ]
      )
      .then(() => {
        tableMissingSince = null;
      })
      .catch((err: { code?: string }) => {
        if (err?.code === "42P01") {
          if (!tableMissingSince) {
            logger.warn({}, "vodafone-event-log: table vodafone_event_log missing (run migration 029); app log only");
          }
          tableMissingSince = Date.now();
          return;
        }
        logger.warn({ err, event: e.event }, "vodafone-event-log: could not write the event (call unaffected)");
      })
      .finally(() => {
        pendingWrites -= 1;
      });
  } catch {
    // Logging must never affect a call or a request.
  }
}

/**
 * fetch() to a VI API, logging the reply (or the failure). Returns the
 * response status and body text; the caller decides what is an error.
 */
export async function fetchFromVodafone(
  source: "obd_api" | "report_api",
  url: string,
  init: RequestInit,
  customerId: string | null
): Promise<{ status: number; ok: boolean; text: string }> {
  const started = Date.now();
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  const request = { method: init.method ?? "GET", path, body: typeof init.body === "string" ? parseVodafoneBody(init.body) : null };
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, init);
    text = await response.text();
  } catch (err) {
    logVodafoneEvent({
      source,
      event: "api_error",
      customerId,
      durationMs: Date.now() - started,
      payload: { request, error: err instanceof Error ? err.message : String(err) },
    });
    throw err;
  }
  logVodafoneEvent({
    source,
    event: "api_response",
    customerId,
    httpStatus: response.status,
    durationMs: Date.now() - started,
    payload: { request, response: parseVodafoneBody(text) },
  });
  return { status: response.status, ok: response.ok, text };
}
