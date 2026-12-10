# WhatsApp Travel Assistant Bot (Amiplore)

A production-ready WhatsApp bot that acts as a travel assistant, powered by Google's Gemini AI. Uses **Twilio WhatsApp Business API** for reliable, official message delivery.

## Features

- Travel assistance via WhatsApp messages
- Location sharing support for nearby recommendations
- Voice-note transcription via Gemini
- Per-user conversation memory (8-hour TTL) with MongoDB persistence
- Rate limiting, deduplication, and per-user serial reply queue
- Onboarding flow (dietary + budget) for new users
- Save/bookmark favourite places
- Emergency detection with country-specific numbers
- Admin dashboard at `/admin` with aggregated stats
- Health endpoint for monitoring
- Graceful shutdown handling

## Prerequisites

- Node.js 20+
- MongoDB (Atlas or self-hosted)
- Google Gemini API key
- Twilio account with WhatsApp enabled (Sandbox for testing, approved Business Sender for production)

## Twilio setup

### 1. Sandbox (fastest path to test)

1. Sign up at [twilio.com](https://www.twilio.com) → grab **Account SID** and **Auth Token** from the console
2. Go to **Messaging → Try it out → Send a WhatsApp message**
3. Follow the instructions to join the sandbox (send `join <sandbox-code>` from your phone to `+1 415 523 8886`)
4. Sandbox `From` number is `whatsapp:+14155238886`

### 2. Configure the webhook

In the Twilio console → **Messaging → Try it out → Sandbox settings** (or your WhatsApp Sender settings for production):

- **When a message comes in:** `https://<your-public-host>/webhook` — method `POST`
- **Status callback URL:** leave blank (we don't use delivery receipts)

For local dev, expose your machine with [ngrok](https://ngrok.com):

```bash
ngrok http 3000
# Copy the https URL, append /webhook, paste into Twilio sandbox settings
```

### 3. Production (WhatsApp Business Sender)

For production, you need a Meta-approved WhatsApp Business Sender through Twilio. This requires:

- Verified Facebook Business Manager account
- Approved WhatsApp display name
- ~1-2 weeks approval time

Once approved, replace `TWILIO_WHATSAPP_FROM` with your approved sender number.

## Local Development

```bash
git clone <your-repo>
cd TravelBot
npm install
cp .env .env.local  # fill in real values
npm start
```

Env vars required:

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GEMINI_API_KEY` | Yes | - | Google Gemini API key |
| `MONGODB_URI` | Yes | - | MongoDB connection string |
| `TWILIO_ACCOUNT_SID` | Yes | - | Twilio Account SID |
| `TWILIO_AUTH_TOKEN` | Yes | - | Twilio Auth Token |
| `TWILIO_WHATSAPP_FROM` | Yes | - | e.g. `whatsapp:+14155238886` (sandbox) |
| `WEBHOOK_BASE_URL` | No | derived from `X-Forwarded-*` | Explicit public URL for signature validation |
| `VALIDATE_TWILIO_SIGNATURE` | No | `true` | Set `false` only for local debugging |
| `GEMINI_MODEL` | No | `gemini-2.5-flash` | Gemini model to use |
| `AI_CONCURRENCY` | No | `3` | Max parallel Gemini calls |
| `USER_COOLDOWN_MS` | No | `2000` | Reply cooldown per user |
| `DAILY_MSG_LIMIT` | No | `50` | Messages per user per day |
| `PORT` | No | `3000` | HTTP server port |
| `SENTRY_DSN` | No | - | Sentry error monitoring |

## Deployment (Railway / Render / Fly)

1. Push repo to GitHub
2. Create service, mount the Dockerfile (auto-detected)
3. Add all env vars from the table above
4. Deploy → grab the public HTTPS URL
5. In Twilio sandbox/sender settings, set webhook URL to `https://<your-host>/webhook`
6. Send a WhatsApp message to your Twilio number — should reply within a few seconds

Verify:

```bash
curl https://<your-host>/health
```

Expected:

```json
{
  "status": "ok",
  "ready": true,
  "uptimeSeconds": 123,
  "stats": { "activeSessions": 0, "registeredUsers": 5, "dedupeEntries": 0, "aiQueue": {...} }
}
```

## Architecture

```
src/
├── index.js              # Twilio webhook handler, Express server, message routing
├── admin.html            # Admin dashboard UI
├── ai/
│   └── gemini.js         # Gemini AI integration (transport-agnostic)
└── util/
    ├── logger.js         # Structured JSON logging
    ├── ttlMap.js         # TTL Map for session memory + cooldowns
    ├── dedupe.js         # Message dedup by MessageSid
    ├── database.js       # MongoDB connection
    ├── mongoUserStore.js # Persistent user registry
    ├── geocoding.js      # BigDataCloud + Nominatim reverse geocoding
    ├── weather.js        # Open-Meteo weather
    ├── cityExtractor.js  # City-name detection
    ├── cityTimezone.js   # City → timezone
    ├── optionParser.js   # Extract numbered options from bot replies
    └── patterns.js       # Intent detection, preferences, quick actions
```

## Message flow

1. **Twilio POST** → `/webhook` with form-encoded params (From, Body, MessageSid, etc.)
2. **Signature validation** — reject if `X-Twilio-Signature` doesn't match
3. **Respond 200 immediately** with empty TwiML so Twilio doesn't retry
4. **Dedup** the MessageSid against a 10-minute TTL cache
5. **Serial queue** per user — new messages chain behind prior in-flight work
6. **Cooldown** enforced (2 s per user by default)
7. **Route by type** — text, location (Lat/Long), voice (MediaUrl0 with `audio/*`)
8. **Handle** — intent detection, onboarding, quick actions, Gemini call
9. **Send reply** via `twilioClient.messages.create()`
10. **Persist** user context to MongoDB

## Supported message types

| Type | Handling |
|------|----------|
| Text | Full assistant flow (intent detection + Gemini) |
| Location | Reverse geocode + weather + welcome-back or context-aware reply |
| Voice note | Downloaded from Twilio, transcribed by Gemini, then handled as text |
| Image | Polite "not supported" reply |
| Video / Document | Polite "not supported" reply |

## Operational notes

### Twilio 24-hour session window

WhatsApp only allows free-form messages within 24 hours of the user's last message. If you need to message a user outside that window, you must use a Meta-approved template. The bot is inbound-only, so this rarely applies — but a delayed reply (bot down for >24h) will fail with error `63016`. Solution: reply within the window or add a template flow.

### Cost

Twilio charges per message segment plus Meta conversation fees. Rough estimate:
- India: ~$0.005 per user-initiated message, ~$0.03 per bot-initiated conversation
- Sandbox is free but limited to opted-in numbers

### Security

- All webhooks are signature-validated using `X-Twilio-Signature`
- Set `WEBHOOK_BASE_URL` explicitly if behind a reverse proxy that mangles `Host`
- `.env` and MongoDB creds should never be committed

## Troubleshooting

### "Missing Twilio env vars" on startup

Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_WHATSAPP_FROM` in your environment.

### 403 Forbidden on `/webhook`

- Signature validation is rejecting the request
- Confirm `WEBHOOK_BASE_URL` matches exactly what Twilio hit (including protocol and any port)
- Or temporarily set `VALIDATE_TWILIO_SIGNATURE=false` to isolate the issue

### Twilio error 63016 in logs

- Reply is outside the 24-hour session window
- User needs to send a new message first (or use an approved template)

### Twilio error 63003

- `TWILIO_WHATSAPP_FROM` doesn't match your Twilio sender
- For sandbox use `whatsapp:+14155238886`

### Slow replies

- Check `/health` → `aiQueue` — if `pending` is high, bump `AI_CONCURRENCY`
- Check Gemini quota
- Twilio itself is fast (< 500 ms) — latency is usually Gemini

## License

MIT
