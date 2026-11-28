# Wisteria outbound call script (Marathi, female voice)

JND Construction, Wisteria Wing B, Katraj-Mumbai Bypass, Pune. Agent "Wisteria Outbound",
tenant `9c6aa450-ba0a-467b-af92-1d67f465d3ee`. Updated 2026-11-28 (conversational version, same pattern as the
UCB / Benetton calls). The full agent prompt in use: [`wisteria/agent_prompt_marathi_2026-11-28.txt`](wisteria/agent_prompt_marathi_2026-11-28.txt).

**Goal of every call:** a site visit; if not, a callback from the sales executive.

## Where each part lives

| Part | Where | Needed in the SaaS campaign form? |
|---|---|---|
| Opening | Agent greeting (and, optionally, the campaign's opening line) | Optional: empty plays the agent greeting |
| Body | Agent prompt (call flow, one step per customer reply) | No: leave empty |
| Close | Agent prompt (anything-else check, then goodbye; the call hangs up by itself) | No: leave empty |

## How the call sounds

A conversation, not a reading: one short line and one question per turn, information given bit by bit, at most two
selling points unless the customer asks. Female forms only (बोलतेय, करते, पाठवते). Numbers in words.

## Flow

**1. Opening** (played when the call connects)

> नमस्कार, मी JND Construction कडून बोलतेय. कात्रज बायपासवरच्या आमच्या Wisteria project बद्दल सांगायचं होतं. एक मिनिट बोलू शकते का?

**2. One question**

> छान! तुम्ही सध्या पुण्यात घर बघताय का?

**3. Paths** (one line per turn)

| Customer | Bot |
|---|---|
| Looking for a home | "मस्त! आमच्याकडे कात्रज बायपासवर थ्री बीएचके flats आहेत, study room सोबत. तुम्ही थ्री बीएचके बघताय का?" then one selling point and "एकदा site बघायला यायला आवडेल का?" |
| Asks price | "Price एक कोटी चाळीस लाख आहे, आणि negotiation ला scope आहे. Site वर sales manager best price सांगतील. एकदा visit करायला आवडेल का?" |
| Wants one or two बीएचके | "सध्या फक्त थ्री बीएचके available आहे, पण तो spacious आहे, study room सोबत. एकदा बघायला आवडेल का?" |
| Shop / investment | "आमच्याकडे main road वर एकोणीस shops पण आहेत… तुम्ही business साठी बघताय की investment साठी?" |
| Too expensive | "Price negotiable आहे… या weekend ला visit करायला जमेल का?" |
| Not now / thinking | "काही हरकत नाही. Brochure आणि floor plan WhatsApp वर पाठवू का?" then "दोन दिवसांनी परत call केला तर चालेल का?" |
| Busy | "काही हरकत नाही. परत call करायला कधी सोयीचं होईल?" then goodbye |
| Not interested / don't call | Sorry line, then goodbye (no "anything else") |

**4. Book the visit** (one question per turn): day, then time (any time is accepted), then the name once, then
"छान, तुमची site visit <दिवस आणि वेळ> ला ठरली आहे. आमचे executive आधी call करून location पाठवतील."

**5. Close**

1. "अजून काही मदत करू शकते का?" (once; a question gets a one-line answer and one more "अजून काही?").
2. After "नाही / बस / thank you": the goodbye, and nothing after it (the call hangs up by itself):
   - visit booked: "Thank you! आम्ही तुमची वाट पाहू. तुमचा दिवस छान जावो!"
   - otherwise: "Thank you, तुमचा दिवस छान जावो!"
3. No "anything else" for busy, not interested, don't call, wrong number, silence or an angry customer.
4. A "हॅलो" after the conversation started: "हो, बोला. अजून काही मदत करू शकते का?" (never a second introduction).

## Tested (simulated, gpt-4.1-mini, 2026-11-28)

- Visit: opening, "घर बघताय का?", 3 BHK, price, visit, day, a 9 pm time accepted, name, confirmation,
  anything else, goodbye (auto hang-up).
- Busy: asked for a callback time.
- Not now: brochure on WhatsApp, callback in two days, anything else, goodbye (auto hang-up).
