// ============================================================
// Vodafone (VI) Voicebot WebSocket route — first real, connectable
// implementation of the Vodafone side of Feature 5.
//
// Deliberately accepts duplication with exotel-voicebot.ts's turn-processing
// logic rather than waiting for the full core-pipeline extraction (see
// docs/VOICE_PLATFORM_ARCHITECTURE_REVIEW_AND_ROADMAP_2026-09-07.md §8.5.2
// "route + wiring now" decision, 2026-09-10). Reuses what's already shared
// (runAskPipeline, runSimulatorStt, VoicebotSession/createSession).
// It does NOT replicate Exotel's dual-leg/campaign/language-switch/barge-in
// machinery. See the "Known limitations" note at the bottom of this file.
//
// Low-latency streaming turn (2026-09-10): when the tenant's
// customer_settings.rag_streaming_enabled is TRUE (this column already
// exists and already defaults to TRUE - see migration 011), each utterance
// is answered via runAskPipeline's onLlmTextDelta hook instead of waiting
// for the full answer: LLM tokens are cut into speakable sentences
// (services/voice-reply-stream.ts) and each sentence is synthesized and
// sent to VI as soon as it's ready, so the caller hears the first sentence
// long before the full answer has finished generating. This mirrors the
// pattern already proven in exotel-voicebot.ts's createStreamingVoiceTts,
// including its same accepted tradeoff: the audio already spoken is the
// RAW streamed answer, not the post-processed/swapped one (e.g. an
// out-of-scope or not-found substitution), since that swap can only be
// decided once the full answer is known - chat history still logs the
// correct, swapped text via runAskPipeline's own saveMessage calls. Setting
// rag_streaming_enabled to FALSE for a tenant reverts that tenant to the
// original batch turn loop immediately, no deploy required - this is the
// intended real-time kill switch.
//
// Inbound-only: VodafoneAdapter.triggerOutboundCall/parseStatusCallback are
// still stubs (VI's outbound REST API / auth mechanism are undocumented —
// roadmap §8.5.1 open items 3/4), so this route only ever RECEIVES a
// WebSocket connection from VI; it never initiates one.
// ============================================================

import { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { env } from "../config/env";
import { pool } from "../config/db";
import { encrypt } from "../services/crypto";
import { getTelephonySettings, getDecryptedCredentials } from "../services/telephony-settings";
import { getActiveDniList } from "../services/vodafone-obd";
import { resolveDefaultAgentForNumber } from "../services/company-phone-numbers";
import { getCustomerSettings, isCallingEnabled, type CustomerSettings } from "../services/customer-settings";
import { recordCallingEvent } from "../services/calling-switch";
import { runAskPipeline } from "./ask";
import { runSimulatorStt } from "./voice-simulator";
import { createRagTrace } from "../services/rag-trace";
import { synthesizeSpeechToPcm8k, type VodafoneTtsConfig } from "../services/vodafone-tts";
import { parseCartesiaGenerationConfig } from "../services/cartesia";
import { sanitizeElevenLabsVoiceSettingsFromJson } from "../services/voice-persona";
import { pcmDurationMs } from "../services/pcm-audio";
import { VodafoneAdapter } from "../services/vodafone-adapter";
import {
  getOrCreateCartesiaTtsSession,
  type CartesiaTtsSession,
} from "../services/cartesia-tts-ws";
import { SentenceStreamBuffer, looksLikeRawRagMarker } from "../services/voice-reply-stream";
import { fillPlaceholders } from "../services/lead-variables";
import { VOICE_SPOKEN_REPLY_STYLE_RULE, RAG_MULTILINGUAL_GRAMMAR_RULE } from "../services/rag-prompt-utils";
import {
  normalizeBcp47Tag,
  normalizeAllowedLangList,
  clampLanguageToAllowed,
  languagesLooselyEqual,
  isLanguageInAllowedList,
  decideLanguageSwitchAction,
  isLanguageNeutralUtterance,
  languageSwitchOptionsPrompt,
  parseLanguageChoice,
  persistSessionActiveLanguage,
  languageSwitchAcknowledgement,
  languageSwitchDeclineAcknowledgement,
  languageSwitchGiveUpAcknowledgement,
  detectExplicitLanguageSwitchRequest,
  stripLanguageSwitchPhrase,
  LANGUAGE_DISPLAY_NAME,
} from "../services/voice-language-infer";
import type { CallEvent, OutboundFrame } from "../types/telephony-provider";
import { startVodafoneCallLog, endVodafoneCallLog, noteVodafoneCallLanguage } from "../services/vodafone-call-log";
import { initVodafoneEventLog, logVodafoneEvent, parseVodafoneBody } from "../services/vodafone-event-log";
import { loadCallToolset, type CaptureLine } from "../services/crm-tools/toolset";
import { checkCampaignOpening, isFinalGoodbye } from "../services/campaign-script";
import {
  createSession,
  removeSession,
  nextMarkName,
  type VoicebotSession,
} from "../services/voicebot-session";

const VAD_ENERGY_THRESHOLD = 200;
/**
 * Default silence gap (ms) treated as "caller has finished speaking". Was
 * hardcoded at 800ms, which analysis of a real call recording (2026-09-16,
 * streamId TN_29924018_12_2763408) showed was too short: 8 of 17 turns in
 * that call had the bot's reply audio starting while the caller was still
 * audibly speaking (2.5-5.8s of continued caller speech energy after the
 * bot's first sentence began), consistent with natural mid-sentence pauses
 * exceeding 800ms and being misread as "done talking". Raised to match
 * exotel-voicebot.ts's already-proven VAD_SILENCE_TIMEOUT_MS default (1500ms)
 * - notably, customer_settings.vad_silence_timeout_ms for this very customer
 * was already set to 1500 in the database; this bot just wasn't reading it.
 *
 * 2026-11-05: back to 800ms by product decision (response speed: 1500ms of the
 * caller's wait was this timer alone). The cut-off risk above still applies;
 * raise customer_settings.vad_silence_timeout_ms per tenant if callers get
 * interrupted mid-sentence.
 */
const DEFAULT_VAD_SILENCE_MS = 800;
const MIN_UTTERANCE_BYTES = 1600; // ~100ms @ 8kHz 16-bit mono
const MAX_UTTERANCE_BYTES = 5 * 1024 * 1024;
/** Grace period added on top of estimated playback duration before we give up
 *  waiting for VI's mark ack and force caller audio to resume (see
 *  schedulePlaybackMarkFallback) — mirrors exotel-voicebot.ts's constant. */
const PLAYBACK_MARK_FALLBACK_SLACK_MS = 2500;

function pcmRmsEnergy(buf: Buffer): number {
  if (buf.length < 2) return 0;
  let sum = 0;
  const samples = buf.length / 2;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const s = buf.readInt16LE(i);
    sum += s * s;
  }
  return Math.sqrt(sum / samples);
}

/** Wraps raw 16-bit LE mono PCM in a minimal WAV header — STT providers expect a real audio container. */
function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

interface VodafoneCallState {
  session: VoicebotSession;
  adapter: VodafoneAdapter;
  ws: WebSocket;
  silenceTimer: ReturnType<typeof setTimeout> | null;
  customerSettings: CustomerSettings | null;
  /**
   * Voice for the whole call: resolved once at start from the first agent and
   * never re-resolved, even if multi-agent routing hands later turns to a
   * different agent. Only `.language` changes, on a confirmed language switch.
   */
  ttsConfig: VodafoneTtsConfig & { voiceGender: "male" | "female" | null };
  /**
   * Agent fixed by campaign / Streaming Object agentId / number default. When
   * false and the tenant has several agents, the first question is routed to
   * the best agent (multi-agent), which then sticks for the call.
   */
  agentPinned: boolean;
  /**
   * The customer on the line (inbound: VI `cli`; outbound campaign: the lead),
   * used by mid-call CRM tools to look the caller up.
   */
  customerPhone: string | null;
  processing: boolean;
  mediaFrameCount: number;
  /** What was said on the call (bot + customer), for CRM live capture. */
  conversation: CaptureLine[];
  /** The bot's last reply was a final goodbye: end the call once it has played. */
  hangupAfterPlayback: boolean;
  hangupTimer: ReturnType<typeof setTimeout> | null;
  log: FastifyInstance["log"];
}

/**
 * Auto hang-up (2026-11-28): the bot could not end a call, so after its
 * goodbye the line stayed open, the caller said "Hello" and the bot started
 * its introduction again. Now, once a final goodbye (services/campaign-script
 * isFinalGoodbye) has finished playing and the caller stays quiet for
 * HANGUP_GRACE_MS, VI's documented `exit` is sent, and the socket is closed
 * if VI has not ended the call by then. The caller speaking cancels it.
 * Off with VODAFONE_AUTO_HANGUP=false.
 */
const AUTO_HANGUP_ENABLED = String(process.env.VODAFONE_AUTO_HANGUP ?? "true").toLowerCase() !== "false";
const HANGUP_GRACE_MS = 1500;
const HANGUP_CLOSE_AFTER_EXIT_MS = 3000;

function cancelHangup(state: VodafoneCallState): void {
  state.hangupAfterPlayback = false;
  if (state.hangupTimer) {
    clearTimeout(state.hangupTimer);
    state.hangupTimer = null;
  }
}

function scheduleHangup(streamId: string, state: VodafoneCallState): void {
  if (state.hangupTimer) return;
  state.hangupTimer = setTimeout(() => {
    state.hangupTimer = null;
    const { session, ws, adapter } = state;
    if (!state.hangupAfterPlayback || session.isClosing || state.processing || session.inboundBytes > 0) return;
    state.log.info({ streamId }, "vodafone-voicebot: goodbye played, ending the call (VI exit)");
    if (adapter.buildExitFrame) sendFrames(ws, adapter.buildExitFrame(streamId));
    setTimeout(() => {
      if (ws.readyState === ws.OPEN) {
        state.log.info({ streamId }, "vodafone-voicebot: VI did not end the call after exit, closing the stream");
        ws.close(1000, "call completed");
      }
    }, HANGUP_CLOSE_AFTER_EXIT_MS);
  }, HANGUP_GRACE_MS);
}

/**
 * CRM live capture: after each caller line, the tenant's SAVE tools are filled
 * from the conversation in the background (services/crm-tools). Never awaited,
 * never throws: the turn goes on exactly as without it.
 */
function triggerLiveCapture(app: FastifyInstance, streamId: string, state: VodafoneCallState): void {
  const { session } = state;
  void loadCallToolset(session.customerId)
    .then((toolset) => {
      if (!toolset?.hasLiveCapture) return;
      toolset.captureFromConversation(() => state.conversation, {
        customerId: session.customerId,
        customerPhone: state.customerPhone,
        callId: session.callSid || streamId,
        log: app.log,
      });
    })
    .catch((err) => app.log.warn({ err, streamId }, "vodafone-voicebot: live capture could not start"));
}

const calls = new Map<string, VodafoneCallState>();

function sendFrames(ws: WebSocket, frames: OutboundFrame | OutboundFrame[]): void {
  const list = Array.isArray(frames) ? frames : [frames];
  for (const f of list) {
    if (ws.readyState === ws.OPEN) ws.send(f.raw);
  }
}

/**
 * Resolves the actual voice to speak with: agent-level avatar first
 * (cartesia_avatars/elevenlabs_avatars/avatars via the agent's *_avatar_id),
 * falling back to customer_settings.tts_default_speaker/tts_model. Mirrors
 * (a simplified version of) voice-persona.ts's resolution order.
 */
function extractVoiceGender(generationConfig: unknown): "male" | "female" | null {
  const g = (generationConfig as Record<string, unknown> | null | undefined)?.voice_gender;
  return g === "male" || g === "female" ? g : null;
}

async function resolveTtsConfig(
  provider: "sarvam" | "elevenlabs" | "cartesia",
  agentId: string | null,
  cust: CustomerSettings | null,
  language: string
): Promise<VodafoneTtsConfig & { voiceGender: "male" | "female" | null }> {
  // Cartesia-only, customer-level (mirrors cartesia_max_buffer_delay_ms/cartesia_emotion_mode -
  // not per-avatar today). No-op for sarvam/elevenlabs providers.
  const normalization = cust?.cartesia_normalization ?? null;
  if (agentId) {
    if (provider === "cartesia") {
      const row = await pool.query(
        `SELECT ca.voice_id, ca.model_id, ca.generation_config FROM agents a JOIN cartesia_avatars ca ON ca.id = a.cartesia_avatar_id WHERE a.id = $1`,
        [agentId]
      );
      if (row.rows.length > 0) {
        return {
          provider,
          model: row.rows[0].model_id,
          speaker: row.rows[0].voice_id,
          language,
          normalization,
          generationConfig: parseCartesiaGenerationConfig(row.rows[0].generation_config),
          voiceGender: extractVoiceGender(row.rows[0].generation_config),
        };
      }
    } else if (provider === "elevenlabs") {
      const row = await pool.query(
        `SELECT ea.voice_id, ea.model_id, ea.voice_settings FROM agents a JOIN elevenlabs_avatars ea ON ea.id = a.elevenlabs_avatar_id WHERE a.id = $1`,
        [agentId]
      );
      if (row.rows.length > 0) {
        return {
          provider,
          model: row.rows[0].model_id,
          speaker: row.rows[0].voice_id,
          language,
          normalization,
          voiceSettings: sanitizeElevenLabsVoiceSettingsFromJson(row.rows[0].voice_settings),
          voiceGender: null,
        };
      }
    } else {
      const row = await pool.query(
        `SELECT av.tts_speaker, av.tts_model, av.tts_pace, av.tts_pitch, av.tts_loudness FROM avatars av JOIN agents a ON a.avatar_id = av.id WHERE a.id = $1 AND av.tts_provider = 'sarvam'`,
        [agentId]
      );
      if (row.rows.length > 0) {
        return {
          provider,
          model: row.rows[0].tts_model,
          speaker: row.rows[0].tts_speaker,
          language,
          normalization,
          pace: row.rows[0].tts_pace != null ? Number(row.rows[0].tts_pace) : null,
          pitch: row.rows[0].tts_pitch != null ? Number(row.rows[0].tts_pitch) : null,
          loudness: row.rows[0].tts_loudness != null ? Number(row.rows[0].tts_loudness) : null,
          voiceGender: null,
        };
      }
    }

    // No avatar linked for this provider: fall back to the agent's own raw
    // tts_speaker/tts_model/tts_pace/tts_pitch/tts_loudness/tts_voice_settings
    // (set directly via the GET /voices catalog + agents.tts_provider — see
    // routes/agents.ts and routes/voice-catalog.ts) before falling all the
    // way to the tenant's customer_settings default. tts_model is a
    // free-text column shared across providers, so only trust it when it
    // looks like it belongs to `provider` (same guard as
    // exotel-voicebot.ts's ttsModelMatchesProvider).
    const agentRow = await pool.query(
      `SELECT tts_speaker, tts_model, tts_pace, tts_pitch, tts_loudness, tts_voice_settings FROM agents WHERE id = $1`,
      [agentId]
    );
    const a = agentRow.rows[0];
    const agentSpeaker = a?.tts_speaker as string | null | undefined;
    const agentModel = a?.tts_model as string | null | undefined;
    if (agentSpeaker?.trim()) {
      return {
        provider,
        model: ttsModelLooksLikeProvider(agentModel, provider) ? agentModel ?? null : cust?.tts_model ?? null,
        speaker: agentSpeaker,
        language,
        normalization,
        pace: a?.tts_pace != null ? Number(a.tts_pace) : null,
        pitch: a?.tts_pitch != null ? Number(a.tts_pitch) : null,
        loudness: a?.tts_loudness != null ? Number(a.tts_loudness) : null,
        voiceSettings:
          provider === "elevenlabs" ? sanitizeElevenLabsVoiceSettingsFromJson(a?.tts_voice_settings) : null,
        generationConfig:
          provider === "cartesia" && a?.tts_voice_settings && Object.keys(a.tts_voice_settings).length
            ? parseCartesiaGenerationConfig(a.tts_voice_settings)
            : null,
        voiceGender: null,
      };
    }
  }
  return {
    provider,
    model: cust?.tts_model ?? null,
    speaker: cust?.tts_default_speaker ?? null,
    language,
    normalization,
    pace: cust?.tts_default_pace != null ? Number(cust.tts_default_pace) : null,
    pitch: cust?.tts_default_pitch != null ? Number(cust.tts_default_pitch) : null,
    loudness: cust?.tts_default_loudness != null ? Number(cust.tts_default_loudness) : null,
    voiceGender: null,
  };
}

function ttsModelLooksLikeProvider(
  model: string | null | undefined,
  provider: "sarvam" | "elevenlabs" | "cartesia"
): boolean {
  const m = (model ?? "").trim();
  if (!m) return false;
  switch (provider) {
    case "sarvam":
      return /^bulbul:/i.test(m);
    case "elevenlabs":
      return /^eleven_/i.test(m);
    case "cartesia":
      return /^sonic/i.test(m);
    default:
      return true;
  }
}

async function resolveInitialAgentAndChatSession(
  customerId: string,
  dialedNumber: string | null | undefined,
  preferredAgentId?: string | null,
  extraNumbers: Array<string | null | undefined> = []
): Promise<{
  chatSessionId: string;
  agentId: string | null;
  systemPrompt: string;
  greetingText: string | null;
  errorText: string | null;
  ttsProvider: string | null;
  /** True when the agent was chosen explicitly (campaign, Streaming Object agentId, or the number's default agent). */
  pinned: boolean;
}> {
  // Independent of agent resolution: run in parallel to shave call-setup time.
  const chatP = pool.query(`INSERT INTO chat_sessions (customer_id) VALUES ($1) RETURNING id`, [customerId]);
  const customerP = pool.query(`SELECT system_prompt FROM customers WHERE id = $1`, [customerId]);

  const agentSelectColumns = `id, system_prompt, greeting_text, error_text, tts_provider`;
  const oldestActiveAgentQuery = `SELECT ${agentSelectColumns}
     FROM agents WHERE customer_id = $1 AND is_active = TRUE ORDER BY created_at ASC LIMIT 1`;

  // Feature 3 (one company, many numbers): prefer the dialed number's
  // configured default agent, same as exotel-voicebot.ts's resolution order.
  // Outbound campaign calls pass the campaign's own agent first, then the
  // campaign's caller number(s) as extra lookups (on an OBD call VI's `dni`
  // may be the lead, not our number).
  let numberDefaultAgentId: string | null = preferredAgentId ?? null;
  for (const n of [dialedNumber, ...extraNumbers]) {
    if (numberDefaultAgentId) break;
    numberDefaultAgentId = await resolveDefaultAgentForNumber(customerId, n ?? "");
  }
  let agentRes = numberDefaultAgentId
    ? await pool.query(
        `SELECT ${agentSelectColumns} FROM agents WHERE id = $1 AND customer_id = $2 AND is_active = TRUE LIMIT 1`,
        [numberDefaultAgentId, customerId]
      )
    : await pool.query(oldestActiveAgentQuery, [customerId]);

  let pinned = numberDefaultAgentId != null && agentRes.rows.length > 0;
  if (agentRes.rows.length === 0 && numberDefaultAgentId) {
    agentRes = await pool.query(oldestActiveAgentQuery, [customerId]);
  }

  const [chatRes, customerRes] = await Promise.all([chatP, customerP]);
  const chatSessionId = chatRes.rows[0].id as string;
  const fallbackPrompt = customerRes.rows[0]?.system_prompt ?? "You are a helpful assistant.";

  if (agentRes.rows.length === 0) {
    return { chatSessionId, agentId: null, systemPrompt: fallbackPrompt, greetingText: null, errorText: null, ttsProvider: null, pinned: false };
  }
  if (pinned) {
    // Pinned agent owns the whole conversation (ask pipeline reads chat_sessions.agent_id).
    await pool
      .query(`UPDATE chat_sessions SET agent_id = $1 WHERE id = $2`, [agentRes.rows[0].id, chatSessionId])
      .catch(() => {});
  }
  return {
    pinned,
    chatSessionId,
    agentId: agentRes.rows[0].id as string,
    systemPrompt: agentRes.rows[0].system_prompt || fallbackPrompt,
    greetingText: agentRes.rows[0].greeting_text || null,
    errorText: agentRes.rows[0].error_text || null,
    ttsProvider: agentRes.rows[0].tts_provider || null,
  };
}

/**
 * Fallback greeting used when the agent has no greeting_text configured.
 * Keyed by the tenant's default_language_code so a Marathi-default tenant
 * doesn't hear an English "Hello" before any agent-specific text exists.
 * Hindi/Marathi versions are gender-paired (see buildVoiceGenderRule's doc
 * comment) since this text is spoken verbatim, bypassing the LLM's own
 * gender-agreement instruction entirely.
 */
const DEFAULT_GREETING_BY_LANG: Record<string, { male: string; female: string }> = {
  "en-IN": {
    male: "Hello, how can I help you today?",
    female: "Hello, how can I help you today?",
  },
  "hi-IN": {
    male: "नमस्ते, मैं आपकी कैसे मदद कर सकता हूँ?",
    female: "नमस्ते, मैं आपकी कैसे मदद कर सकती हूँ?",
  },
  "mr-IN": {
    male: "नमस्कार, मी आपली कशी मदत करू शकतो?",
    female: "नमस्कार, मी आपली कशी मदत करू शकते?",
  },
};

function resolveDefaultGreeting(defaultLanguageCode: string, voiceGender: "male" | "female" | null): string {
  const pair = DEFAULT_GREETING_BY_LANG[defaultLanguageCode] ?? DEFAULT_GREETING_BY_LANG["en-IN"];
  return pair[voiceGender === "female" ? "female" : "male"];
}

/** Same gender-pairing approach as DEFAULT_GREETING_BY_LANG, for the pipeline-failure fallback line. */
const DEFAULT_ERROR_TEXT_BY_LANG: Record<string, { male: string; female: string }> = {
  "en-IN": {
    male: "Sorry, I was unable to process that. Please try again.",
    female: "Sorry, I was unable to process that. Please try again.",
  },
  "hi-IN": {
    male: "माफ़ कीजिए, मैं समझ नहीं पाया। कृपया दोबारा बताएं।",
    female: "माफ़ कीजिए, मैं समझ नहीं पाई। कृपया दोबारा बताएं।",
  },
  "mr-IN": {
    male: "माफ करा, मला ते समजलं नाही. मी पुन्हा विचारतो, कृपया सांगा.",
    female: "माफ करा, मला ते समजलं नाही. मी पुन्हा विचारते, कृपया सांगा.",
  },
};

function resolveDefaultErrorText(defaultLanguageCode: string, voiceGender: "male" | "female" | null): string {
  const pair = DEFAULT_ERROR_TEXT_BY_LANG[defaultLanguageCode] ?? DEFAULT_ERROR_TEXT_BY_LANG["en-IN"];
  return pair[voiceGender === "female" ? "female" : "male"];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CampaignCallInfo {
  id: string;
  scriptText: string | null;
  languageCode: string | null;
  agentId: string | null;
  /** The campaign's caller number (company_phone_numbers via phone_number_id), if set. */
  callerNumber: string | null;
}

/** streamId -> campaign lead being called, so stop/close can mark it completed. */
const campaignCalls = new Map<string, { campaignId: string; leadDigits: string }>();

function last10(phone: string | null | undefined): string {
  return String(phone ?? "").replace(/\D/g, "").slice(-10);
}

/**
 * Custom parameter names a VI Streaming node may use to pass the lead's number.
 * `cli`/`dni` included: on 2026-11-28 an OBD call's start event carried our own
 * DNI as both cli and dni, so the Flow was given cli/dni custom parameters.
 * Whichever of them is the tenant's own number is dropped by the caller.
 */
const NUMBER_PARAM_RE =
  /^(msisdn|mobile|mobile_?no|phone|phone_?number|customer_?(number|phone|mobile)|lead_?(number|phone)|called_?number|calling_?number|caller_?(number|id)?|b_?party|a_?party|cli|dni|ani)$/i;

/** A value that is a phone number as a whole (not a UUID or id that happens to hold 10 digits). */
const PHONE_VALUE_RE = /^\+?\d{10,13}$/;

/**
 * 10-digit numbers found in the start event's custom parameters: named number
 * parameters first, then any other parameter whose whole value is a phone number.
 */
function numbersFromCustomParams(params: Record<string, unknown> | undefined): string[] {
  const named: string[] = [];
  const other: string[] = [];
  for (const [k, v] of Object.entries(params ?? {})) {
    const raw = String(v ?? "").replace(/[\s-]/g, "");
    const d = last10(raw);
    if (d.length !== 10) continue;
    if (NUMBER_PARAM_RE.test(k)) named.push(d);
    else if (PHONE_VALUE_RE.test(raw)) other.push(d);
  }
  return [...new Set([...named, ...other])];
}

/** Every number that belongs to the tenant: its phone numbers, its VI dni, its Flow's active DNIs. */
async function tenantOwnNumbers(customerId: string, flowId: string | null, extra: (string | null | undefined)[]): Promise<Set<string>> {
  const own = new Set<string>();
  for (const x of extra) if (last10(x).length === 10) own.add(last10(x));
  try {
    const r = await pool.query(`SELECT phone_number FROM company_phone_numbers WHERE customer_id = $1`, [customerId]);
    for (const row of r.rows) if (last10(row.phone_number).length === 10) own.add(last10(row.phone_number));
  } catch {
    /* best effort */
  }
  try {
    const t = await getTelephonySettings(customerId);
    if (t?.credentials_enc) {
      const creds = getDecryptedCredentials<{ dni?: string }>(t);
      if (last10(creds?.dni).length === 10) own.add(last10(creds.dni));
    }
  } catch {
    /* best effort */
  }
  if (flowId) {
    try {
      for (const d of await getActiveDniList(customerId, flowId)) own.add(last10(d));
    } catch {
      /* VI unavailable: the numbers above still apply */
    }
  }
  return own;
}

/**
 * The customer on a Vodafone call (inbound: the caller; campaign: the lead),
 * as 10 digits, or null when it cannot be told. Never one of the tenant's own
 * numbers: on 2026-11-07 a campaign call stored our DNI 9112002517 as the
 * customer in the CRM because the lead was taken blindly from `cli`/`dni`.
 * Order: lead-number custom parameters (msisdn...), then cli, then dni.
 */
function pickCustomerNumber(event: Extract<CallEvent, { type: "start" }>, own: Set<string>): string | null {
  const candidates = [...numbersFromCustomParams(event.customParameters), last10(event.fromNumber), last10(event.toNumber)];
  return candidates.find((d) => d.length === 10 && !own.has(d)) ?? null;
}

async function markCampaignLead(
  app: FastifyInstance,
  campaignId: string,
  leadDigits: string,
  status: "calling" | "completed",
  viCallId?: string
): Promise<void> {
  if (leadDigits.length < 10) return;
  try {
    const res = await pool.query(
      `UPDATE outbound_campaign_leads
          SET status = $3,
              vi_call_id = COALESCE($4, vi_call_id),
              attempts = attempts + CASE WHEN $3 = 'calling' THEN 1 ELSE 0 END,
              last_attempt_at = NOW()
        WHERE id = (
          SELECT id FROM outbound_campaign_leads
           WHERE campaign_id = $1
             AND RIGHT(regexp_replace(phone_number, '\\D', '', 'g'), 10) = $2
           ORDER BY (status = 'calling') DESC, (status = 'pending') DESC, created_at DESC
           LIMIT 1
        )`,
      [campaignId, leadDigits, status, viCallId ?? null]
    );
    if (res.rowCount === 0) {
      app.log.warn({ campaignId, leadLast10: leadDigits }, "vodafone-voicebot: no campaign lead matched this call");
    }
  } catch (err) {
    app.log.warn({ err, campaignId }, "vodafone-voicebot: failed to update campaign lead status");
  }
}

function finishCampaignCall(app: FastifyInstance, streamId: string): void {
  const info = campaignCalls.get(streamId);
  if (!info) return;
  campaignCalls.delete(streamId);
  void markCampaignLead(app, info.campaignId, info.leadDigits, "completed");
}

interface VodafoneCallRoute {
  /** Tenant that handles the call (may differ from the URL's tenant). */
  customerId: string;
  campaignId: string | null;
  leadDigits: string | null;
  how: "url" | "campaign_id" | "lead_match" | "lead_match_shared_flow";
}

/**
 * Which tenant a Vodafone call belongs to. VI picks the WS URL from the
 * Flow's Streaming node, and one Flow (one DNI) can be shared by several
 * tenants: a campaign of tenant B dialed through a Flow whose Streaming node
 * points at tenant A's URL arrives on A's URL (seen 2026-11-06: a UCB
 * campaign call arrived on the Ganesh Project URL and got Ganesh's greeting).
 * VI's start event looks the same for inbound and campaign calls (cli =
 * customer, dni = our DNI), so the campaign is found from our own data:
 *   1. an explicit campaign_id custom parameter -> that campaign's tenant;
 *   2. otherwise a pending/calling number of a live Vodafone campaign whose
 *      tenant is the URL tenant, or uses the same VI Flow, or has this call's
 *      DNI among its Flow's active DNIs.
 * Anything else stays with the URL tenant (a normal inbound call).
 */
async function routeVodafoneCall(
  app: FastifyInstance,
  urlCustomerId: string,
  event: Extract<CallEvent, { type: "start" }>
): Promise<VodafoneCallRoute> {
  const byUrl: VodafoneCallRoute = { customerId: urlCustomerId, campaignId: null, leadDigits: null, how: "url" };
  const param = String(event.customParameters?.campaign_id ?? "").trim();
  // A campaign_id custom parameter can be stale: a value typed into the VI
  // Flow's Streaming node stays the same for every campaign on that Flow
  // (seen 2026-11-06: a call of "New Test (copy) 2" arrived with the id of
  // the older "New Test"). The dialed number is the stronger signal, so the
  // parameter is used only when no live campaign has this number pending.
  let byParam: VodafoneCallRoute | null = null;
  try {
    if (UUID_RE.test(param)) {
      const r = await pool.query(
        `SELECT id, customer_id FROM outbound_campaigns
          WHERE id = $1 AND telephony_provider_id = 'vodafone' AND status != 'deleted'`,
        [param]
      );
      const row = r.rows[0];
      if (row) byParam = { customerId: row.customer_id, campaignId: row.id, leadDigits: null, how: "campaign_id" };
    } else if (param) {
      // The Flow's campaign_id variable may hold VI's own campaign id (the
      // createCampaign id, e.g. "KZGiXc/1yB0SFBno9GoAtg==", or its numeric
      // ref id, e.g. 790679) instead of ours: match it against both.
      const r = await pool.query(
        `SELECT id, customer_id FROM outbound_campaigns
          WHERE telephony_provider_id = 'vodafone' AND status != 'deleted'
            AND (vi_campaign_id = $1 OR ($2::bigint IS NOT NULL AND vi_campaign_ref_id = $2::bigint))
          ORDER BY updated_at DESC LIMIT 1`,
        [param, /^\d{1,18}$/.test(param) ? param : null]
      );
      const row = r.rows[0];
      if (row) byParam = { customerId: row.customer_id, campaignId: row.id, leadDigits: null, how: "campaign_id" };
    }

    const sides = [...new Set([...numbersFromCustomParams(event.customParameters), last10(event.fromNumber), last10(event.toNumber)])].filter((x) => x.length === 10);
    if (sides.length === 0) return byParam ?? byUrl;
    const urlTelephony = await getTelephonySettings(urlCustomerId);
    const urlFlow = ((urlTelephony?.metadata as Record<string, unknown> | undefined)?.vi_flow_id as string | undefined) ?? null;

    const m = await pool.query(
      `SELECT c.id, c.customer_id, c.vi_flow_id,
              RIGHT(regexp_replace(l.phone_number, '\\D', '', 'g'), 10) AS lead_digits
         FROM outbound_campaign_leads l
         JOIN outbound_campaigns c ON c.id = l.campaign_id
         JOIN company_telephony_settings s
           ON s.customer_id = c.customer_id AND s.provider_id = 'vodafone' AND s.is_enabled = TRUE
        WHERE c.telephony_provider_id = 'vodafone'
          AND c.status IN ('running', 'ready')
          AND l.status IN ('pending', 'calling')
          AND RIGHT(regexp_replace(l.phone_number, '\\D', '', 'g'), 10) = ANY($1::text[])
        ORDER BY (c.customer_id = $2) DESC, (l.status = 'calling') DESC, c.updated_at DESC
        LIMIT 10`,
      [sides, urlCustomerId]
    );
    for (const row of m.rows) {
      if (byParam) {
        // Only the campaign_id's own tenant: the parameter still names the tenant.
        if (row.customer_id !== byParam.customerId) continue;
        return {
          customerId: row.customer_id,
          campaignId: row.id,
          leadDigits: row.lead_digits,
          how: row.id === byParam.campaignId ? "campaign_id" : "lead_match",
        };
      }
      const sameTenant = row.customer_id === urlCustomerId;
      let ok = sameTenant || (!!urlFlow && row.vi_flow_id === urlFlow);
      const ourSide = sides.find((x) => x !== row.lead_digits) ?? null;
      if (!ok && ourSide && row.vi_flow_id) {
        try {
          ok = (await getActiveDniList(row.customer_id, row.vi_flow_id)).includes(ourSide);
        } catch {
          ok = false;
        }
      }
      if (ok) {
        return {
          customerId: row.customer_id,
          campaignId: row.id,
          leadDigits: row.lead_digits,
          how: sameTenant ? "lead_match" : "lead_match_shared_flow",
        };
      }
    }
  } catch (err) {
    app.log.warn({ err, urlCustomerId }, "vodafone-voicebot: call routing lookup failed, using the URL tenant");
  }
  return byParam ?? byUrl;
}

async function handleStart(app: FastifyInstance, ws: WebSocket, urlCustomerId: string, event: Extract<CallEvent, { type: "start" }>): Promise<void> {
  const route = await routeVodafoneCall(app, urlCustomerId, event);
  const customerId = route.customerId;
  app.log.info(
    {
      urlCustomerId,
      customerId,
      how: route.how,
      campaignId: route.campaignId,
      paramCampaignId: event.customParameters?.campaign_id ?? null,
      streamId: event.streamId,
      callId: event.callId,
    },
    "vodafone-voicebot: call routed"
  );
  const telephony = await getTelephonySettings(customerId);
  if (!telephony || telephony.provider_id !== "vodafone" || !telephony.is_enabled) {
    app.log.warn({ customerId }, "vodafone-voicebot: no enabled vodafone telephony settings for this customer");
    ws.close(4400, "vodafone not configured for this customer");
    return;
  }
  // Calling switched off (the SaaS does this at 0 call credits): end the
  // call before any session, call-log row or transcript, so it is not billed.
  if (!(await isCallingEnabled(customerId))) {
    app.log.warn({ customerId, streamId: event.streamId, callId: event.callId }, "vodafone-voicebot: call rejected, calling disabled (voicebot_enabled = false)");
    recordCallingEvent(customerId, "call_blocked", "vodafone-voicebot", {
      vi_call_id: event.callId || null,
      stream_id: event.streamId || null,
      direction: route.campaignId ? "outbound" : "inbound",
      campaign_id: route.campaignId ?? null,
    });
    ws.close(4403, "calling disabled for this customer");
    return;
  }

  const customerSettings = await getCustomerSettings(customerId);
  const session = createSession({
    streamSid: event.streamId,
    callSid: event.callId,
    customerId,
    accountSid: "",
    from: event.fromNumber,
    to: event.toNumber,
    mediaFormat: {
      encoding: event.mediaFormat.encoding,
      sample_rate: event.mediaFormat.sampleRateHz,
      bit_rate: event.mediaFormat.bitRate,
    },
    customParameters: event.customParameters,
  });
  session.defaultLanguageCode = normalizeBcp47Tag(customerSettings?.default_language_code ?? "en-IN");
  session.allowedLanguageCodes = normalizeAllowedLangList(
    customerSettings?.allowed_language_codes,
    session.defaultLanguageCode
  );
  session.currentLanguageCode = session.defaultLanguageCode;

  // Outbound OBD campaign call (routes/outbound-campaigns.ts): VI's portal
  // Flow forwards these as custom_parameters on the `start` event, per the
  // "With Flow" design in services/vodafone-obd.ts. Mirrors how
  // exotel-voicebot.ts flags session.mode = "outbound" for a campaign-linked
  // call — no dual-leg/wait-for-speech state machine. A campaign call
  // differs from an inbound one in: the first line spoken (the campaign
  // script, also seeded into chat history so the LLM knows what it asked),
  // the agent (campaign.agent_id, else the campaign number's default agent),
  // the call language (campaign.language_code), and lead status tracking.
  // The campaign (if any) was found by routeVodafoneCall: explicit
  // custom_parameters.campaign_id, or the dialed number matched to a pending
  // lead of a live campaign.
  let campaign: CampaignCallInfo | null = null;
  const matchedLeadDigits: string | null = route.leadDigits;
  if (route.campaignId) {
    session.mode = "outbound";
    try {
      // Per-lead {{placeholders}} (outbound_campaign_leads.variables): read in
      // this same query, and only when the script has a placeholder, so a
      // campaign without them costs nothing extra. to_jsonb(l) keeps this
      // working before migration 028 adds the column (variables = NULL).
      const leadCandidates = [route.leadDigits, last10(event.toNumber), last10(event.fromNumber)].filter(
        (d): d is string => !!d && d.length === 10
      );
      const campaignRes = await pool.query(
        `SELECT c.id, c.script_text, c.language_code, c.agent_id, p.phone_number AS caller_number,
                CASE WHEN position('{{' IN COALESCE(c.script_text, '')) > 0 THEN (
                  SELECT to_jsonb(l) -> 'variables' FROM outbound_campaign_leads l
                   WHERE l.campaign_id = c.id
                     AND RIGHT(regexp_replace(l.phone_number, '\\D', '', 'g'), 10) = ANY($3::text[])
                   ORDER BY (l.status = 'calling') DESC, l.last_attempt_at DESC NULLS LAST, l.created_at DESC
                   LIMIT 1
                ) END AS lead_variables
           FROM outbound_campaigns c
           LEFT JOIN company_phone_numbers p ON p.id = c.phone_number_id
          WHERE c.id = $1 AND c.customer_id = $2 AND c.status != 'deleted'`,
        [route.campaignId, customerId, leadCandidates]
      );
      const row = campaignRes.rows[0];
      if (row) {
        campaign = {
          id: row.id,
          scriptText: row.script_text ? fillPlaceholders(row.script_text, row.lead_variables) : null,
          languageCode: row.language_code ?? null,
          agentId: row.agent_id ?? null,
          callerNumber: row.caller_number ?? null,
        };
      }
    } catch (err) {
      app.log.error(
        { err, customerId, campaignId: route.campaignId },
        "vodafone-voicebot: failed to load campaign, falling back to default greeting"
      );
    }
  }

  // The campaign was scripted in one language: run the whole call in it
  // (STT hint, LLM reply language, TTS voice language).
  if (campaign?.languageCode) {
    const lang = normalizeBcp47Tag(campaign.languageCode);
    session.defaultLanguageCode = lang;
    session.currentLanguageCode = lang;
    if (!session.allowedLanguageCodes?.some((l) => languagesLooselyEqual(l, lang))) {
      session.allowedLanguageCodes = [lang, ...(session.allowedLanguageCodes ?? [])];
    }
  }

  // Streaming Object custom parameter (configured from the SaaS Telecom page,
  // e.g. {"agentId": "<uuid>"}) pins an agent for inbound calls; ignored when
  // blank or not a UUID. resolveInitialAgentAndChatSession still checks the
  // agent belongs to this customer and is active.
  const paramAgentId = String(event.customParameters?.agentId ?? event.customParameters?.agent_id ?? "").trim();
  const preferredAgentId = campaign?.agentId ?? (UUID_RE.test(paramAgentId) ? paramAgentId : null);

  const { chatSessionId, agentId, systemPrompt, greetingText, errorText, ttsProvider: agentTtsProvider, pinned: agentPinned } =
    await resolveInitialAgentAndChatSession(customerId, event.toNumber, preferredAgentId, [
      campaign?.callerNumber,
      campaign ? event.fromNumber : null,
    ]);
  session.chatSessionId = chatSessionId;
  session.agentId = agentId;
  session.errorText = errorText ?? undefined;
  session.greetingText = greetingText ?? undefined;
  session.voiceRagCustomerCache = { systemPrompt, defaultNoKb: null };
  // Only the opening of a campaign script is played (up to the first
  // question, no goodbye): a whole pasted script made leads hang up on
  // 2026-11-28 (services/campaign-script.ts). Empty: the agent's greeting.
  const openingCheck = checkCampaignOpening(campaign?.scriptText);
  const campaignGreetingText = openingCheck.opening || null;
  if (openingCheck.trimmed) {
    app.log.info(
      { streamId: event.streamId, campaignId: campaign?.id, warnings: openingCheck.warnings },
      "vodafone-voicebot: campaign script trimmed to its opening"
    );
  }

  // The customer on the line: never one of the tenant's own numbers.
  const ownNumbers = await tenantOwnNumbers(
    customerId,
    ((telephony.metadata as Record<string, unknown> | undefined)?.vi_flow_id as string | undefined) ?? null,
    [campaign?.callerNumber]
  );
  let customerNumber = matchedLeadDigits ?? pickCustomerNumber(event, ownNumbers);
  if (!customerNumber && campaign) {
    // The campaign is known (campaign_id parameter) but VI gave no lead number
    // (OBD start events can carry our DNI as both cli and dni). Use the
    // campaign's lead only when exactly one is being dialed: never guess
    // between several.
    try {
      const r = await pool.query(
        `SELECT RIGHT(regexp_replace(phone_number, '\\D', '', 'g'), 10) AS d
           FROM outbound_campaign_leads
          WHERE campaign_id = $1 AND status IN ('pending', 'calling')
          LIMIT 2`,
        [campaign.id]
      );
      const d = r.rows.length === 1 ? String(r.rows[0].d ?? "") : "";
      if (d.length === 10 && !ownNumbers.has(d)) {
        customerNumber = d;
        app.log.info({ streamId: event.streamId, campaignId: campaign.id }, "vodafone-voicebot: customer number taken from the campaign's only open lead");
      }
    } catch (err) {
      app.log.warn({ err, campaignId: campaign.id }, "vodafone-voicebot: campaign lead lookup failed");
    }
  }
  app.log.info(
    {
      streamId: event.streamId,
      callId: event.callId,
      cli: event.fromNumber,
      dni: event.toNumber,
      customParameters: event.customParameters,
      customerNumber,
      campaignId: campaign?.id ?? null,
    },
    "vodafone-voicebot: start event numbers"
  );
  if (!customerNumber) {
    app.log.warn(
      { streamId: event.streamId, cli: event.fromNumber, dni: event.toNumber },
      "vodafone-voicebot: customer number unknown (cli/dni are our own numbers); CRM tools get no phone. Add a msisdn custom parameter to the VI Streaming node."
    );
  }

  if (campaign && customerNumber) {
    campaignCalls.set(event.streamId, { campaignId: campaign.id, leadDigits: customerNumber });
    void markCampaignLead(app, campaign.id, customerNumber, "calling", event.callId);
  }

  // Feature 1 (§8.1) — agent-level TTS provider override (agents.tts_provider,
  // added by migration 011): takes precedence over the tenant's own
  // customer_settings.tts_provider when the agent sets one.
  const effectiveTtsProvider =
    (agentTtsProvider as "sarvam" | "elevenlabs" | "cartesia" | null) ??
    (customerSettings?.tts_provider as "sarvam" | "elevenlabs" | "cartesia" | undefined) ??
    "sarvam";
  const ttsConfig = await resolveTtsConfig(
    effectiveTtsProvider,
    agentId,
    customerSettings,
    session.defaultLanguageCode ?? "en-IN"
  );

  const adapter = new VodafoneAdapter();
  const state: VodafoneCallState = {
    session,
    adapter,
    ws,
    silenceTimer: null,
    customerSettings,
    ttsConfig,
    processing: false,
    mediaFrameCount: 0,
    agentPinned,
    customerPhone: customerNumber,
    conversation: [],
    hangupAfterPlayback: false,
    hangupTimer: null,
    log: app.log,
  };
  // Ignore the caller until the opening line / campaign script has finished
  // playing. Without this, a "Hello" said on picking up (while the agent and
  // the script audio were still loading, ~1-3 s) was buffered, answered right
  // after the script and confused the call (2026-11-06: replied in English).
  // Cleared by the greeting's mark ack / playback fallback (markPlaybackDone),
  // or below if the greeting can't be played.
  session.isSpeaking = true;
  calls.set(event.streamId, state);

  app.log.info(
    {
      customerId,
      streamId: event.streamId,
      callId: event.callId,
      mode: session.mode ?? "inbound",
      campaignId: campaign?.id ?? null,
      agentId,
      agentPinned,
      voice: `${ttsConfig.provider}/${ttsConfig.speaker ?? "default"}`,
      languageCode: session.defaultLanguageCode,
    },
    "vodafone-voicebot: call started"
  );

  // Call log row (exotel_call_sessions, same as Exotel calls): background
  // only, never awaited, so the greeting below is not delayed.
  startVodafoneCallLog(
    {
      streamId: event.streamId,
      callId: event.callId,
      customerId,
      direction: campaign ? "outbound" : "inbound",
      customerNumber,
      ourNumber: [last10(event.toNumber), last10(event.fromNumber)].find((d) => d.length === 10 && ownNumbers.has(d)) ?? null,
      chatSessionId,
      agentId,
      campaignId: campaign?.id ?? null,
      voicebotMultilingual: customerSettings?.voicebot_multilingual === true,
      defaultLanguageCode: session.defaultLanguageCode ?? null,
      metadata: {
        vi_call_id: event.callId,
        room_id: event.streamId,
        url_customer_id: urlCustomerId,
        route: route.how,
        cli: event.fromNumber || null,
        dni: event.toNumber || null,
      },
    },
    app.log
  );

  const greeting =
    campaignGreetingText ||
    session.greetingText ||
    resolveDefaultGreeting(session.defaultLanguageCode ?? "en-IN", ttsConfig.voiceGender);
  state.conversation.push({ role: "bot", text: greeting });
  if (session.mode === "outbound") {
    // runAskPipeline loads history from chat_messages: without this, the
    // lead's first reply ("yes, confirmed", "हा बोला") reaches the LLM with no
    // idea what the bot just asked. Seeded for every campaign call, also when
    // the campaign has no script and the agent's greeting plays (2026-11-30:
    // "हा बोला ना" got "अजून काही मदत करू शकते का?"). Not awaited: no delay.
    pool
      .query(`INSERT INTO chat_messages (session_id, role, content, source) VALUES ($1, 'assistant', $2, $3)`, [
        chatSessionId,
        encrypt(greeting),
        campaignGreetingText ? "vodafone-obd-script" : "vodafone-obd-greeting",
      ])
      .catch((err) => app.log.warn({ err, chatSessionId }, "vodafone-voicebot: failed to seed campaign script into chat history"));
  }
  try {
    const pcm = await synthesizeSpeechToPcm8k(greeting, state.ttsConfig);
    if (pcm.length === 0) throw new Error("greeting synthesis returned no audio");
    // Anything that slipped in before playback starts is dropped too.
    clearSilenceTimer(event.streamId);
    session.inboundPcm = [];
    session.inboundBytes = 0;
    sendFrames(ws, adapter.buildAudioFrame(event.streamId, pcm));
    sendMarkAndTrackPlayback(state, event.streamId, pcm.length);
  } catch (err) {
    app.log.error({ err, customerId }, "vodafone-voicebot: greeting synthesis failed");
    markPlaybackDone(session); // nothing is playing: listen to the caller
  }
}

/**
 * Language hint sent to STT for this utterance. Ported from exotel-voicebot.ts:
 * forcing a fixed default (e.g. "en-IN") on every turn biases Sarvam toward
 * Romanizing Indic speech as English instead of transcribing it natively,
 * which would silently break language-switch detection (STT would never
 * report anything but the default language). For the first two turns of a
 * multilingual call, the hint is omitted entirely so Sarvam auto-detects;
 * after that, the CURRENT session language is used instead of the fixed
 * default, so it stays consistent with a switch that's already been
 * confirmed.
 */
function resolveSttLanguageHint(state: VodafoneCallState): string | undefined {
  const { session } = state;
  const multilingual = state.customerSettings?.voicebot_multilingual === true;
  const allowedNorm = session.allowedLanguageCodes?.length ? session.allowedLanguageCodes : ["en-IN"];
  const def = normalizeBcp47Tag(session.defaultLanguageCode || "en-IN");

  if (!multilingual) return def;

  const sttProvider = state.customerSettings?.stt_provider ?? "sarvam";
  const priorUserQueryCount = session.customerQueryCount ?? 0;
  const openDetect =
    sttProvider === "sarvam" && !env.voicebot.sarvamSttFullAuto && priorUserQueryCount < 2;

  const current = normalizeBcp47Tag(session.currentLanguageCode || session.defaultLanguageCode || "en-IN");
  let hint: string | undefined = openDetect
    ? (!languagesLooselyEqual(current, def) ? current : undefined)
    : current;

  if (hint) hint = clampLanguageToAllowed(hint, allowedNorm, def);
  return hint;
}

type LanguageSwitchOutcome =
  | { action: "handled" }
  | { action: "continue"; transcript: string };

/**
 * Explicit-confirmation-only mid-call language switch - shared logic with
 * Exotel via services/voice-language-infer.ts (see that file's header for
 * the full design note: the bot never silently changes language on its own
 * inference, only after the caller explicitly confirms on a later turn).
 * Gated behind customer_settings.voicebot_multilingual, same as Exotel.
 *
 * Returns "handled" when this turn was fully answered here (an offer was
 * just spoken, or a pending offer was resolved with nothing left to answer)
 * and the caller must NOT also run the RAG pipeline for it; "continue" with
 * a (possibly trimmed) transcript otherwise.
 */
async function handleLanguageSwitchFlow(
  app: FastifyInstance,
  streamId: string,
  state: VodafoneCallState,
  transcript: string,
  sttLanguageCode: string | null
): Promise<LanguageSwitchOutcome> {
  const { session, adapter, ws } = state;
  if (state.customerSettings?.voicebot_multilingual !== true) {
    // Logged at "vodafone-voicebot: transcript ready" (has multilingual/allow_language_switch
    // flags) — nothing further to add here without spamming every single turn.
    return { action: "continue", transcript };
  }

  const allowedNorm = session.allowedLanguageCodes?.length ? session.allowedLanguageCodes : ["en-IN"];
  const activeBcp = normalizeBcp47Tag(session.currentLanguageCode || session.defaultLanguageCode || "en-IN");

  async function speak(text: string): Promise<void> {
    const pcm = await synthesizeSpeechToPcm8k(text, state.ttsConfig);
    sendFrames(ws, adapter.buildAudioFrame(streamId, pcm));
    sendFrames(ws, adapter.buildMarkFrame(streamId, nextMarkName(session)));
  }

  app.log.info(
    {
      streamId,
      activeBcp,
      allowedNorm,
      sttLanguageCode,
      allowLanguageSwitch: state.customerSettings?.allow_language_switch === true,
      hasPendingSwitch: !!session.pendingLanguageSwitch,
    },
    "vodafone-voicebot: language switch flow turn"
  );

  // Unprompted, explicit ask ("Can you speak in English" / "मराठीत बोला"),
  // checked on EVERY turn - first turn or any later turn - independent of
  // the two-consecutive-detections gate below and even if an offer is
  // already pending for a different language. Switches immediately, no
  // confirmation round-trip, as long as the named language is one this
  // tenant actually allows.
  if (state.customerSettings?.allow_language_switch === true) {
    const explicitTarget = detectExplicitLanguageSwitchRequest(transcript, allowedNorm);
    if (explicitTarget && explicitTarget !== activeBcp) {
      const n = persistSessionActiveLanguage(session, explicitTarget);
      // Same voice for the whole call: only the spoken language changes.
      state.ttsConfig = { ...state.ttsConfig, language: n };
      session.pendingLanguageSwitch = null;
      session.discrepantLanguageCount = 0;
      session.discrepantLanguageTarget = null;
      app.log.info({ streamId, from: activeBcp, to: n }, "vodafone-voicebot: explicit language switch request honored");
      const cleaned = stripLanguageSwitchPhrase(transcript, n);
      if (cleaned.length > 3) {
        return { action: "continue", transcript: cleaned };
      }
      await speak(languageSwitchAcknowledgement(n));
      return { action: "handled" };
    }
  }

  if (session.pendingLanguageSwitch) {
    const pending = session.pendingLanguageSwitch;
    const choice = parseLanguageChoice(
      transcript,
      allowedNorm,
      state.customerSettings?.language_switch_yes_words ?? [],
      state.customerSettings?.language_switch_no_words ?? []
    );
    const chosenTarget =
      choice.kind === "language" ? choice.target : choice.kind === "yes" ? pending.targetLanguage : null;

    if (chosenTarget) {
      const n = persistSessionActiveLanguage(session, chosenTarget);
      state.ttsConfig = { ...state.ttsConfig, language: n };
      session.pendingLanguageSwitch = null;
      app.log.info({ streamId, from: activeBcp, to: n, via: choice.kind }, "vodafone-voicebot: pending language switch confirmed");
      // If the caller packed a real question in with the confirmation
      // ("yes, and also what are your hours"), strip the confirmation words
      // and answer the rest now, in the newly-confirmed language, instead
      // of making them repeat it on the next turn.
      const cleaned = transcript
        .toLowerCase()
        .replace(/\b(yes|yeah|okay|sure|haan|ha|ji|switch|hindi|english|marathi|gujarati)\b/gi, "")
        .trim();
      if (cleaned.length > 3) {
        return { action: "continue", transcript: cleaned };
      }
      await speak(languageSwitchAcknowledgement(n));
      return { action: "handled" };
    }
    if (choice.kind === "no") {
      session.pendingLanguageSwitch = null;
      app.log.info({ streamId, stayingIn: activeBcp }, "vodafone-voicebot: pending language switch declined");
      await speak(languageSwitchDeclineAcknowledgement(activeBcp));
      return { action: "handled" };
    }
    pending.unclearRetries += 1;
    const maxAttempts = state.customerSettings?.language_switch_max_attempts ?? 2;
    app.log.info(
      { streamId, unclearRetries: pending.unclearRetries, maxAttempts },
      "vodafone-voicebot: pending language switch reply unclear"
    );
    if (pending.unclearRetries <= maxAttempts) {
      await speak(languageSwitchOptionsPrompt(state.customerSettings, allowedNorm, activeBcp));
      return { action: "handled" };
    }
    session.pendingLanguageSwitch = null;
    await speak(languageSwitchGiveUpAcknowledgement(activeBcp));
    return { action: "handled" };
  }

  if (!sttLanguageCode) {
    return { action: "continue", transcript };
  }
  // "Hello" / "Yes" / "हो" say nothing about the caller's language (Exotel
  // has the same guard as isShortAmbiguous). Seen 2026-11-06: a Marathi
  // campaign call heard "Hello" then "Yes", STT tagged both en-IN, and the
  // two "English" turns made the bot offer English and switch on "हो".
  if (isLanguageNeutralUtterance(transcript)) {
    return { action: "continue", transcript };
  }
  const clamped = clampLanguageToAllowed(sttLanguageCode, allowedNorm, activeBcp);
  const decision = decideLanguageSwitchAction(session, state.customerSettings, {
    multilingual: true,
    clampedDetected: clamped,
    languageProbability: null,
    sttProvider: state.customerSettings?.stt_provider ?? "sarvam",
    allowedNorm,
  });
  if (decision.action === "offer" || (clamped !== activeBcp && isLanguageInAllowedList(clamped, allowedNorm))) {
    app.log.info(
      {
        streamId,
        sttDetected: sttLanguageCode,
        clamped,
        activeBcp,
        decision: decision.action,
        discrepantLanguageCount: session.discrepantLanguageCount,
        discrepantLanguageTarget: session.discrepantLanguageTarget,
        allowLanguageSwitchFlag: state.customerSettings?.allow_language_switch === true,
        languageSwitchOfferedThisCall: !!session.languageSwitchOfferedThisCall,
      },
      "vodafone-voicebot: passive language mismatch detected"
    );
  }
  if (decision.action === "offer") {
    session.pendingLanguageSwitch = {
      targetLanguage: decision.target,
      deferredTranscript: "",
      fromLanguage: activeBcp,
      confidence: decision.confidence,
      unclearRetries: 0,
    };
    session.languageSwitchOfferedThisCall = true;
    app.log.info({ streamId, target: decision.target }, "vodafone-voicebot: language switch offer spoken");
    await speak(languageSwitchOptionsPrompt(state.customerSettings, allowedNorm, activeBcp));
    return { action: "handled" };
  }
  return { action: "continue", transcript };
}

async function processUtterance(app: FastifyInstance, streamId: string): Promise<void> {
  const state = calls.get(streamId);
  if (!state || state.processing) return;
  const { session, adapter, ws } = state;

  const combined = Buffer.concat(session.inboundPcm);
  session.inboundPcm = [];
  session.inboundBytes = 0;
  if (session.isSpeaking) {
    // The bot (e.g. the opening script) started playing after this audio was
    // buffered: it was said before / over the bot, so it is not answered.
    app.log.info({ streamId, bytes: combined.length }, "vodafone-voicebot: audio from before the bot finished speaking ignored");
    return;
  }
  app.log.info(
    { streamId, bytes: combined.length, minRequired: MIN_UTTERANCE_BYTES },
    "vodafone-voicebot: silence timer fired, processing utterance"
  );
  if (combined.length < MIN_UTTERANCE_BYTES) return;

  state.processing = true;
  const turnStartedAt = Date.now();
  try {
    const wav = pcmToWav(combined, session.mediaFormat.sample_rate || 8000);
    const sttLanguageHint = resolveSttLanguageHint(state);
    const sttStartedAt = Date.now();
    const stt = await runSimulatorStt({
      fileBuffer: wav,
      filename: "utterance.wav",
      mimeType: "audio/wav",
      customerId: session.customerId,
      languageHintBcp47: sttLanguageHint,
    });
    const sttMs = Date.now() - sttStartedAt;
    session.customerQueryCount = (session.customerQueryCount ?? 0) + 1;
    if (stt.status !== 200 || !stt.transcript.trim()) {
      app.log.warn({ streamId, status: stt.status, sttMs }, "vodafone-voicebot: STT empty/failed for utterance");
      return;
    }
    const transcript = stt.transcript.trim();
    noteVodafoneCallLanguage(streamId, stt.language_code);
    app.log.info(
      { streamId, transcript, sttMs, sttLanguageCode: stt.language_code, sttLanguageHint },
      "vodafone-voicebot: transcript ready"
    );
    // CRM live capture starts now, in parallel with the answer (never awaited).
    state.conversation.push({ role: "customer", text: transcript, lang: stt.language_code ?? null });
    triggerLiveCapture(app, streamId, state);

    const languageResult = await handleLanguageSwitchFlow(app, streamId, state, transcript, stt.language_code);
    if (languageResult.action === "handled") return;
    const finalTranscript = languageResult.transcript;

    if (state.customerSettings?.rag_streaming_enabled === true) {
      await answerUtteranceStreaming(app, streamId, state, finalTranscript, stt.language_code, turnStartedAt);
    } else {
      await answerUtteranceBatch(app, streamId, state, finalTranscript, stt.language_code, turnStartedAt);
    }
  } catch (err) {
    app.log.error({ err, streamId }, "vodafone-voicebot: turn processing failed");
    try {
      const errorMessage =
        session.errorText ||
        resolveDefaultErrorText(session.defaultLanguageCode ?? "en-IN", state.ttsConfig.voiceGender);
      const pcm = await synthesizeSpeechToPcm8k(errorMessage, state.ttsConfig);
      sendFrames(ws, adapter.buildAudioFrame(streamId, pcm));
      sendMarkAndTrackPlayback(state, streamId, pcm.length);
    } catch {
      /* best-effort fallback only */
    }
  } finally {
    state.processing = false;
  }
}

/**
 * Hindi/Marathi/Gujarati/Punjabi/Urdu conjugate verbs (and some adjectives/participles)
 * to agree with the SPEAKER's grammatical gender in first person — e.g. Marathi "मी
 * करतो" (male) vs "मी करते" (female), "बोलतो" vs "बोलते". An LLM with no gender signal
 * defaults to masculine forms, which sounds wrong coming out of a female TTS voice.
 */
const GENDERED_FIRST_PERSON_VERB_LANGUAGES = new Set(["hi", "mr", "gu", "pa", "ur"]);

function buildVoiceGenderRule(activeLangPrimary: string, voiceGender: "male" | "female" | null): string {
  if (!voiceGender || !GENDERED_FIRST_PERSON_VERB_LANGUAGES.has(activeLangPrimary)) return "";
  const marathiExample =
    activeLangPrimary === "mr"
      ? voiceGender === "female"
        ? ' Example (Marathi): say "मी मदत करते", "मी सांगते", "मी बघते" — NEVER "करतो"/"सांगतो"/"बघतो" (those are masculine).'
        : ' Example (Marathi): say "मी मदत करतो", "मी सांगतो", "मी बघतो" — NEVER "करते"/"सांगते"/"बघते" (those are feminine).'
      : "";
  return `\n- You are voiced by a ${voiceGender} speaker. This language marks the verb for the speaker's gender in first person — every first-person verb, participle, and self-referential adjective MUST use ${voiceGender} grammatical forms, never the other gender.${marathiExample}\n`;
}

/**
 * Builds the language directive appended to the LLM system prompt so the reply
 * language is pinned to the tenant's configured language(s) instead of the LLM
 * freely mirroring whatever script the caller's transcript happened to use
 * (e.g. STT romanizing/rendering a filler word in Gujarati/Malayalam script on
 * one turn shouldn't flip the bot into replying in that language). Mirrors
 * exotel-voicebot.ts's non-multilingual branch; the multilingual branch here
 * is a simplified version scoped to what this route already tracks.
 */
function buildLanguageRule(session: VoicebotSession, state: VodafoneCallState): string {
  const def = normalizeBcp47Tag(session.defaultLanguageCode || "en-IN");
  const defLabel = LANGUAGE_DISPLAY_NAME[def] ?? def;
  const multilingual = state.customerSettings?.voicebot_multilingual === true;

  let rule: string;
  let activeLang: string;
  if (!multilingual) {
    activeLang = def;
    rule = `\n- ALWAYS respond in ${defLabel} (${def}) regardless of the question language.\n- Strictly generate responses ONLY in ${defLabel} (${def}).\n- NEVER generate responses in any other language or a mixture of languages.\n`;
  } else {
    const current = normalizeBcp47Tag(session.currentLanguageCode || def);
    const label = LANGUAGE_DISPLAY_NAME[current] ?? current;
    activeLang = current;
    rule = `\n- This call is currently being handled in **${current}** (${label}) per tenant language policy.\n- MANDATORY: Reply ONLY in ${label} using the correct script for that language, regardless of the script the transcript happens to render the caller's words in — do NOT switch language based on a single ambiguous word.\n`;
  }
  // gpt-5-mini followed an agent prompt line "If they speak English, continue
  // in English" over the rule above when a Marathi caller said "Hello", and
  // replayed the opening in English (2026-11-06). The system owns the call
  // language: it switches it after the caller confirms, and then this rule
  // names the new language.
  const activeLabel = LANGUAGE_DISPLAY_NAME[activeLang] ?? activeLang;
  rule += `- The reply language is decided by the system, not by you. This overrides any agent-prompt instruction to follow or mirror the caller's language (such as "if they speak English, continue in English"): keep replying in ${activeLabel} until this line names another language.\n- Words like "Hello", "Yes", "OK", "Thank you", "Sorry", "Haan", "Ho" are used in every Indian language on a phone call: they never mean the caller wants English or another language.\n- Never restate a line you already said in another language (see the conversation so far). If the caller only says "Hello", they are just answering the phone: reply briefly in ${activeLabel} and carry on from where the conversation is.\n`;

  rule += buildVoiceGenderRule(activeLang.split("-")[0]?.toLowerCase() ?? "", state.ttsConfig.voiceGender);

  const primary = def.split("-")[0]?.toLowerCase() ?? "";
  return primary && primary !== "en" ? rule + RAG_MULTILINGUAL_GRAMMAR_RULE : rule;
}

/**
 * The reply language, repeated right before the caller's message (see
 * runAskPipeline turnSystemNote). Tested on the production prompt of
 * 2026-11-06: with the rule only at the top, gpt-5-mini answered a Marathi
 * call's "Hello" in English 9 times out of 10; with this note, 0 out of 12.
 */
function buildLanguageTurnNote(session: VoicebotSession, state: VodafoneCallState): string {
  const def = normalizeBcp47Tag(session.defaultLanguageCode || "en-IN");
  const lang =
    state.customerSettings?.voicebot_multilingual === true
      ? normalizeBcp47Tag(session.currentLanguageCode || def)
      : def;
  const label = LANGUAGE_DISPLAY_NAME[lang] ?? lang;
  return (
    `Reply language for this turn: ${label} (${lang}), in the same script as your earlier ${label} lines. ` +
    `The caller's words do not change it: "Hello", "Yes", "OK" are said in every Indian language. ` +
    `Do not use lines the agent prompt gives for other languages. ` +
    `Never restate a line you already said in another language; if the caller only says "Hello", reply briefly in ${label} and carry on.`
  );
}

/**
 * Multi-agent: once the ask pipeline has routed an unpinned call to an agent,
 * keep that agent for the rest of the call (pin it). The voice is NOT
 * touched: state.ttsConfig stays the first agent's voice for the whole call.
 */
function noteRoutedAgent(app: FastifyInstance, streamId: string, state: VodafoneCallState, routedAgentId: string | null | undefined): void {
  if (!routedAgentId || state.agentPinned) return;
  if (routedAgentId !== state.session.agentId) {
    app.log.info(
      { streamId, from: state.session.agentId, to: routedAgentId },
      "vodafone-voicebot: multi-agent routed call to agent (voice unchanged)"
    );
  }
  state.session.agentId = routedAgentId;
  state.agentPinned = true;
}

/** Original batch turn loop: wait for the full answer, then synthesize and send it in one shot. */
async function answerUtteranceBatch(
  app: FastifyInstance,
  streamId: string,
  state: VodafoneCallState,
  transcript: string,
  sttLanguageCode: string | null,
  turnStartedAt: number
): Promise<void> {
  const { session, adapter, ws } = state;
  const systemPrompt = session.voiceRagCustomerCache?.systemPrompt ?? "You are a helpful assistant.";
  const trace = createRagTrace(app.log);
  const askResult = await runAskPipeline({
    // Suggested-KB logging happens in the background after the answer exists.
    suggestedKbSource: "vodafone-voicebot",
    customerId: session.customerId,
    customerPrompt: systemPrompt,
    question: transcript,
    inputSessionId: session.chatSessionId,
    inputAgentId: state.agentPinned ? session.agentId : null,
    sequentialLlm: true,
    embeddingLanguageHint: sttLanguageCode,
    additionalSystemPrompt: VOICE_SPOKEN_REPLY_STYLE_RULE + buildLanguageRule(session, state),
    turnSystemNote: buildLanguageTurnNote(session, state),
    includeTimings: true,
    trace,
    toolContext: {
      customerPhone: state.customerPhone,
      callId: session.callSid || streamId,
      languageCode: session.currentLanguageCode || session.defaultLanguageCode,
      log: app.log,
      onToolHold: async (holdText) => {
        // Batch mode speaks the answer only at the end, so say the hold line now.
        const pcm = await synthesizeSpeechToPcm8k(holdText, state.ttsConfig);
        if (!session.isClosing) sendFrames(ws, adapter.buildAudioFrame(streamId, pcm));
        app.log.info({ streamId, holdText }, "vodafone-voicebot: tool hold message spoken");
      },
    },
  });
  noteRoutedAgent(app, streamId, state, askResult.agent_id);
  if (askResult.answer.trim()) state.conversation.push({ role: "bot", text: askResult.answer.trim() });
  state.hangupAfterPlayback = AUTO_HANGUP_ENABLED && isFinalGoodbye(askResult.answer);
  app.log.info(
    { streamId, askMs: askResult.response_time_ms, agentId: session.agentId, voice: `${state.ttsConfig.provider}/${state.ttsConfig.speaker ?? "default"}`, pipelineTimings: askResult.pipeline_timings ?? null },
    "vodafone-voicebot: ask pipeline done (batch)"
  );
  const answer = askResult.answer.trim();
  if (!answer) return;

  const ttsStartedAt = Date.now();
  const pcm = await synthesizeSpeechToPcm8k(answer, state.ttsConfig);
  const ttsMs = Date.now() - ttsStartedAt;
  sendFrames(ws, adapter.buildAudioFrame(streamId, pcm));
  sendMarkAndTrackPlayback(state, streamId, pcm.length);
  app.log.info(
    { streamId, ttsMs, totalMsSinceSilence: Date.now() - turnStartedAt },
    "vodafone-voicebot: answer spoken (batch)"
  );
}

/**
 * Low-latency turn loop (customer_settings.rag_streaming_enabled = TRUE): the LLM
 * answer is streamed token-by-token, cut into speakable sentences, and each
 * sentence is synthesized and sent as soon as it's ready - see the file header
 * for the full design note and its accepted tradeoff (spoken audio is the raw
 * streamed text; chat history logs the post-processed one via runAskPipeline's
 * own saveMessage calls).
 */
async function answerUtteranceStreaming(
  app: FastifyInstance,
  streamId: string,
  state: VodafoneCallState,
  transcript: string,
  sttLanguageCode: string | null,
  turnStartedAt: number
): Promise<void> {
  const { session, adapter, ws } = state;
  const systemPrompt = session.voiceRagCustomerCache?.systemPrompt ?? "You are a helpful assistant.";
  const trace = createRagTrace(app.log);

  const isCartesia =
    state.ttsConfig.provider === "cartesia" && !!state.ttsConfig.speaker?.trim();
  type CartesiaReplyStream = Awaited<ReturnType<CartesiaTtsSession["beginReplyStream"]>>;
  const cartesia: { reply: CartesiaReplyStream | null; audioPump: Promise<void> | null } = {
    reply: null,
    audioPump: null,
  };
  let spoke = false;
  let firstLlmDeltaAt: number | null = null;
  let firstSpokenAt: number | null = null;
  let totalOutboundBytes = 0;

  async function speakSentence(text: string): Promise<void> {
    if (session.isClosing || !text.trim()) return;
    // Raw RAG sentinel token (ANSWER_NOT_FOUND/OUT_OF_SCOPE) - never speak it
    // verbatim; the pipeline's own final `answer` already has the friendly
    // swapped text, spoken via the "nothing spoken yet" fallback below.
    if (looksLikeRawRagMarker(text)) return;
    if (firstSpokenAt === null) {
      firstSpokenAt = Date.now();
      app.log.info(
        { streamId, msSinceSilence: firstSpokenAt - turnStartedAt, isCartesia, textPreview: text.slice(0, 40) },
        "vodafone-voicebot: first sentence synthesis starting"
      );
    }
    if (isCartesia) {
      if (!cartesia.reply) {
        const cartesiaTts = getOrCreateCartesiaTtsSession(session, app.log);
        cartesia.reply = await cartesiaTts.beginReplyStream({
          modelId: state.ttsConfig.model ?? undefined,
          voiceId: state.ttsConfig.speaker!.trim(),
          language: state.ttsConfig.language ?? "en",
          normalization: state.ttsConfig.normalization ?? undefined,
          generationConfig: state.ttsConfig.generationConfig ?? undefined,
          outputFormat: { container: "raw", encoding: "pcm_s16le", sample_rate: 8000 },
        });
        const stream = cartesia.reply;
        cartesia.audioPump = (async () => {
          for await (const chunk of stream.audio) {
            if (session.isClosing) break;
            totalOutboundBytes += chunk.length;
            sendFrames(ws, adapter.buildAudioFrame(streamId, chunk));
          }
        })();
      }
      cartesia.reply.push(text, true);
      spoke = true;
    } else {
      const pcm = await synthesizeSpeechToPcm8k(text, state.ttsConfig);
      totalOutboundBytes += pcm.length;
      sendFrames(ws, adapter.buildAudioFrame(streamId, pcm));
      spoke = true;
    }
  }

  const sentences = new SentenceStreamBuffer((sentence) => speakSentence(sentence));
  let pushChain: Promise<void> = Promise.resolve();

  const askResult = await runAskPipeline({
    // Suggested-KB logging happens in the background after the answer exists.
    suggestedKbSource: "vodafone-voicebot",
    customerId: session.customerId,
    customerPrompt: systemPrompt,
    question: transcript,
    inputSessionId: session.chatSessionId,
    inputAgentId: state.agentPinned ? session.agentId : null,
    embeddingLanguageHint: sttLanguageCode,
    additionalSystemPrompt: VOICE_SPOKEN_REPLY_STYLE_RULE + buildLanguageRule(session, state),
    turnSystemNote: buildLanguageTurnNote(session, state),
    includeTimings: true,
    onLlmTextDelta: (delta) => {
      if (firstLlmDeltaAt === null) {
        firstLlmDeltaAt = Date.now();
        app.log.info(
          { streamId, msSinceSilence: firstLlmDeltaAt - turnStartedAt },
          "vodafone-voicebot: first LLM token"
        );
      }
      // Serialized: each sentence's TTS + send completes in order, and the
      // turn awaits the whole chain before flushing and sending its mark.
      // Previously pushes ran unawaited, so the mark (= "bot finished
      // talking") could go out while answer audio was still being sent; the
      // bot then listened to, transcribed and answered its own voice.
      pushChain = pushChain.then(() => sentences.push(delta)).catch((err) => {
        app.log.warn({ err, streamId }, "vodafone-voicebot: sentence synthesis failed");
      });
    },
    trace,
    toolContext: {
      customerPhone: state.customerPhone,
      callId: session.callSid || streamId,
      languageCode: session.currentLanguageCode || session.defaultLanguageCode,
      log: app.log,
      onToolHold: async (holdText) => {
        // Nothing has been streamed yet this turn (the pipeline checks), so the
        // hold line is the first thing the caller hears, then the answer follows.
        pushChain = pushChain.then(() => speakSentence(holdText)).catch(() => undefined);
        await pushChain;
        app.log.info({ streamId, holdText }, "vodafone-voicebot: tool hold message spoken");
      },
    },
  });
  noteRoutedAgent(app, streamId, state, askResult.agent_id);
  if (askResult.answer.trim()) state.conversation.push({ role: "bot", text: askResult.answer.trim() });
  state.hangupAfterPlayback = AUTO_HANGUP_ENABLED && isFinalGoodbye(askResult.answer);
  app.log.info(
    { streamId, askMs: askResult.response_time_ms, agentId: session.agentId, voice: `${state.ttsConfig.provider}/${state.ttsConfig.speaker ?? "default"}`, pipelineTimings: askResult.pipeline_timings ?? null },
    "vodafone-voicebot: ask pipeline done (streaming)"
  );

  await pushChain;
  await sentences.flush();

  if (isCartesia && cartesia.reply) {
    cartesia.reply.finish();
    if (cartesia.audioPump) await cartesia.audioPump;
  }

  // Covers two cases: the no_kb/kb_direct/out_of_scope-distance-gate branches
  // never call the LLM (onLlmTextDelta is never invoked), and the raw-marker
  // guard above can suppress the only sentence that was streamed. Either way,
  // nothing has actually been spoken yet - fall back to a single batch
  // synthesis of the resolved (already-swapped) answer, exactly like
  // answerUtteranceBatch, so those cases are still heard correctly.
  if (!spoke) {
    const answer = askResult.answer.trim();
    if (answer) {
      const pcm = await synthesizeSpeechToPcm8k(answer, state.ttsConfig);
      totalOutboundBytes += pcm.length;
      sendFrames(ws, adapter.buildAudioFrame(streamId, pcm));
      spoke = true;
    }
  }

  if (spoke) {
    sendMarkAndTrackPlayback(state, streamId, totalOutboundBytes);
  }
  app.log.info(
    {
      streamId,
      isCartesia,
      firstLlmTokenMs: firstLlmDeltaAt !== null ? firstLlmDeltaAt - turnStartedAt : null,
      firstSpokenMs: firstSpokenAt !== null ? firstSpokenAt - turnStartedAt : null,
      totalMsSinceSilence: Date.now() - turnStartedAt,
    },
    "vodafone-voicebot: turn complete (streaming)"
  );
}

/** Cancels a pending playback-fallback timer (mark ack arrived, or session torn down). */
function clearPlaybackMarkFallback(session: VoicebotSession): void {
  if (session.playbackFallbackTimer) {
    clearTimeout(session.playbackFallbackTimer);
    session.playbackFallbackTimer = null;
  }
}

/**
 * VI should echo back every `mark` once the matching audio has finished playing
 * (see types/vodafone-ws.ts). If that ack never arrives (dropped message, VI
 * bug, etc.), `isSpeaking` would stay true forever and the caller's line would
 * never be listened to again — so force it clear after the estimated playback
 * duration plus slack. Mirrors exotel-voicebot.ts's schedulePlaybackMarkFallback.
 */
function schedulePlaybackMarkFallback(session: VoicebotSession, outboundPcmBytes: number, sampleRate: number): void {
  clearPlaybackMarkFallback(session);
  if (outboundPcmBytes <= 0 || session.pendingMarks.size === 0) return;
  const waitMs = Math.ceil(pcmDurationMs(outboundPcmBytes, sampleRate) + PLAYBACK_MARK_FALLBACK_SLACK_MS);
  session.playbackFallbackTimer = setTimeout(() => {
    session.playbackFallbackTimer = null;
    if (session.pendingMarks.size === 0) return;
    session.pendingMarks.clear();
    markPlaybackDone(session);
  }, waitMs);
}

/** Playback of the current turn's audio has fully finished (mark ack, or fallback timeout). */
function markPlaybackDone(session: VoicebotSession): void {
  session.isSpeaking = false;
  clearPlaybackMarkFallback(session);
  // Discard anything that arrived while the bot was talking — it's the bot's
  // own audio bleeding back (echo/crosstalk), not real caller speech, since
  // the "media" handler already refuses to buffer while isSpeaking is true.
  // This is just a defensive clear for the instant the flag flips.
  session.inboundPcm = [];
  session.inboundBytes = 0;
  const state = calls.get(session.streamSid);
  if (state?.hangupAfterPlayback) scheduleHangup(session.streamSid, state);
}

/**
 * Sends a mark for audio just queued to VI, and marks the session as
 * "speaking" until VI acks it (or the fallback timer above gives up). While
 * `isSpeaking` is true, the "media" handler fully discards caller audio — no
 * barge-in by design (Vodafone customer request 2026-09-15): the bot must not
 * react to, or accumulate, anything said while it is still talking.
 */
function sendMarkAndTrackPlayback(state: VodafoneCallState, streamId: string, outboundPcmBytes: number): void {
  const { session, adapter, ws } = state;
  const markName = nextMarkName(session);
  session.pendingMarks.add(markName);
  session.isSpeaking = true;
  sendFrames(ws, adapter.buildMarkFrame(streamId, markName));
  schedulePlaybackMarkFallback(session, outboundPcmBytes, session.mediaFormat.sample_rate || 8000);
}

/** Per-tenant override (customer_settings.vad_silence_timeout_ms, same field
 *  and same clamp bounds exotel-voicebot.ts already uses) - falls back to
 *  DEFAULT_VAD_SILENCE_MS when unset or out of range. */
function resolveVadSilenceMs(state: VodafoneCallState): number {
  const v = state.customerSettings?.vad_silence_timeout_ms;
  if (v != null && Number.isFinite(v) && v >= 300 && v <= 30_000) return Math.floor(v);
  return DEFAULT_VAD_SILENCE_MS;
}

/** Starts the silence timer only if it isn't already running — subsequent silent
 *  frames must NOT push it back out, or it would never elapse on a continuously
 *  streaming call (see the "media" handler's isSpeech/else-if split below). */
function armSilenceTimer(app: FastifyInstance, streamId: string): void {
  const state = calls.get(streamId);
  if (!state || state.silenceTimer) return;
  state.silenceTimer = setTimeout(() => {
    const s = calls.get(streamId);
    if (s) s.silenceTimer = null;
    void processUtterance(app, streamId);
  }, resolveVadSilenceMs(state));
}

/** Cancels a pending silence timer — called when speech resumes, so a brief pause doesn't get cut off. */
function clearSilenceTimer(streamId: string): void {
  const state = calls.get(streamId);
  if (state?.silenceTimer) {
    clearTimeout(state.silenceTimer);
    state.silenceTimer = null;
  }
}

/**
 * Every message VI sends is logged (services/vodafone-event-log.ts): each
 * non-audio message (connected, start, stop, dtmf, mark, anything unknown)
 * exactly as received, since the adapter keeps only the fields it uses.
 * Audio (`media`) frames are many per second and carry only base64 audio:
 * they are counted, and the counts are logged when the stream closes.
 */
const MEDIA_SNIFF_MAX_CHARS = 16_384;
const MEDIA_EVENT_RE = /"event"\s*:\s*"media"/;

export function isViMediaMessage(text: string): boolean {
  // Media frames are the large ones; control messages are a few hundred bytes.
  if (text.length > MEDIA_SNIFF_MAX_CHARS) return true;
  return MEDIA_EVENT_RE.test(text);
}

/** What VI sent on one WebSocket, for the close event. */
interface ViStreamStats {
  connectedAt: number;
  messages: number;
  controlMessages: number;
  mediaFrames: number;
  mediaBytes: number;
  firstMediaAt: number | null;
  lastMessageAt: number | null;
  unparsed: number;
  events: Record<string, number>;
}

function viRemoteIp(request: { ip: string; headers: Record<string, string | string[] | undefined> }): string {
  const first = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h)?.split(",")[0]?.trim();
  return first(request.headers["x-real-ip"]) || first(request.headers["x-forwarded-for"]) || request.ip;
}

export async function vodafoneVoicebotRoutes(app: FastifyInstance): Promise<void> {
  initVodafoneEventLog(app.log);
  app.get<{ Params: { customerId: string } }>(
    "/telephony/vodafone/voicebot/:customerId",
    { websocket: true },
    (socket, request) => {
      const { customerId } = request.params;
      const remoteIp = viRemoteIp(request);
      const stats: ViStreamStats = {
        connectedAt: Date.now(),
        messages: 0,
        controlMessages: 0,
        mediaFrames: 0,
        mediaBytes: 0,
        firstMediaAt: null,
        lastMessageAt: null,
        unparsed: 0,
        events: {},
      };
      let streamId: string | null = null;
      let callId: string | null = null;

      logVodafoneEvent({
        source: "ws",
        event: "ws_connect",
        customerId,
        remoteIp,
        payload: {
          url: request.url,
          userAgent: request.headers["user-agent"] ?? null,
          forwardedFor: request.headers["x-forwarded-for"] ?? null,
          protocol: request.headers["sec-websocket-protocol"] ?? null,
        },
      });

      // Registered before any early close so a rejected stream is logged too.
      socket.on("error", (err: Error) => {
        logVodafoneEvent({
          source: "ws",
          event: "ws_error",
          customerId,
          streamId,
          callId,
          remoteIp,
          payload: { error: err?.message ?? String(err) },
        });
      });
      socket.on("close", (code: number, reason: Buffer) => {
        logVodafoneEvent({
          source: "ws",
          event: "ws_close",
          customerId,
          streamId,
          callId,
          remoteIp,
          durationMs: Date.now() - stats.connectedAt,
          payload: {
            code: code ?? null,
            reason: reason?.toString("utf8") || null,
            // No start: VI connected but never began a call on this stream.
            started: streamId !== null,
            messages: stats.messages,
            controlMessages: stats.controlMessages,
            unparsedMessages: stats.unparsed,
            events: stats.events,
            mediaFrames: stats.mediaFrames,
            mediaBytes: stats.mediaBytes,
            firstMediaAfterMs: stats.firstMediaAt ? stats.firstMediaAt - stats.connectedAt : null,
            lastMessageAgoMs: stats.lastMessageAt ? Date.now() - stats.lastMessageAt : null,
          },
        });
      });

      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRe.test(customerId)) {
        socket.close(4400, "invalid customerId");
        return;
      }

      const adapterForParsing = new VodafoneAdapter();

      socket.on("message", (raw: Buffer) => {
        void (async () => {
          const text = raw.toString("utf8");
          stats.messages += 1;
          stats.lastMessageAt = Date.now();
          const isMedia = isViMediaMessage(text);
          const event = adapterForParsing.parseInboundMessage(text);
          if (event?.type === "start") {
            streamId = event.streamId;
            callId = event.callId || null;
          }
          if (isMedia && event?.type === "media") {
            stats.mediaFrames += 1;
            stats.mediaBytes += event.pcm16.length;
            if (stats.firstMediaAt === null) stats.firstMediaAt = stats.lastMessageAt;
          } else {
            stats.controlMessages += 1;
            if (!event) stats.unparsed += 1;
            const name = event?.type ?? "unparsed";
            stats.events[name] = (stats.events[name] ?? 0) + 1;
            logVodafoneEvent({
              source: "ws",
              event: "ws_message",
              customerId,
              streamId,
              callId,
              remoteIp,
              payload: { parsedAs: event?.type ?? null, message: isMedia ? { tooLarge: text.length } : parseVodafoneBody(text) },
            });
          }
          if (!event) return;

          switch (event.type) {
            case "connected":
              break;

            case "start":
              streamId = event.streamId;
              await handleStart(app, socket, customerId, event);
              break;

            case "media": {
              const state = streamId ? calls.get(streamId) : undefined;
              if (!state || state.session.isClosing) return;
              const energy = pcmRmsEnergy(event.pcm16);
              state.mediaFrameCount += 1;
              const aiSpeaking = state.processing || state.session.isSpeaking;
              if (state.mediaFrameCount === 1 || state.mediaFrameCount % 50 === 0) {
                app.log.info(
                  { streamId, frame: state.mediaFrameCount, bytes: event.pcm16.length, energy, aiSpeaking },
                  "vodafone-voicebot: media frame received"
                );
              }
              if (aiSpeaking) {
                // Bot is generating and/or its reply is still playing out over the
                // call (isSpeaking stays true until VI's mark ack, or the fallback
                // timer, confirms playback finished) — fully discard caller audio.
                // No barge-in by design: don't react to, or accumulate, anything
                // said while the bot is still talking.
                return;
              }
              const isSpeech = energy >= VAD_ENERGY_THRESHOLD;
              if (isSpeech) {
                // Caller is speaking — buffer this chunk and cancel any pending
                // silence timer (still talking, don't cut them off).
                if (state.hangupAfterPlayback) cancelHangup(state); // they still want to talk
                state.session.inboundPcm.push(event.pcm16);
                state.session.inboundBytes += event.pcm16.length;
                clearSilenceTimer(streamId!);
              } else if (state.session.inboundPcm.length > 0) {
                // Mid-utterance pause — keep buffering (captures natural pauses)
                // and start the silence timer only if it isn't already running.
                state.session.inboundPcm.push(event.pcm16);
                state.session.inboundBytes += event.pcm16.length;
                armSilenceTimer(app, streamId!);
              }
              // else: silence before any speech — caller hasn't started talking yet, ignore.

              if (state.session.inboundBytes > MAX_UTTERANCE_BYTES) {
                clearSilenceTimer(streamId!);
                await processUtterance(app, streamId!);
                return;
              }
              break;
            }

            case "dtmf":
              app.log.info({ streamId, digit: event.digit }, "vodafone-voicebot: dtmf received (no menu wired up yet)");
              break;

            case "markAck": {
              const state = streamId ? calls.get(streamId) : undefined;
              if (state) {
                state.session.pendingMarks.delete(event.name);
                if (state.session.pendingMarks.size === 0) {
                  markPlaybackDone(state.session);
                }
              }
              break;
            }

            case "stop": {
              const state = streamId ? calls.get(streamId) : undefined;
              finishCampaignCall(app, event.streamId);
              endVodafoneCallLog(event.streamId, `stopped:${event.reason || "stop"}`, app.log);
              if (state) {
                state.session.isClosing = true;
                if (state.silenceTimer) clearTimeout(state.silenceTimer);
                state.adapter.releaseStream(event.streamId);
                removeSession(event.streamId);
                calls.delete(event.streamId);
              }
              app.log.info({ streamId: event.streamId, reason: event.reason }, "vodafone-voicebot: stop");
              break;
            }
          }
        })().catch((err) => {
          app.log.error({ err, streamId }, "vodafone-voicebot: message handling error");
        });
      });

      socket.on("close", (code: number) => {
        if (!streamId) return;
        finishCampaignCall(app, streamId);
        endVodafoneCallLog(streamId, `ws_closed:${code ?? ""}`, app.log);
        const state = calls.get(streamId);
        if (state) {
          if (state.silenceTimer) clearTimeout(state.silenceTimer);
          state.adapter.releaseStream(streamId);
        }
        removeSession(streamId);
        calls.delete(streamId);
      });
    }
  );
}

// ============================================================
// Known limitations (deliberate, given the "route + wiring now, accept
// duplication" decision — see file header):
// - Single-leg inbound only. No dual-leg/outbound-campaign echo suppression
//   (that machinery is Exotel-specific and campaign-only; nothing calls
//   VodafoneAdapter.triggerOutboundCall yet since it's still a stub).
// - No mid-call language-switch flow, no filler acks, no barge-in beyond
//   what VI's own `clear` event would do if the core loop sent it (it
//   doesn't yet - TTS here is one-shot per sentence, not interruptible).
// - STT is still batch (one call per utterance, after VAD silence). TTS/LLM
//   now stream per-sentence when rag_streaming_enabled is TRUE (see file
//   header) - closes most, not all, of the latency gap with Exotel's
//   streaming-enabled path (Exotel also streams STT; this route doesn't yet).
// - VAD is the same simple fixed-silence-timer approach §4.1 of the roadmap
//   already flagged as the biggest latency/naturalness gap on Exotel.
// ============================================================
