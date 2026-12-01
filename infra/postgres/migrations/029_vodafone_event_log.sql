-- ============================================================
-- Migration 029 — Vodafone (VI) event log
-- Run via apps/api/scripts/run-sql-file.ts.
--
-- One row per thing VI sends us, written by services/vodafone-event-log.ts:
--   source 'ws'          the voicebot WebSocket (/telephony/vodafone/voicebot/:id)
--     ws_connect          VI opened the stream (ip, user agent, url)
--     ws_message          every non-audio message, as received (connected,
--                         start, stop, dtmf, mark, anything unknown)
--     ws_error            socket error
--     ws_close            stream closed: code, reason, duration, message and
--                         audio-frame counts (audio frames are counted, not stored)
--   source 'obd_api'     VI OBD Campaign API reply (cts.myvi.in obdcampaignapi)
--   source 'report_api'  VI Pull Report API reply (cts.myvi.in pullcalldetails)
--     api_response        HTTP reply: status, duration, body
--     api_error           no reply (network error, timeout)
--
-- Passwords and tokens are redacted before writing. Rows older than
-- VODAFONE_EVENT_LOG_RETENTION_DAYS (default 30) are deleted by the engine.
--
-- Additive only: a new table, no foreign keys (a stream can name a customer
-- id that does not exist, and that is exactly what we want to see).
-- ============================================================

CREATE TABLE IF NOT EXISTS vodafone_event_log (
  id           BIGSERIAL PRIMARY KEY,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  customer_id  UUID,
  source       TEXT NOT NULL,
  event        TEXT NOT NULL,
  stream_id    TEXT,
  call_id      TEXT,
  remote_ip    TEXT,
  http_status  INTEGER,
  duration_ms  INTEGER,
  payload      JSONB
);

CREATE INDEX IF NOT EXISTS vodafone_event_log_created_idx
  ON vodafone_event_log (created_at DESC);
CREATE INDEX IF NOT EXISTS vodafone_event_log_customer_created_idx
  ON vodafone_event_log (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS vodafone_event_log_stream_idx
  ON vodafone_event_log (stream_id) WHERE stream_id IS NOT NULL;
