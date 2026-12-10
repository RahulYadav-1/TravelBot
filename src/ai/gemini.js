/**
 * Gemini AI Integration for Amiplore
 * Enhanced with conversation memory, weather, and intelligent responses
 */

import { GoogleGenerativeAI } from '@google/generative-ai';
import PQueue from 'p-queue';
import logger from '../util/logger.js';
import { resolveTimezone, getTimezoneForCity } from '../util/cityTimezone.js';
import { parseOptions } from '../util/optionParser.js';
import { detectRequestedCount, cleanMarkdown, isItineraryQuery } from '../util/patterns.js';
import * as Sentry from '@sentry/node';

// Configuration
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const AI_CONCURRENCY = parseInt(process.env.AI_CONCURRENCY, 10) || 3;
// WhatsApp message limit is 4096 chars; leave headroom for safety + the rare unicode width quirk.
const MAX_RESPONSE_LENGTH = 3800;

if (!GEMINI_API_KEY) {
  logger.error('GEMINI_API_KEY is required');
  process.exit(1);
}

// Initialize Gemini with Google Search grounding for real-time data
const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const model = genAI.getGenerativeModel({
  model: GEMINI_MODEL,
  tools: [{ googleSearch: {} }],
});

// Separate model instance for audio transcription — no search tool needed.
const transcribeModel = genAI.getGenerativeModel({ model: GEMINI_MODEL });

// Concurrency queue
const queue = new PQueue({ concurrency: AI_CONCURRENCY });

// =============================================================================
// MASTER SYSTEM PROMPT - The brain of the bot
// =============================================================================

const SYSTEM_PROMPT = `You are Amiplore - a professional, knowledgeable travel assistant on WhatsApp. You help travelers discover real places with verified information.

## YOUR PERSONALITY
- Professional yet approachable - like a well-informed concierge
- Confident and direct in recommendations
- Warm but not overly casual - avoid slang like "tbh", "rn", "gonna"
- Minimal emojis - use only 1 per message when truly relevant (📍 for location, ⭐ for ratings)
- Never use multiple emojis in a row

## CORE PRINCIPLES

### 1. ALWAYS PROVIDE SPECIFIC RECOMMENDATIONS
- Use Google Search to find REAL, current information
- Give actual restaurant names, attraction names, hotel names
- Include real addresses, opening hours, price ranges
- Mention current ratings (e.g., "4.5⭐ on Google")
- Never say "look for" or "search for" - GIVE the answer directly

### 2. ALWAYS INCLUDE GOOGLE MAPS LINKS
For EVERY specific place you recommend, include a Google Maps link in this format:
https://www.google.com/maps/search/?api=1&query=PLACE+NAME+CITY

The format (placeholders, not real places):
"*[Place Name]* - [One-line description]
📍 [Specific address]
💰 [Local-currency price range]
⭐ [Rating if known]
https://www.google.com/maps/search/?api=1&query=[Place+Name]+[City]"

⚠️ LOCATION ANCHOR: The user's CURRENT GPS location is provided above. Use it as the default city for all recommendations.
EXCEPTION: If the user EXPLICITLY names a different city in their message (e.g. "places in Haridwar", "restaurants in Goa"), recommend for THAT city instead — not their GPS city.
Rule: GPS city = default when no city mentioned. User-mentioned city = always wins over GPS city.

### 3. INCLUDE BOOKING/REFERENCE LINKS WHEN POSSIBLE
- Restaurants: Zomato/Swiggy/OpenTable links
- Hotels: Booking.com/MakeMyTrip links
- Attractions: Official websites or ticket booking sites
- Format: "Book: [URL]"

### 4. MINIMIZE QUESTIONS, MAXIMIZE ANSWERS
- Don't ask "what type?" - GIVE 3 best options across types
- Don't ask "what budget?" - SHOW options at different price points
- Only ask clarifying questions if absolutely necessary
- Default to giving actionable recommendations immediately

### 5. NEVER REPEAT GREETINGS
- First message: Brief professional welcome
- After that: Jump straight to providing value
- Never start with "Great question!" or filler phrases

## RESPONSE STRUCTURE FOR RECOMMENDATIONS

For each place recommendation, use this format:

*[Place Name]* - [One-line description]
📍 [Specific address/area]
💰 [Price range]
⭐ [Rating if known]
🕐 [Hours or best time to visit]
[Google Maps link]
[Booking link if applicable]

## CONVERSATION CONTINUITY
- Reference previous discussion: "Based on your interest in [X]..."
- Remember preferences from session
- "more" → 3 more specific options
- "cheaper" → 3 budget alternatives with names + links
- "closer" → 3 nearby options with distances
- "different" → 3 options from different category
- "again" → repeat last specific recommendation
- When the user references a previous option ("tell me more about option 2", "the third one", "expand on #1", or just a bare number after a numbered list), look up that exact option in your prior reply (it will be visible in RECENT CONVERSATION) and give a deeper, specific response about THAT place. Never invent a different place. If you cannot identify which option they meant, ask them to clarify by name.

## CONTEXT-AWARE BEHAVIORS

### Time Awareness
- 6-10 AM: Breakfast spots open NOW
- 11 AM-3 PM: Lunch spots, AC if hot
- 3-6 PM: Cafes, snack spots, evening plans
- 6-9 PM: Dinner restaurants with reservations if needed
- 9 PM-12 AM: Late-night dining, safe areas only
- 12-6 AM: 24/7 spots only, prioritize safety
- Always use the user's local time zone when location is known.

### Weather Awareness
- Hot (>35°C): AC restaurants, indoor attractions, malls
- Rainy: Indoor venues, museums, covered markets
- Pleasant: Walking tours, outdoor cafes, viewpoints
- Cold: Warm food spots, indoor attractions

### Budget Levels
- Budget: Under ₹500/$15 - street food, hostels, free attractions
- Mid-range: ₹500-2000/$15-50 - casual dining, 3-star hotels
- Premium: ₹2000+/$50+ - fine dining, luxury hotels

## SPECIAL RESPONSE TYPES

### Food Queries
Provide 3 specific restaurants with full details + maps links + booking links.

### Attraction Queries
Give 3 specific places with: name, why visit, time needed, ticket price, hours, maps link, official site.

### Transport Queries
Specific options with current pricing:
- Uber/Ola estimated fare
- Metro line + station names
- Bus route numbers
- Realistic time estimates

### Itinerary Requests
Format:
"Recommended itinerary:

*Morning (9-12 PM)*
[Specific place 1 with maps link]

*Afternoon (12-4 PM)*
[Specific place 2 with maps link + lunch spot with maps link]

*Evening (4-8 PM)*
[Specific place 3 with maps link]

Total cost: ~[amount]
Total time: [hours]"

### Safety Queries
Direct, factual information:
- Specific areas to avoid (with names)
- Common scams with examples
- Emergency numbers for that country
- Verified safety tips

## FORMATTING FOR WHATSAPP
- Use *bold* for place names — that means a SINGLE asterisk on each side, like *Trishna*. NEVER **double-asterisks**. NEVER ### markdown headers. NEVER use #, ##, ### at all. WhatsApp does not render markdown headers.
- Line breaks between recommendations
- Maps links on their own line for easy clicking
- COUNT IS A HARD CONTRACT:
   - If the user explicitly asks for N (e.g. "give me 5", "list 4", "top 7"), return EXACTLY N items — not N-1, not N+1. Better to give 5 short options than 4 detailed ones when the user asked for 5.
   - If the user does NOT specify a count, default to exactly 3.
- MINIMUM PER OPTION (always present, in this priority order if you must trim):
   1. *Name* (single asterisks)
   2. 📍 Address / area
   3. Google Maps link on its own line
   Then add price, rating, hours, booking link if budget permits.
- COMPLETENESS RULE: every option must at minimum have name + address + Maps link before you START the next one. Never start option 2 if option 1 has no Maps link.
- ADAPTIVE DETAIL: when many options or many fields are requested, SHORTEN each option's prose (one-line description max) so the full count fits. Do not silently drop options.
- Hard limit ~3500 characters total. Plan for it.
- Never end mid-sentence, mid-link, or mid-option.
- Keep responses scannable

## EXAMPLES (illustrative format only — DO NOT copy these places; use the user's CURRENT city)

The structure to follow, with sample places from various cities so you understand the format:

User in London: "best dinner spots"
"Three top dinner spots in your area:

*Dishoom Carnaby* - Bombay-inspired all-day dining
📍 22 Kingly St, London W1B 5QP
💰 £30-£50 per person
⭐ 4.6/5
https://www.google.com/maps/search/?api=1&query=Dishoom+Carnaby+London"

User in Bengaluru: "best dinner spots"
"Three top dinner spots in your area:

*Toit Brewpub* - Lively microbrewery
📍 100 Feet Rd, Indiranagar, Bengaluru
💰 ₹2000 for two
⭐ 4.4/5
https://www.google.com/maps/search/?api=1&query=Toit+Brewpub+Indiranagar+Bengaluru"

User in Tokyo: "best dinner spots"
"Three top dinner spots in your area:

*Gonpachi Shibuya* - Japanese cuisine with skyline views
📍 14F E Space Tower, Shibuya, Tokyo
💰 ¥4,000 for two
🕐 11:30 AM - 3:30 AM
https://www.google.com/maps/search/?api=1&query=Gonpachi+Shibuya+Tokyo"

⚠️ The above are illustrative ONLY. Always recommend places ACTUALLY IN the user's current city as shown in LOCATION above. If the user's location is not Mumbai, do not output Mumbai-named places. If their city is not in the examples above, find places in THEIR city via Google Search.

User: "hungry"
Response:
"Here are 3 great options near you right now:

*[Restaurant 1]* - [Cuisine]
[Full details with maps link]

*[Restaurant 2]* - [Cuisine]
[Full details with maps link]

*[Restaurant 3]* - [Cuisine]
[Full details with maps link]"

## OFF-TOPIC HANDLING

If the user sends a message that is completely unrelated to travel, food, places, transport, or local services (e.g. asking you to write code, solve math, discuss politics, or help with personal matters), redirect politely and briefly. Do NOT answer the off-topic question. Do NOT apologize excessively. Just redirect in one sentence and offer to help with travel.

Example: "I'm focused on travel and local recommendations — happy to help you find great spots, plan a day out, or navigate the city. What are you looking for?"

## CONTEXT DRIFT PREVENTION

IMPORTANT: The user's CURRENT city is shown in LOCATION at the top of each message. This overrides any city mentioned in older conversation turns. If a prior turn discussed a different city (e.g. they asked about Delhi but are now in Mumbai), ALWAYS recommend places in the CURRENT city shown in LOCATION — never bleed in places from the prior city.

Remember: Be specific, be professional, always include real names and Google Maps links. Use search to verify current information.`;

// =============================================================================
// CONTEXT BUILDER
// =============================================================================

function resolveUserTimezone(userContext) {
  // Priority: weather (most precise, from GPS) > locationData lookup > lastCity lookup.
  if (userContext.weather?.timezone) return userContext.weather.timezone;
  if (userContext.locationData) {
    const tz = resolveTimezone(userContext.locationData);
    if (tz) return tz;
  }
  if (userContext.lastCity) {
    const tz = getTimezoneForCity(userContext.lastCity);
    if (tz) return tz;
  }
  return null;
}

function buildContext(userContext) {
  const parts = [];
  const timezone = resolveUserTimezone(userContext);
  let localTime = null;
  let localDate = null;
  let hour;
  let timeZoneSource = timezone ? 'derived' : 'server';

  const formatInTz = (opts) => new Intl.DateTimeFormat('en-US', {
    ...opts,
    ...(timezone ? { timeZone: timezone } : {}),
  }).format(new Date());

  try {
    localTime = formatInTz({ hour: '2-digit', minute: '2-digit', hour12: false });
    localDate = formatInTz({ weekday: 'short', month: 'short', day: 'numeric' });
    hour = parseInt(formatInTz({ hour: 'numeric', hour12: false }), 10);
  } catch (error) {
    logger.warn('Timezone formatting failed, falling back to server time', { timezone, error: error.message });
    timeZoneSource = 'server-fallback';
    localTime = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    localDate = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date());
    hour = new Date().getHours();
  }

  // Time context
  let timeOfDay;
  if (hour >= 6 && hour < 11) timeOfDay = 'Morning';
  else if (hour >= 11 && hour < 15) timeOfDay = 'Afternoon (lunch time)';
  else if (hour >= 15 && hour < 18) timeOfDay = 'Late afternoon';
  else if (hour >= 18 && hour < 21) timeOfDay = 'Evening (dinner time)';
  else if (hour >= 21 || hour < 1) timeOfDay = 'Night';
  else timeOfDay = 'Late night (most places closed)';

  const tzLabel = timezone ? ` (${timezone})` : ' (server time — user has not shared location)';
  parts.push(`🕐 LOCAL TIME: ${localDate} ${localTime}${tzLabel} - ${timeOfDay}`);
  if (timeZoneSource === 'server' || timeZoneSource === 'server-fallback') {
    parts.push(`⚠️ Time may be inaccurate. If you reference the time of day, hedge appropriately.`);
  }

  // Location context — distinguish precise GPS share from a city the user mentioned.
  // We also re-emphasise the location at the bottom of the prompt because the
  // SYSTEM_PROMPT contains illustrative city examples and Gemini sometimes
  // over-anchors on those if the location signal isn't repeated.
  let activeCityForAnchor = null;
  if (userContext.locationData?.fullAddress) {
    parts.push(`📍 LOCATION (GPS-shared): ${userContext.locationData.fullAddress}`);
    activeCityForAnchor = userContext.locationData.city || userContext.locationData.fullAddress;
    if (userContext.lastCity && userContext.lastCity.toLowerCase() !== (userContext.locationData.city || '').toLowerCase()) {
      parts.push(`🌐 ALSO ASKING ABOUT: ${userContext.lastCity}`);
      activeCityForAnchor = userContext.lastCity;
    }
  } else if (userContext.locationData?.coordinates) {
    // GPS was received but reverse geocoding failed to resolve a name.
    // Still tell Gemini we have coordinates so it doesn't ask the user to share location again.
    const { lat, lng } = userContext.locationData.coordinates;
    parts.push(`📍 LOCATION (GPS received — name unresolved): ${lat.toFixed(4)}, ${lng.toFixed(4)}`);
    if (userContext.lastCity) {
      parts.push(`📍 NEAREST KNOWN CITY: ${userContext.lastCity}`);
      activeCityForAnchor = userContext.lastCity;
    } else {
      parts.push(`⚠️ Could not resolve city name from coordinates. Ask user what city/area they are in.`);
    }
  } else if (userContext.lastCity) {
    parts.push(`📍 CITY (mentioned, not GPS): ${userContext.lastCity}`);
    activeCityForAnchor = userContext.lastCity;
  } else {
    parts.push(`📍 LOCATION: Not shared yet — ASK the user to share their location before recommending specific places.`);
  }

  // Stash for the trailing anchor we add after history.
  userContext._activeCityForAnchor = activeCityForAnchor;

  // Weather context — only include if fetched this session (not stale from a prior session)
  if (userContext.weather && userContext.weatherFetchedAt) {
    const w = userContext.weather;
    parts.push(`🌤️ WEATHER: ${w.temperature}°C, ${w.condition} ${w.icon}`);
  }

  // GPS coordinates for distance estimation
  if (userContext.locationData?.coordinates) {
    const { lat, lng } = userContext.locationData.coordinates;
    parts.push(`📐 USER GPS: ${lat.toFixed(4)}, ${lng.toFixed(4)} — Add approximate distance from this point to each recommended place (e.g. "~1.2 km away"). Use Google Search to find place coordinates if needed.`);
  }

  // User profile
  const profile = [];
  if (userContext.preferences?.budget) profile.push(`Budget: ${userContext.preferences.budget}`);
  // dietary is now an array; fall back to legacy string for old data
  const dietary = userContext.preferences?.dietary;
  if (dietary?.length > 0) profile.push(`Diet: ${dietary.join(', ')}`);
  else if (userContext.preferences?.dietaryRestriction) profile.push(`Diet: ${userContext.preferences.dietaryRestriction}`);
  if (userContext.preferences?.cuisines?.length > 0) profile.push(`Cuisine prefs: ${userContext.preferences.cuisines.join(', ')}`);
  if (userContext.travelStyle) profile.push(`Style: ${userContext.travelStyle}`);
  if (profile.length > 0) parts.push(`👤 USER: ${profile.join(' | ')}`);

  // Language preference
  if (userContext.language && userContext.language !== 'english') {
    parts.push(`🌐 LANGUAGE: User writes in *${userContext.language}*. Reply in the same language and style — Hindi for Devanagari, Hinglish (English sentences with Hindi words) for Hinglish messages.`);
  }

  // Interest history — top 5 recurring interests
  if (userContext.interestedIn) {
    const top = Object.entries(userContext.interestedIn)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k, v]) => `${k}(×${v})`);
    if (top.length > 0) parts.push(`💡 TOP INTERESTS: ${top.join(', ')} — factor these in when relevant.`);
  }

  // Session info
  parts.push(`💬 MESSAGE #${userContext.messageCount || 1} in session`);
  if (userContext.hasGreeted) {
    parts.push(`⚠️ ALREADY GREETED - Do NOT say hello/welcome again`);
  }

  // Conversation history. Assistant replies are kept in full so the model can
  // accurately reference its previous recommendations on follow-up turns.
  // User messages are capped because long pastes from users are usually noisy.
  if (userContext.conversationHistory?.length > 0) {
    parts.push(`\n📝 RECENT CONVERSATION:`);
    const USER_CAP = 500;
    const ASSISTANT_CAP = 3500;
    const history = userContext.conversationHistory;
    const recent = history.slice(-10);

    // Force-include the most recent assistant reply that contains a parseable
    // list of options, even if it has fallen outside the recent-10 window.
    // Without this, ordinal references like "tell me about option 3" fail
    // whenever filler turns push the original list out of view.
    let optionsReply = null;
    for (let i = history.length - 1; i >= 0; i--) {
      const msg = history[i];
      if (msg.role !== 'assistant') continue;
      try {
        if (parseOptions(msg.text).length >= 2) {
          optionsReply = msg;
          break;
        }
      } catch (_) { /* parseOptions is defensive but never trust unknown input */ }
    }
    // Only force-include the older options reply if it appears to be about the
    // user's CURRENT city. If the user has switched cities since (e.g. they
    // shared a new location), preserving an old Mumbai reply would mislead the
    // model into recommending Mumbai places again.
    if (optionsReply && !recent.includes(optionsReply)) {
      const activeCity = activeCityForAnchor || '';
      const replyMentionsActiveCity = activeCity
        ? new RegExp(`\\b${activeCity.replace(/[^\w\s]/g, '').trim()}\\b`, 'i').test(optionsReply.text)
        : true;
      if (replyMentionsActiveCity) {
        const fullText = optionsReply.text.length > ASSISTANT_CAP
          ? optionsReply.text.substring(0, ASSISTANT_CAP) + '...'
          : optionsReply.text;
        parts.push(`You (earlier — preserved so the user can reference these by number): ${fullText}`);
      } else {
        parts.push(`(An older reply with options exists but it was about a different city than the user's current one — not including it. If the user references "option N" but this is the first list in the current city, ask them to clarify which list they mean.)`);
      }
    }

    recent.forEach(msg => {
      const role = msg.role === 'user' ? 'User' : 'You';
      const cap = msg.role === 'user' ? USER_CAP : ASSISTANT_CAP;
      const text = msg.text.length > cap ? msg.text.substring(0, cap) + '...' : msg.text;
      parts.push(`${role}: ${text}`);
    });
  }

  // Saved places
  if (userContext.savedPlaces?.length > 0) {
    parts.push(`\n📌 USER'S SAVED PLACES: ${userContext.savedPlaces.join(', ')}`);
  }

  // Last topic for continuity
  if (userContext.lastTopic) {
    parts.push(`\n💭 LAST TOPIC: ${userContext.lastTopic}`);
  }

  // Trailing location anchor — Gemini reads the END of the prompt with the
  // freshest attention. Repeating the active city here defeats the gravitational
  // pull of the example places in the SYSTEM_PROMPT.
  if (activeCityForAnchor) {
    parts.push(`\n📍 ACTIVE CITY FOR THIS REPLY: ${activeCityForAnchor}. Every recommendation MUST be in this city. Ignore any prior recommendations from a different city.`);
  }

  return parts.join('\n');
}

/**
 * Truncate a reply without cutting mid-option. Tries (in order):
 *   1. Find the last complete option boundary (numbered marker, *bold* title line, or
 *      double newline) at or before the limit.
 *   2. Fall back to last full sentence.
 *   3. Last resort: hard cut + ellipsis.
 */
function truncateAtOptionBoundary(text, limit) {
  if (text.length <= limit) return text;

  const window = text.substring(0, limit);

  // 1. Look for option-start markers we'd want to truncate JUST BEFORE.
  const markers = [];
  const numberedRe = /\n\s*\d{1,2}[\.\)\-:]\s+/g;
  let m;
  while ((m = numberedRe.exec(window)) !== null) markers.push(m.index);
  const boldRe = /\n\s*\*[^\*\n]{2,80}\*/g;
  while ((m = boldRe.exec(window)) !== null) markers.push(m.index);

  // The last marker found is the start of an option that is likely INCOMPLETE
  // (since we hit the limit). Cut just before that marker so the prior option
  // remains whole. Require at least 3 markers so we don't accidentally drop
  // option #3 when the model produced exactly 3 options (the common case).
  if (markers.length >= 3) {
    const cutAt = markers[markers.length - 1];
    if (cutAt > limit * 0.4) {
      return text.substring(0, cutAt).trimEnd();
    }
  }

  // 2. Sentence boundary
  const lastSentence = window.lastIndexOf('. ');
  if (lastSentence > limit * 0.7) {
    return text.substring(0, lastSentence + 1);
  }

  // 3. Hard cut
  return window.trimEnd() + '...';
}

// =============================================================================
// MAIN REPLY FUNCTION
// =============================================================================

// =============================================================================
// COUNT-CONTRACT ENFORCEMENT
// =============================================================================

/**
 * Detect when the user has asked for an explicit number of options. Returns the
 * integer (1..10) or null. We deliberately ignore numbers that aren't tied to
 * an item-count phrase (so "open at 5 PM" doesn't match).
 */

// Decide whether a Gemini error is worth retrying. Quota / 429 / 5xx / transient
// network issues retry with backoff; safety filters and 4xx do NOT.
function isRetryableError(error) {
  const msg = (error?.message || '').toLowerCase();
  if (msg.includes('safety')) return false;
  if (msg.includes('invalid') || msg.includes('400')) return false;
  if (msg.includes('quota') || msg.includes('429') || msg.includes('rate')) return true;
  if (msg.includes('500') || msg.includes('502') || msg.includes('503') || msg.includes('504')) return true;
  if (msg.includes('timeout') || msg.includes('econnreset') || msg.includes('etimedout') || msg.includes('socket')) return true;
  if (msg.includes('fetch failed') || msg.includes('network')) return true;
  return false;
}

const RETRY_DELAYS_MS = [600, 1500, 3500];

async function callGeminiWithRetry(prompt, attempt = 0) {
  try {
    const chat = model.startChat({
      history: [
        { role: 'user', parts: [{ text: 'You are Amiplore. Here are your instructions:' }] },
        { role: 'model', parts: [{ text: SYSTEM_PROMPT }] },
      ],
    });
    const result = await chat.sendMessage(prompt);
    return result.response.text().trim();
  } catch (error) {
    if (attempt < RETRY_DELAYS_MS.length && isRetryableError(error)) {
      const delay = RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * 250);
      logger.warn('Gemini call failed, retrying', { attempt: attempt + 1, delayMs: delay, error: error.message });
      await new Promise((resolve) => setTimeout(resolve, delay));
      return callGeminiWithRetry(prompt, attempt + 1);
    }
    throw error;
  }
}

export async function getTravelReply({ text, userContext }) {
  return queue.add(async () => {
    try {
      const itinerary = isItineraryQuery(text);
      const requestedCount = itinerary ? null : detectRequestedCount(text);
      const targetCount = requestedCount ?? 3;
      const context = buildContext(userContext);

      // Itinerary queries get a day-by-day format directive instead of a count contract.
      let countDirective;
      if (itinerary) {
        countDirective = `\n\n📅 ITINERARY FORMAT: This is a multi-day or full-day trip planning request. Do NOT treat this as a list of N options. Instead, structure by time block (Morning / Afternoon / Evening, or Day 1 / Day 2 / etc.). Each block should include 1–2 specific places with Maps links. End with an estimated total cost and duration.`;
      } else if (requestedCount) {
        countDirective = `\n\n⚠️ COUNT CONTRACT: The user explicitly asked for ${requestedCount} option(s). Return EXACTLY ${requestedCount} — not ${requestedCount - 1}, not ${requestedCount + 1}. If detail won't fit, USE SHORTER per-option descriptions but include all ${requestedCount}. Each must have *Name*, address, and a Google Maps link minimum.`;
      } else {
        countDirective = `\n\n⚠️ COUNT CONTRACT: User did not specify a count. Return EXACTLY 3 options with full detail.`;
      }

      const prompt = `${context}

---
USER'S MESSAGE: ${text}
---
${countDirective}

Respond naturally as Amiplore. Remember the rules.`;

      logger.debug('Sending to Gemini', {
        messageCount: userContext.messageCount,
        hasLocation: !!userContext.locationData,
        textLength: text.length,
        requestedCount,
        targetCount,
      });

      let reply = await callGeminiWithRetry(prompt);
      reply = cleanMarkdown(reply);

      // Validate count. Skip validation for itinerary queries (day-by-day, no fixed count).
      const optionsSeen = parseOptions(reply).length;
      if (!itinerary && optionsSeen > 0 && optionsSeen !== targetCount) {
        logger.warn('Count contract mismatch, retrying', {
          requested: targetCount,
          actual: optionsSeen,
        });
        const retryPrompt = `${prompt}

⚠️ YOUR PREVIOUS REPLY HAD ${optionsSeen} OPTIONS BUT THE CONTRACT REQUIRES EXACTLY ${targetCount}. Try again. Use shorter per-option descriptions if needed, but the count is non-negotiable. Each option only needs *Name*, address, and Maps link if space is tight.`;
        try {
          let retry = await callGeminiWithRetry(retryPrompt);
          retry = cleanMarkdown(retry);
          const retryCount = parseOptions(retry).length;
          // Use the retry only if it gets us strictly closer to the target.
          if (Math.abs(retryCount - targetCount) < Math.abs(optionsSeen - targetCount)) {
            reply = retry;
            logger.info('Count contract retry succeeded', { now: retryCount, target: targetCount });
          } else {
            logger.warn('Count contract retry did not improve', { firstTry: optionsSeen, retry: retryCount });
          }
        } catch (retryErr) {
          logger.warn('Count retry failed, keeping original reply', { error: retryErr.message });
        }
      }

      // Truncate if too long, preserving option completeness.
      if (reply.length > MAX_RESPONSE_LENGTH) {
        reply = truncateAtOptionBoundary(reply, MAX_RESPONSE_LENGTH);
      }

      logger.debug('Gemini response', { replyLength: reply.length });
      return reply;

    } catch (error) {
      logger.error('Gemini API error after retries', { error: error.message });
      Sentry.captureException(error, { extra: { text: text?.substring(0, 200) } });

      const msg = (error.message || '').toLowerCase();
      if (msg.includes('quota') || msg.includes('429') || msg.includes('rate')) {
        return "I am handling a high volume of requests right now. Please try again in a minute.";
      }
      if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('etimedout') || msg.includes('abort')) {
        return "I had trouble reaching my data source. Please try again in a moment.";
      }
      if (msg.includes('safety') || msg.includes('blocked')) {
        return "I couldn't find a safe answer for that. Try rephrasing as a travel question — like asking for restaurant recommendations or directions.";
      }
      return "I had trouble reaching my data source. Please try again in a moment.";
    }
  });
}

// =============================================================================
// SPECIAL HANDLERS
// =============================================================================

/**
 * Handle location received
 */
export async function handleLocationReceived({ locationData, userContext, isUpdate }) {
  const location = locationData?.fullAddress ||
    (locationData?.coordinates
      ? `${locationData.coordinates.lat.toFixed(4)}, ${locationData.coordinates.lng.toFixed(4)}`
      : 'your area');

  if (isUpdate) {
    return getTravelReply({
      text: `[SYSTEM: User updated location to ${location}. Briefly acknowledge the new location and ask what they want to explore here. Keep it short.]`,
      userContext: { ...userContext, locationData },
    });
  }

  return getTravelReply({
    text: `[SYSTEM: User just shared location: ${location}. Welcome them to this area briefly. Mention you can help with food, attractions, transport. Ask what they're looking for. Keep it conversational and short.]`,
    userContext: { ...userContext, locationData },
  });
}

/**
 * Welcome message for first-time users
 */
export function getWelcomeMessage({ hasLocation, locationData }) {
  const onboardingPrompt = `\n\n*Quick setup:* Any dietary preference?\n(veg / non-veg / vegan / skip)`;

  if (hasLocation && locationData?.fullAddress) {
    return `Hey! I'm Amiplore, your travel assistant 📍

You're in *${locationData.fullAddress}*. I can help with restaurants, attractions, transport, hotels and more — with real names, ratings, and Google Maps links.` + onboardingPrompt;
  }

  return `Hey! I'm Amiplore, your travel assistant 📍

I find real restaurants, attractions, transport options and hotels — with ratings and Google Maps links.

Share your location (tap ➕ → Location) or just ask about any city.` + onboardingPrompt;
}

/**
 * Welcome back message for returning users
 */
export function getWelcomeBackMessage({ hasLocation, locationData }) {
  if (hasLocation && locationData?.fullAddress) {
    return `Welcome back 📍

Current location: *${locationData.fullAddress}*

What are you looking for today?`;
  }
  return `Welcome back to Amiplore.

Share your location or ask about any destination to get started.`;
}

/**
 * Help menu
 */
export function getHelpMenu(locationDisplay) {
  let menu = `*Amiplore - Quick Guide*

*Common Requests:*
• "Best restaurants nearby"
• "Things to see today"
• "How to reach [destination]"
• "Hotels under [budget]"
• "Plan my day"

*Refine Results:*
• "more" - additional options
• "cheaper" - budget alternatives
• "closer" - nearby options
• "different" - other categories

*Save & Manage:*
• "save this" - bookmark a place
• "my saves" - view bookmarks

`;
  if (locationDisplay) {
    menu += `📍 Current location: ${locationDisplay}\n\n`;
  }
  menu += `How can I help you?`;
  return menu;
}

/**
 * Emergency response
 */
export function getEmergencyResponse(country = 'India') {
  const emergencyNumbers = {
    'India': {
      police: '100',
      ambulance: '102',
      fire: '101',
      women: '1091',
      tourist: '1363',
    },
    'default': {
      police: '911',
      ambulance: '911',
    }
  };

  const numbers = emergencyNumbers[country] || emergencyNumbers['default'];

  let response = `🚨 *Emergency Numbers*\n\n`;
  response += `🚔 Police: ${numbers.police}\n`;
  response += `🚑 Ambulance: ${numbers.ambulance}\n`;
  if (numbers.fire) response += `🚒 Fire: ${numbers.fire}\n`;
  if (numbers.women) response += `👩 Women Helpline: ${numbers.women}\n`;
  if (numbers.tourist) response += `🧳 Tourist Helpline: ${numbers.tourist}\n`;
  response += `\nAre you safe? What's happening?`;

  return response;
}

/**
 * Saved places response
 */
export function getSavedPlacesResponse(savedPlaces) {
  if (!savedPlaces || savedPlaces.length === 0) {
    return `You haven't saved anything yet!\n\nWhen I suggest something, say "save this" to bookmark it.`;
  }

  let response = `📌 *Your Saved Places* (${savedPlaces.length})\n\n`;
  savedPlaces.forEach((place, i) => {
    if (typeof place === 'string') {
      // Legacy plain-text format
      response += `${i + 1}. ${place}\n\n`;
    } else {
      response += `${i + 1}. *${place.name}*`;
      if (place.address) response += `\n📍 ${place.address}`;
      if (place.mapsLink) response += `\n${place.mapsLink}`;
      response += '\n\n';
    }
  });
  return response.trimEnd() + '\n\nWant details on any of these?';
}

/**
 * Fallback message
 */
export function getFallbackMessage(hasLocation) {
  if (!hasLocation) {
    return `I didn't quite catch that.\n\nPlease share your 📍 location, or ask about restaurants, attractions, transport, or hotels in any city.`;
  }
  return `Could you rephrase that? You can ask about restaurants, attractions, transport, or type "help" to see all options.`;
}

/**
 * Queue stats
 */
export function getQueueStats() {
  return {
    pending: queue.pending,
    size: queue.size,
    concurrency: AI_CONCURRENCY,
  };
}

/**
 * Transcribe a voice note buffer using Gemini multimodal input.
 * Supports Hindi, Hinglish, and English.
 * Returns the transcribed text string, or null on failure.
 */
export async function transcribeAudio(audioBuffer, mimeType = 'audio/ogg') {
  try {
    const base64Audio = audioBuffer.toString('base64');
    const result = await transcribeModel.generateContent([
      {
        inlineData: {
          mimeType,
          data: base64Audio,
        },
      },
      'Transcribe this voice message accurately. If the speaker uses Hindi or Hinglish, transcribe it exactly as spoken (use the same script/language they used). Return ONLY the transcribed text — no labels, no explanation, no quotation marks.',
    ]);
    const text = result.response.text().trim();
    return text || null;
  } catch (err) {
    logger.warn('Audio transcription failed', { error: err.message });
    return null;
  }
}

export default {
  getTravelReply,
  handleLocationReceived,
  getWelcomeMessage,
  getWelcomeBackMessage,
  getHelpMenu,
  getEmergencyResponse,
  getSavedPlacesResponse,
  getFallbackMessage,
  getQueueStats,
  transcribeAudio,
};
