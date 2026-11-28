// ============================================================
// Campaign opening script: what the bot says the moment a lead answers.
//
// The opening must be short and end with a question, so the lead answers it.
// Seen 2026-11-28 (Wisteria): a whole call script (opening + pitch + price +
// "Thank you, तुमचा दिवस छान जावो!") was pasted into the campaign script, so
// the bot played a 30-40 s monologue that ended with a goodbye and the lead
// hung up 2 s later. The rest of the call (body and close) belongs in the
// agent prompt.
//
// So calls play only the opening part of a campaign script: everything up to
// and including the first question, without goodbye lines. Campaign create
// returns warnings so the SaaS can show them while the script is typed.
// ============================================================

/** Above this the opening takes longer than ~15 s to speak. */
const OPENING_MAX_CHARS = 250;

/** Lines that end a call: never part of an opening. */
const GOODBYE_RE =
  /(दिवस\s*छान\s*जावो|दिन\s*(शुभ|अच्छा)|have\s+a\s+(nice|great|good|wonderful)\s+day|good\s*bye|\bbye\b|परत\s+call\s+येणार\s+नाही|चुकून\s+call\s+लागला)/i;

const SENTENCE_RE = /[^.!?।？]+[.!?।？]*/g;

export interface OpeningCheck {
  /** What the call plays (empty: the agent's greeting is used instead). */
  opening: string;
  /** True when part of the script is not played. */
  trimmed: boolean;
  warnings: string[];
}

function sentences(text: string): string[] {
  return (text.match(SENTENCE_RE) ?? []).map((s) => s.trim()).filter(Boolean);
}

/** The opening part of a campaign script, plus warnings for the person writing it. */
export function checkCampaignOpening(script: string | null | undefined): OpeningCheck {
  const text = String(script ?? "").replace(/\s+/g, " ").trim();
  if (!text) return { opening: "", trimmed: false, warnings: [] };

  const all = sentences(text);
  const kept: string[] = [];
  let asked = false;
  let skippedAfterQuestion = 0;
  for (const s of all) {
    if (GOODBYE_RE.test(s)) continue; // a goodbye never belongs in an opening
    if (asked) {
      skippedAfterQuestion++; // the lead answers the question: this is never heard
      continue;
    }
    kept.push(s);
    if (/[?？]$/.test(s)) asked = true;
  }
  const opening = kept.join(" ").trim();
  const hasGoodbye = all.some((s) => GOODBYE_RE.test(s));
  const trimmed = hasGoodbye || skippedAfterQuestion > 0;

  const warnings: string[] = [];
  if (hasGoodbye) {
    warnings.push("The script contains a goodbye line (e.g. 'Thank you, have a nice day'). It is not played: a goodbye in the opening makes the lead hang up. Put closing lines in the agent prompt.");
  }
  if (!asked) {
    warnings.push("The opening does not end with a question. End it with one (e.g. 'Do you have a minute?') so the lead answers it.");
  } else if (skippedAfterQuestion > 0) {
    warnings.push("Only the text up to the first question is played; the rest is skipped. Put the pitch and the closing lines in the agent prompt.");
  }
  if (opening.length > OPENING_MAX_CHARS) {
    warnings.push(`The opening is ${opening.length} characters (about ${Math.round(opening.length / 14)} s). Keep it under ${OPENING_MAX_CHARS} characters (about 15 s).`);
  }
  return { opening: opening || text, trimmed, warnings };
}

/**
 * A bot reply that closes the call (a goodbye, and no question left for the
 * caller), after which the line can be hung up.
 */
export function isFinalGoodbye(reply: string | null | undefined): boolean {
  const t = String(reply ?? "").replace(/\s+/g, " ").trim();
  if (!t || /[?？]/.test(t)) return false;
  if (GOODBYE_RE.test(t)) return true;
  // Ends on a bare thank-you (busy, wrong-number and silence closes):
  // "Thank you." / "ठीक आहे, तेव्हा call करते. Thank you!"
  const last = sentences(t).pop() ?? "";
  return /^((ठीक\s*आहे|ok|okay|sorry)[, ]*)?(thank\s*you|धन्यवाद|थँक्यू|शुक्रिया)[.!। ]*$/i.test(last);
}
