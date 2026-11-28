# Prompt for the SaaS team: campaign script UI (optional fields)

Copy everything below the line and give it to the SaaS developer (or their AI assistant).

---

Update the Vodafone campaign create form (the screen that calls the Convixx engine `POST /vodafone/campaigns`) so the
script fields are optional and the user can't paste a whole call script into the opening again.

## Why

The engine now plays only the **opening line** of a campaign. The rest of the call (pitch, questions, answers and
the goodbye) comes from the **agent prompt**, step by step, from the customer's replies. On 2026-11-28 a full script
(opening + pitch + price + "Thank you, have a nice day") was pasted into the script field. The bot read it as one
30 to 40 second monologue that ended with a goodbye, and the customer hung up two seconds later.

## Engine API (already live)

1. `POST /vodafone/campaigns` (header `x-api-key`):
   - `script_text` is now **optional**. Empty or left out: the agent's greeting is played.
   - `language_code` is now **optional**. Left out: the account's default language (it used to be `en-IN`).
   - Only `name` is required. `phone_numbers` is needed to start dialing.
   - The `201` response now has:
     ```json
     "script_check": {
       "played_opening": "the exact text the bot will say first",
       "uses_agent_greeting": false,
       "trimmed": false,
       "warnings": ["..."]
     }
     ```
2. `POST /vodafone/campaigns/script-check` (header `x-api-key`), body `{ "script_text": "..." }`, returns
   `{ "played_opening", "uses_agent_greeting", "trimmed", "warnings": [] }`. No campaign is created. Use it for a
   live check while the user types.

## Form changes

Add this note above the script fields, in a light info box:

> **If you added the script in the agent prompt, ignore these fields.** The agent prompt already tells the bot what
> to say and how to end the call.

| Field | Label | Required? | Helper text under the field |
|---|---|---|---|
| Campaign name | Campaign name | **Required** | Shown in reports. Vodafone shortens it to 50 characters. |
| Numbers | Numbers to call | **Required to start** | One per line, or upload a file. You can add more later. |
| Opening (`script_text`) | Opening line **(optional)** | Optional | Only the first thing the bot says when the customer picks up: 1 or 2 short sentences that **end with a question**, e.g. "नमस्कार, मी JND Construction कडून बोलतेय… एक मिनिट बोलू शकते का?". Don't paste the pitch or the goodbye here. **If you added the script in the agent prompt, ignore this field** (the agent's greeting is played). |
| Body / pitch | Body **(optional, not needed)** | Optional | Leave empty: the agent prompt handles the conversation step by step. **If you added the script in the agent prompt, ignore this field.** |
| Closing | Closing **(optional, not needed)** | Optional | Leave empty: the agent prompt ends the call ("anything else?", then the goodbye) and the call hangs up by itself. **If you added the script in the agent prompt, ignore this field.** |
| Language (`language_code`) | Call language **(optional)** | Optional | Default: your account's language. **If the agent prompt sets the language, ignore this field.** |
| Agent (`agent_id`) | Agent **(optional)** | Optional | Default: the calling number's agent. Pick the agent whose prompt has the call script. |
| Calling number (`phone_number_id`) | Calling number **(optional)** | Optional | Default: your Vodafone number. |
| Window (`fromdate`, `todate`, `fromtime`, `totime`) | Dialing window **(optional)** | Optional | Default: today, 9 am to 9 pm. |
| Ringing and retries (`dial_timeout_seconds`, `retry_*`) | Ringing time and retries **(optional)** | Optional | Default: 15 s ringing, no retries. |

Behaviour:

1. **Send only the opening** as `script_text`. Never join opening + body + closing into `script_text`. Don't send
   Body or Closing to the API at all. If you keep those two fields, store them in the SaaS only, as notes, or hide
   them behind an "Advanced (not used by the bot)" toggle. Removing them is simplest.
2. **Opening empty** is valid: send no `script_text` (or `""`). Show "The bot will start with the agent's greeting."
3. **Live check:** while the user types in Opening line, call `POST /vodafone/campaigns/script-check`. Debounce by
   about 600 ms and only call it when the text is not empty. Show under the field:
   - "The bot will say: <played_opening>" in a quote box;
   - each entry of `warnings` as a yellow warning line;
   - if `trimmed` is true: "Only the part above is played. Put the rest in the agent prompt."
4. **Warnings never block saving.** The user can still create the campaign. The engine trims the opening anyway.
5. **Character counter** on Opening line: show "<n> / 250", and turn it amber over 250 characters (about 15 s of speech).
6. **After create:** if the `201` response has `script_check.warnings`, show them once in the success toast or on
   the campaign page, together with `played_opening`.
7. **Language:** leave the dropdown empty by default and offer "Account default" as the first option. Send
   `language_code` only when the user picks one.
8. **Campaign list and detail page:** show the opening as "Opening line", or "Agent greeting" when it's empty.
   Show lead status `failed` as **"Not connected"**: these leads were dialed but never answered.

## Warnings the engine can return (show them as they come; don't translate the logic)

- The script contains a goodbye line: it isn't played, because a goodbye in the opening makes the customer hang up.
  Put closing lines in the agent prompt.
- The opening doesn't end with a question. End it with one so the customer answers it.
- Only the text up to the first question is played; the rest is skipped. Put the pitch and the closing lines in the
  agent prompt.
- The opening is longer than 250 characters (about 15 s). Keep it shorter.

## Done when

- A campaign can be created with only a name and numbers.
- Pasting "Opening? Pitch. Thank you, have a nice day!" shows the warnings and "The bot will say: Opening?", and it
  still saves.
- No request sends Body or Closing text, and `script_text` never holds more than the opening.
- A failed lead shows as "Not connected".
