# Wisteria outbound calls: call-flow study (2026-11-28 evening)

Tenant `9c6aa450…` (Wisteria, JND Construction). Code on production: `002381b` (main model as `1cb1731`, plus the
background backup CRM save). New Marathi agent prompt and Marathi-only languages were applied at 18:02.

## Calls studied

| Time (IST) | Campaign | Lead | Length | What happened |
|---|---|---|---|---|
| 18:05 | testing Kunal | …0220 | 4 min 51 s | Visit booked for tomorrow 5 pm, then a "Hello" loop after the goodbye; CRM outcome ended as **Not interested** |
| 18:47 | Testing all | …9427 | 2 min 10 s | Wanted a 9 pm visit; bot pushed 3 pm, then turned the visit into a callback |
| 19:09 | Testing all | …4936 | 32 s | **Hung up right after the script**, never spoke |
| (dialed) | both | …2005, …4466 | none | VI: "not connected" (no answer or busy); our DB still shows `pending` |

Numbers and routing now work on every call: VI sends `cli` (the lead) and `campaign_id` (VI ref id) and each call
matched its campaign.

## Why it happened

**1. The whole script was pasted into the campaign script field (main cause).**
Both campaigns play opening + pitch (+ price) + **"Thank you, तुमचा दिवस छान जावो!"** as one 30 to 40 s monologue.
- 19:09: the script ended at 30 s with a goodbye, the customer hung up at 32 s. The goodbye told them the call was over.
- 18:47: the first reply was "तुम्ही हे कशाबद्दल प्रमोट करताय?" ("what are you promoting?"): too much at once, nothing landed.
- 18:05: pitch and price were already spoken, so the bot skipped them and asked two questions in one turn (name and day/time).

**2. The bot cannot hang up.**
After its goodbye (18:09:22) the line stays open. The customer said "हॅलो", the prompt's opening re-intro rule fired
("हॅलो, मी JND Construction कडून बोलतेय…"), then "तुमचं नाव सांगा" got the same re-intro twice (the prompt gives the bot no
name). VI supports an `exit` event and `buildExitFrame()` exists in `services/vodafone-adapter.ts`, but nothing sends it.

**3. The backup CRM save overwrote a good result.**
At the end of the loop the customer said "नाही, ठीक आहे, थँक्यू, कॉल कट केला तरी चालेल" ("no, it's fine, thanks, you can cut
the call"). The backup set `call_outcome: Not interested` over "Interested - visit booked", so a lead with a visit tomorrow
at 5 pm now looks lost. Also: `notes` and `questions_for_sales` are replaced each turn (only the last line survives), and
one filler value got through (`visit_plan: "Customer asked how to visit"`).

**4. The prompt has no visit hours, so the bot invented a rule.**
18:47: "उद्या रात्री नऊ वाजता चालेल का?" got "रात्री नऊ वाजता … थोडं उशीर होईल" ("9 pm is a bit late") and an offer of 3 pm. The
customer can only come after office hours, so the bot switched to a sales callback and the visit was never booked.

**5. Unverified facts.**
"क्रोमा शोरूमजवळच आहे" (it's near the Croma showroom), "D-Mart आणि McDonald's पण जवळ आहेत" (D-Mart and McDonald's are
nearby too) and "फार वेळ लागणार नाही" (it won't take long) are not in the prompt facts (check the knowledge base). Places and
travel times should go to the sales executive.

**6. Not-connected leads stay `pending`.** VI reports them as not connected, but we never update the lead row.

## How to fix (in order)

| # | Fix | Where | Effort |
|---|---|---|---|
| 1 | Campaign script = **opening line only** (≈8 s, ends with "एक मिनिट बोलू शकते का?"). Body and close come from the agent prompt. Fix the two running campaigns now. | SaaS campaign form / DB | 2 min |
| 2 | Validate the script on campaign create: warn if over ~250 characters, if it does not end with a question, or if it contains a goodbye ("Thank you", "दिवस छान जावो"). | `routes/vodafone-campaigns.ts` + SaaS form | Small |
| 3 | **Auto hang-up**: when the bot's reply is a final goodbye, send VI `exit` after its audio mark comes back (then the patch webhook answers `callstatus: 0`). Test on a real call first. | `routes/vodafone-voicebot.ts` | Medium |
| 4 | Prompt: re-intro **only** before the conversation starts; after a goodbye, "हॅलो" gets "हो, बोला. अजून काही मदत करू शकते का?". Give the bot a name to answer "तुमचं नाव काय?". | Agent prompt | 5 min |
| 5 | Backup save: never replace a positive outcome (visit booked, callback, brochure) with Not interested on a polite goodbye, only on an explicit refusal or cancellation. Append `notes` and `questions_for_sales` instead of replacing them. | `services/crm-tools/toolset.ts` | Small |
| 6 | Prompt: add the site visit hours (ask JND). If a requested time is outside them, accept it and say the executive will confirm; never turn a visit into a callback unless the customer asks. | Agent prompt | 5 min |
| 7 | Prompt: nearby places, distances and travel times not in the facts or the knowledge base go to the escalation line. | Agent prompt | 2 min |
| 8 | Mark leads as `not_connected` from the VI campaign status (or retry them). | `routes/vodafone-campaigns.ts` | Small |

Fixes 1, 4, 6 and 7 are text only (no code, no deploy). Fix 3 is the one that stops the "Hello" loop for good.
