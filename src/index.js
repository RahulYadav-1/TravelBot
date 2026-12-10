/**
 * WhatsApp Travel Assistant Bot - Amiplore
 * Meta Cloud API adapter.
 *
 * Inbound: Meta POSTs webhooks to /webhook (JSON).
 * Outbound: Meta Cloud API (graph.facebook.com) — no persistent socket needed.
 */

import 'dotenv/config';
import * as Sentry from '@sentry/node';
import express from 'express';
import {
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
} from './ai/gemini.js';
import { TTLMap } from './util/ttlMap.js';
import { deduplicator } from './util/dedupe.js';
import { reverseGeocode, getLocationDisplay } from './util/geocoding.js';
import { getWeather } from './util/weather.js';
import { extractCity } from './util/cityExtractor.js';
import { parseOptions, extractOrdinalReference, findReferencedOption } from './util/optionParser.js';
import { connectDB, closeDB } from './util/database.js';
import { MongoUserStore } from './util/mongoUserStore.js';
import logger from './util/logger.js';
import {
  detectIntent, detectQuickAction, detectPreferences,
  detectTravelStyle, detectLanguage, updateInterestHistory,
  haversineDistance, formatUptime, isAIError,
} from './util/patterns.js';

// =============================================================================
// Configuration
// =============================================================================

const PORT = parseInt(process.env.PORT, 10) || 3000;
const USER_COOLDOWN_MS = parseInt(process.env.USER_COOLDOWN_MS, 10) || 2000;
const USER_MEMORY_TTL = 8 * 60 * 60 * 1000;
const MAX_CONVERSATION_HISTORY = 10;
const DAILY_MSG_LIMIT = parseInt(process.env.DAILY_MSG_LIMIT, 10) || 50;
// WhatsApp text limit is 4096; keep margin for safety.
const WA_MAX_CHARS = 4000;

const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN;
const META_PHONE_NUMBER_ID = process.env.META_PHONE_NUMBER_ID;
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN;

if (!META_ACCESS_TOKEN || !META_PHONE_NUMBER_ID) {
  console.error('Missing Meta env vars. Required: META_ACCESS_TOKEN, META_PHONE_NUMBER_ID');
  process.exit(1);
}

// =============================================================================
// State
// =============================================================================

let isReady = false;
const startTime = Date.now();

const userMemory = new TTLMap(USER_MEMORY_TTL);
let userRegistry = null;
const userCooldowns = new TTLMap(USER_COOLDOWN_MS * 2);
const inflightRequests = new Map();

// =============================================================================
// Intent & Pattern Detection helpers
// =============================================================================

function detectCity(text) {
  return extractCity(text);
}

function handleOrdinalReference(text, userContext) {
  const lastResponse = getLastBotResponse(userContext);
  const lastResponseHadList = !!(lastResponse && parseOptions(lastResponse).length > 0);

  const ordinal = extractOrdinalReference(text, { lastResponseHadList });
  if (!ordinal) return null;

  const details = lastResponse ? findReferencedOption(lastResponse, text) : null;
  if (details) {
    return {
      kind: 'expand',
      ordinal,
      optionText: details,
    };
  }

  if (lastResponse) {
    return { kind: 'clarify', ordinal };
  }

  return null;
}

// =============================================================================
// Conversation History Management
// =============================================================================

function addToHistory(userContext, role, text) {
  if (!userContext.conversationHistory) userContext.conversationHistory = [];

  userContext.conversationHistory.push({ role, text, timestamp: Date.now() });

  if (userContext.conversationHistory.length > MAX_CONVERSATION_HISTORY) {
    userContext.conversationHistory = userContext.conversationHistory.slice(-MAX_CONVERSATION_HISTORY);
  }
}

function getLastBotResponse(userContext) {
  if (!userContext.conversationHistory) return null;
  for (let i = userContext.conversationHistory.length - 1; i >= 0; i--) {
    if (userContext.conversationHistory[i].role === 'assistant') {
      return userContext.conversationHistory[i].text;
    }
  }
  return null;
}

function getLastTopic(userContext) {
  if (!userContext.conversationHistory) return null;
  for (let i = userContext.conversationHistory.length - 1; i >= 0; i--) {
    const msg = userContext.conversationHistory[i];
    if (msg.role === 'user') {
      const intent = detectIntent(msg.text);
      if (intent && !['greeting', 'help', 'thanks'].includes(intent)) return intent;
    }
  }
  return null;
}

// =============================================================================
// Save/Bookmark Feature
// =============================================================================

function extractSavedPlace(botText, userContext) {
  const nameMatch = botText.match(/\*([^*\n]{2,80})\*/);
  const addrMatch = botText.match(/📍\s*(.+)/);
  const mapsMatch = botText.match(/(https:\/\/www\.google\.com\/maps\/search\/[^\s]+)/);

  return {
    name: nameMatch ? nameMatch[1].trim() : botText.substring(0, 60).trim(),
    address: addrMatch ? addrMatch[1].trim() : null,
    mapsLink: mapsMatch ? mapsMatch[1] : null,
    category: userContext.lastTopic || userContext.lastIntent || 'place',
    savedAt: Date.now(),
  };
}

function saveLastSuggestion(userContext) {
  const lastBot = getLastBotResponse(userContext);
  if (!lastBot) return null;

  if (!userContext.savedPlaces) userContext.savedPlaces = [];

  const place = extractSavedPlace(lastBot, userContext);

  const isDuplicate = userContext.savedPlaces.some(p =>
    typeof p === 'string' ? p === place.name : p.name === place.name
  );
  if (isDuplicate) return null;

  userContext.savedPlaces.push(place);
  return place;
}

// =============================================================================
// Meta Cloud API helpers
// =============================================================================

/**
 * Download media from Meta's servers using the media ID.
 * First fetches the download URL, then downloads the binary content.
 */
async function downloadMetaMedia(mediaId) {
  if (!mediaId) return null;
  const urlRes = await fetch(`https://graph.facebook.com/v21.0/${mediaId}`, {
    headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}` },
  });
  if (!urlRes.ok) {
    logger.warn('Meta media URL fetch failed', { status: urlRes.status, mediaId });
    return null;
  }
  const { url } = await urlRes.json();
  const mediaRes = await fetch(url, {
    headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}` },
  });
  if (!mediaRes.ok) {
    logger.warn('Meta media download failed', { status: mediaRes.status, mediaId });
    return null;
  }
  return Buffer.from(await mediaRes.arrayBuffer());
}

/**
 * Send a WhatsApp reply via Meta Cloud API.
 */
async function sendReply(to, text) {
  const body = text.length > WA_MAX_CHARS
    ? text.substring(0, WA_MAX_CHARS - 1) + '…'
    : text;
  if (!to) throw new Error('sendReply: missing recipient');
  // Meta expects bare number without whatsapp:+ prefix
  const metaTo = to.replace(/^whatsapp:\+?/, '');
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${META_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${META_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: metaTo,
        type: 'text',
        text: { body },
      }),
    });
    if (!res.ok) {
      const err = await res.json();
      logger.error('Meta send failed', { to, error: JSON.stringify(err) });
      Sentry.captureException(new Error(JSON.stringify(err)), { extra: { to } });
      throw new Error(JSON.stringify(err));
    }
    const data = await res.json();
    return data.messages?.[0]?.id;
  } catch (err) {
    logger.error('Meta send error', { to, error: err.message });
    throw err;
  }
}

// =============================================================================
// Webhook Entry Point
// =============================================================================

async function handleInboundWebhook(req, res) {
  // Acknowledge immediately — Meta retries if it doesn't get 200 within 20s.
  res.sendStatus(200);

  const body = req.body;
  if (body?.object !== 'whatsapp_business_account') return;

  const value = body.entry?.[0]?.changes?.[0]?.value;
  if (!value?.messages?.length) return; // status updates, read receipts, etc.

  const message = value.messages[0];
  const contact = value.contacts?.[0];

  const from = message.from; // bare number e.g. "917007483145"
  const messageId = message.id;
  const profileName = contact?.profile?.name || null;

  // Normalise to internal params shape (mirrors what Twilio used to send)
  const params = {
    From: `whatsapp:+${from}`,
    WaId: from,
    MessageSid: messageId,
    ProfileName: profileName,
    NumMedia: '0',
    Body: '',
    Latitude: null,
    Longitude: null,
    MediaUrl0: null,
    MediaContentType0: null,
  };

  if (message.type === 'text') {
    params.Body = message.text?.body || '';
  } else if (message.type === 'location') {
    params.Latitude = message.location?.latitude;
    params.Longitude = message.location?.longitude;
  } else if (message.type === 'audio') {
    params.NumMedia = '1';
    params.MediaUrl0 = message.audio?.id;
    params.MediaContentType0 = (message.audio?.mime_type || 'audio/ogg').split(';')[0].trim();
  } else if (message.type === 'image') {
    params.NumMedia = '1';
    params.MediaUrl0 = message.image?.id;
    params.MediaContentType0 = (message.image?.mime_type || 'image/jpeg').split(';')[0].trim();
  } else if (message.type === 'video') {
    params.NumMedia = '1';
    params.MediaUrl0 = message.video?.id;
    params.MediaContentType0 = (message.video?.mime_type || 'video/mp4').split(';')[0].trim();
  } else if (message.type === 'document') {
    params.NumMedia = '1';
    params.MediaUrl0 = message.document?.id;
    params.MediaContentType0 = (message.document?.mime_type || 'application/octet-stream').split(';')[0].trim();
  }

  if (!isReady) {
    logger.warn('Webhook received before app ready — dropping', { messageId });
    return;
  }

  if (!from || !messageId) {
    logger.warn('Webhook missing from/messageId', { from, messageId });
    return;
  }

  // Deduplication check
  if (deduplicator.checkAndMark(messageId)) {
    logger.debug('Skipping duplicate webhook', { messageId });
    return;
  }

  const userId = params.From;
  logger.info('Received message', { from: userId, messageId, type: message.type });

  // Per-user serial queue — same shape as Baileys version so no two replies
  // race for the same user, and inflight cleanup is safe under concurrent
  // webhooks.
  const prior = inflightRequests.get(userId) || Promise.resolve();
  const tail = prior
    .catch(() => { /* prior errors already logged */ })
    .then(() => processMessage(params, userId))
    .catch((error) => {
      logger.error('processMessage failed', {
        userId,
        error: error.message,
        stack: error.stack,
      });
      Sentry.captureException(error, { extra: { userId } });
    });
  inflightRequests.set(userId, tail);
  tail.finally(() => {
    if (inflightRequests.get(userId) === tail) inflightRequests.delete(userId);
  });
}

// =============================================================================
// Message Processing
// =============================================================================

async function processMessage(params, userId) {
  // Per-user cooldown
  const lastReplyAt = userCooldowns.get(userId);
  if (lastReplyAt) {
    const elapsed = Date.now() - lastReplyAt;
    if (elapsed < USER_COOLDOWN_MS) {
      const waitTime = USER_COOLDOWN_MS - elapsed;
      logger.debug('Applying cooldown', { userId, waitMs: waitTime });
      await sleep(waitTime);
    }
  }

  const pushName = params.ProfileName?.trim() || null;
  // WaId is the bare number ("919876543210"). Fall back to stripping From if absent.
  const phoneNumber = (params.WaId || userId.replace(/^whatsapp:/, '').replace(/^\+/, '')).trim();

  let userContext = userMemory.get(userId) || {};
  const isFirstEverMessage = !userRegistry.has(userId);
  const registryData = userRegistry.get(userId) || {};

  if (!userContext.sessionStartedAt) {
    userContext = {
      ...userContext,
      sessionStartedAt: Date.now(),
      isNewUser: isFirstEverMessage,
      messageCount: 0,
      hasGreeted: false,
      name: pushName || registryData.name || null,
      phoneNumber,
      conversationHistory: userContext.conversationHistory || registryData.conversationHistory || [],
      savedPlaces: registryData.savedPlaces || [],
      travelStyle: userContext.travelStyle || registryData.travelStyle,
      lastCity: userContext.lastCity || registryData.lastCity,
      locationData: userContext.locationData || registryData.locationData,
      weather: null,
      weatherFetchedAt: null,
      lastTopic: userContext.lastTopic || registryData.lastTopic,
      lastIntent: userContext.lastIntent || registryData.lastIntent,
      onboarding: userContext.onboarding || registryData.onboarding || null,
      language: userContext.language || registryData.language || null,
      interestedIn: userContext.interestedIn || registryData.interestedIn || {},
      feedbackHistory: registryData.feedbackHistory || [],
      dailyUsage: registryData.dailyUsage || null,
    };

    // Migrate legacy flat preferences + dietaryRestriction string → new shape
    const rawPrefs = { ...userContext.preferences, ...registryData.preferences };
    if (rawPrefs.dietaryRestriction && !rawPrefs.dietary) {
      rawPrefs.dietary = [rawPrefs.dietaryRestriction];
    }
    delete rawPrefs.dietaryRestriction;
    userContext.preferences = rawPrefs;

    // Re-anchor lastCity to GPS city on new session — stops a city name from a
    // prior session from over-riding the actual GPS location.
    const gpsCity = userContext.locationData?.city;
    if (gpsCity && userContext.lastCity !== gpsCity) {
      userContext.lastCity = gpsCity;
    }

    if (isFirstEverMessage) {
      userRegistry.set(userId, {
        phoneNumber,
        name: pushName,
        firstSeenAt: Date.now(),
        savedPlaces: [],
        preferences: {},
      });
      logger.info('New user registered', { userId, name: pushName, phoneNumber });
    }

    // Background weather refresh for returning users with stored GPS.
    if (userContext.locationData?.coordinates) {
      const { lat, lng } = userContext.locationData.coordinates;
      getWeather(lat, lng).then(w => {
        if (w) {
          userContext.weather = w;
          userContext.weatherFetchedAt = Date.now();
        }
      }).catch(() => {});
    }
  }

  if (pushName && pushName !== userContext.name) {
    userContext.name = pushName;
  }

  userContext.messageCount = (userContext.messageCount || 0) + 1;

  const today = new Date().toISOString().split('T')[0];
  if (!userContext.dailyUsage || userContext.dailyUsage.date !== today) {
    userContext.dailyUsage = { date: today, count: 0 };
  }
  userContext.dailyUsage.count++;

  let reply;

  if (userContext.dailyUsage.count > DAILY_MSG_LIMIT) {
    logger.warn('Daily rate limit reached', { userId, count: userContext.dailyUsage.count });
    reply = `You've sent ${DAILY_MSG_LIMIT} messages today — that's my daily limit per user. Come back tomorrow for more recommendations!`;
  } else {
    reply = await routeMessage(params, userContext, isFirstEverMessage, userId);
  }

  if (reply) {
    if (!isAIError(reply)) addToHistory(userContext, 'assistant', reply);

    // Persist BEFORE sending so a Twilio failure doesn't lose this turn's context.
    persistUserContext(userId, userContext);
    userCooldowns.set(userId, Date.now());

    try {
      await sendReply(userId, reply);
      logger.info('Sent reply', {
        to: userId,
        replyLength: reply.length,
        messageCount: userContext.messageCount,
        hasLocation: !!userContext.locationData,
        lastCity: userContext.lastCity || null,
      });
    } catch (_) {
      // sendReply already logged + captured to Sentry.
    }
  } else {
    // Even without a reply, side-effects (lastCity, preferences, lastSeenAt) must persist.
    persistUserContext(userId, userContext);
  }
}

/**
 * Route the inbound Meta webhook to the right handler based on message type.
 * Text vs. location vs. media are the three real branches; everything else is
 * either ignored or returned with a polite unsupported-type message.
 */
async function routeMessage(params, userContext, isFirstEverMessage, userId) {
  const numMedia = parseInt(params.NumMedia || '0', 10);
  const hasLocation = params.Latitude != null && params.Longitude != null
    && params.Latitude !== '' && params.Longitude !== '';
  const bodyText = (params.Body || '').trim();

  // Location message (WhatsApp share-location)
  if (hasLocation) {
    const location = {
      degreesLatitude: parseFloat(params.Latitude),
      degreesLongitude: parseFloat(params.Longitude),
    };
    let reply = await handleLocationMessage(location, userContext, userId);
    if (reply && isFirstEverMessage && !userContext.hasGreeted) {
      userContext.hasGreeted = true;
      userContext.onboarding = { step: 1 };
      reply += '\n\n*Quick setup:* Any dietary preference?\n(veg / non-veg / vegan / skip)';
    }
    return reply;
  }

  // Media message (voice notes primarily; images/video/docs unsupported)
  if (numMedia > 0) {
    const mediaUrl = params.MediaUrl0;
    const mediaType = (params.MediaContentType0 || '').split(';')[0].trim();
    if (mediaType.startsWith('audio/')) {
      return handleVoiceMessage(mediaUrl, mediaType, userContext, isFirstEverMessage);
    }
    return handleUnsupportedMedia(mediaType);
  }

  // Text message
  if (bodyText) {
    return handleTextMessage(bodyText, userContext, isFirstEverMessage);
  }

  // Empty payload (reaction, sticker echo, etc) — no reply.
  return null;
}

// =============================================================================
// Onboarding Flow
// =============================================================================

function handleOnboarding(text, userContext) {
  const lower = text.toLowerCase().trim();
  const { step } = userContext.onboarding;

  if (step === 1) {
    const isDietaryAnswer = /\b(veg|vegetarian|non-?veg|nonveg|vegan|skip|none|no pref)\b/i.test(lower);
    if (!isDietaryAnswer) {
      userContext.onboarding = { completed: true };
      return null;
    }
    let dietaryChoice = null;
    if (/\bvegan\b/i.test(lower)) dietaryChoice = 'vegan';
    else if (/\bveg(etarian)?\b/i.test(lower) && !/non-?veg/i.test(lower)) dietaryChoice = 'vegetarian';
    else if (/non-?veg|nonveg/i.test(lower)) dietaryChoice = 'non-vegetarian';
    if (dietaryChoice) {
      const existing = userContext.preferences?.dietary || [];
      userContext.preferences = { ...userContext.preferences, dietary: [...new Set([...existing, dietaryChoice])] };
    }
    userContext.onboarding = { step: 2 };
    return `Got it! One more — budget preference?\n(budget / mid-range / premium / skip)`;
  }

  if (step === 2) {
    if (/budget|cheap|affordable/i.test(lower)) {
      userContext.preferences = { ...userContext.preferences, budget: 'budget-friendly' };
    } else if (/mid[\s-]?range|moderate/i.test(lower)) {
      userContext.preferences = { ...userContext.preferences, budget: 'mid-range' };
    } else if (/premium|luxury|expensive|high[\s-]?end/i.test(lower)) {
      userContext.preferences = { ...userContext.preferences, budget: 'premium' };
    }
    userContext.onboarding = { completed: true };
    const hasPrefs = userContext.preferences?.dietary?.length > 0 || userContext.preferences?.budget;
    return hasPrefs
      ? "All set! Now, what would you like to explore?"
      : "No problem — just ask away and I'll adapt as we chat!";
  }

  userContext.onboarding = { completed: true };
  return null;
}

// =============================================================================
// Text Message Handler
// =============================================================================

async function handleTextMessage(text, userContext, isFirstEverMessage) {
  text = text?.trim();

  if (!text) {
    return getFallbackMessage(!!userContext.locationData);
  }

  addToHistory(userContext, 'user', text);

  // Cap very long messages before sending to Gemini
  const MAX_GEMINI_INPUT = 1200;
  const geminiText = text.length > MAX_GEMINI_INPUT
    ? text.substring(0, MAX_GEMINI_INPUT) + '… [message truncated]'
    : text;

  if (userContext.onboarding && !userContext.onboarding.completed) {
    const onboardingReply = handleOnboarding(text, userContext);
    if (onboardingReply !== null) return onboardingReply;
  }

  const intent = detectIntent(text);
  const quickAction = detectQuickAction(text);
  const detectedCity = detectCity(text);
  const detectedPrefs = detectPreferences(text);
  const travelStyle = detectTravelStyle(text);

  const detectedLang = detectLanguage(text);
  if (detectedLang !== 'english') userContext.language = detectedLang;

  const ordinalResponse = handleOrdinalReference(text, userContext);
  if (ordinalResponse && !intent && !quickAction) {
    if (ordinalResponse.kind === 'expand') {
      const expandPrompt = `[USER WANTS MORE DETAIL ON OPTION ${ordinalResponse.ordinal} FROM YOUR LAST REPLY] - That option was: "${ordinalResponse.optionText}". User just said: "${text}". Give a deeper, specific response about THAT exact place: more on what makes it worth visiting, ideal time to go, what to order/see, getting there, current rating/hours/price, and the Google Maps link. Do NOT recommend a different place. Do NOT list new options.`;
      return getTravelReply({ text: expandPrompt, userContext });
    }
    if (ordinalResponse.kind === 'clarify') {
      return `I want to make sure I expand on the right one — could you tell me the name (or roughly which option) you meant? My last reply listed places, but I couldn't pin down which one corresponds to #${ordinalResponse.ordinal}.`;
    }
  }

  if (intent && !['greeting', 'help', 'thanks', 'thumbsUp', 'thumbsDown'].includes(intent)) {
    userContext.lastIntent = intent;
    userContext.lastTopic = intent;
  }
  if (detectedCity) userContext.lastCity = detectedCity;
  if (detectedPrefs) {
    const merged = { ...userContext.preferences };
    if (detectedPrefs.dietary?.length) {
      merged.dietary = [...new Set([...(merged.dietary || []), ...detectedPrefs.dietary])];
    }
    if (detectedPrefs.cuisines?.length) {
      merged.cuisines = [...new Set([...(merged.cuisines || []), ...detectedPrefs.cuisines])];
    }
    if (detectedPrefs.budget) merged.budget = detectedPrefs.budget;
    userContext.preferences = merged;
  }
  if (travelStyle) userContext.travelStyle = travelStyle;

  updateInterestHistory(text, intent, userContext);

  logger.debug('Message analysis', {
    intent, quickAction, detectedCity, detectedPrefs, travelStyle,
    language: detectedLang, messageCount: userContext.messageCount,
  });

  if (intent === 'emergency') {
    const country = userContext.locationData?.country || 'India';
    return getEmergencyResponse(country);
  }

  if (intent === 'save') {
    const saved = saveLastSuggestion(userContext);
    if (saved) {
      const displayName = typeof saved === 'string' ? saved.substring(0, 60) : saved.name;
      return `Saved! 📌\n\nBookmarked: *${displayName}*\n\nType "my saves" to see all your bookmarks.`;
    }
    return "Nothing to save yet! Ask me for a recommendation first, then say 'save this' to bookmark it.";
  }

  if (intent === 'mySaves') {
    return getSavedPlacesResponse(userContext.savedPlaces);
  }

  if (intent === 'thumbsUp') {
    userContext.feedbackHistory = [
      ...(userContext.feedbackHistory || []),
      { rating: 'positive', city: userContext.lastCity, topic: userContext.lastTopic, ts: Date.now() },
    ];
    const acks = [
      "Glad that helped! What else would you like to explore?",
      "Happy to hear that! What's next?",
      "Great! Anything else you want to find?",
    ];
    return acks[Math.floor(Math.random() * acks.length)];
  }

  if (intent === 'thumbsDown') {
    userContext.feedbackHistory = [
      ...(userContext.feedbackHistory || []),
      { rating: 'negative', city: userContext.lastCity, topic: userContext.lastTopic, ts: Date.now() },
    ];
    return "Sorry that wasn't what you were looking for! Tell me more about what you need and I'll try again.";
  }

  if (quickAction) {
    const lastTopic = getLastTopic(userContext);

    if (quickAction === 'again') {
      const lastResponse = getLastBotResponse(userContext);
      if (lastResponse) return lastResponse;
      return "I haven't suggested anything yet. What are you looking for?";
    }

    if (quickAction === 'yes' || quickAction === 'no') {
      return getTravelReply({ text, userContext });
    }

    if (lastTopic) {
      const modifiedText = `[USER WANTS ${quickAction.toUpperCase()} OPTIONS] - Previous topic was ${lastTopic}. User said: "${text}"`;
      return getTravelReply({ text: modifiedText, userContext });
    }

    return "What would you like more/different options for? Tell me what you're looking for!";
  }

  if (intent === 'greeting') {
    if (userContext.messageCount === 1 && !userContext.hasGreeted) {
      userContext.hasGreeted = true;

      if (isFirstEverMessage) {
        userContext.onboarding = { step: 1 };
        return getWelcomeMessage({
          hasLocation: !!userContext.locationData,
          locationData: userContext.locationData,
        });
      } else {
        if (userContext.onboarding && !userContext.onboarding.completed) {
          userContext.onboarding = { completed: true };
        }
        return getWelcomeBackMessage({
          hasLocation: !!userContext.locationData,
          locationData: userContext.locationData,
        });
      }
    }

    userContext.hasGreeted = true;
    const casualGreetings = [
      "Hey! What can I help you explore?",
      "Hi again! What are you looking for?",
      "Hello! Where to next?",
      "Hey! What do you need?",
    ];
    return casualGreetings[Math.floor(Math.random() * casualGreetings.length)];
  }

  if (!userContext.hasGreeted && userContext.messageCount > 0) {
    userContext.hasGreeted = true;
  }

  if (intent === 'help') {
    const locationDisplay = getLocationDisplay(userContext.locationData);
    return getHelpMenu(locationDisplay);
  }

  if (intent === 'thanks') {
    const responses = [
      "You're welcome. Let me know if you need anything else.",
      "Glad I could help. Enjoy your trip.",
      "My pleasure. Feel free to ask for more recommendations anytime.",
      "Happy to help. Safe travels.",
      "You're welcome. I'm here whenever you need more suggestions.",
    ];
    return responses[Math.floor(Math.random() * responses.length)];
  }

  return getTravelReply({ text: geminiText, userContext });
}

// =============================================================================
// Voice / Location / Unsupported handlers
// =============================================================================

async function handleVoiceMessage(mediaUrl, mimeType, userContext, isFirstEverMessage) {
  try {
    logger.info('Processing voice note', { mimeType });

    const buffer = await downloadMetaMedia(mediaUrl);
    if (!buffer || buffer.length === 0) {
      return "I couldn't download that voice note. Please try again or just type your question.";
    }

    const transcription = await transcribeAudio(buffer, mimeType);
    if (!transcription) {
      return "I couldn't make out that voice note. Could you try speaking clearly or type your question?";
    }

    logger.info('Voice note transcribed', {
      chars: transcription.length,
      preview: transcription.substring(0, 60),
    });

    const textReply = await handleTextMessage(transcription, userContext, isFirstEverMessage);

    const heard = transcription.length > 100
      ? transcription.substring(0, 100) + '…'
      : transcription;

    return `🎙️ _"${heard}"_\n\n${textReply}`;
  } catch (err) {
    logger.warn('Voice message handling failed', { error: err.message });
    return "I had trouble processing that voice note. Please type your question instead.";
  }
}

async function handleLocationMessage(location, userContext, userId) {
  if (!location || typeof location.degreesLatitude !== 'number' || Number.isNaN(location.degreesLatitude)) {
    return "I received a location but couldn't read the coordinates. Could you try sharing again?";
  }

  const latitude = location.degreesLatitude;
  const longitude = location.degreesLongitude;
  const isUpdate = !!userContext.locationData;

  if (isUpdate && userContext.locationData?.coordinates) {
    const { lat: oldLat, lng: oldLng } = userContext.locationData.coordinates;
    const distKm = haversineDistance(latitude, longitude, oldLat, oldLng);
    if (distKm < 0.15) {
      const place = userContext.locationData.fullAddress || userContext.lastCity || 'your current area';
      return `You're still in *${place}* — no change detected. What would you like to explore?`;
    }
  }

  logger.info('Processing location', {
    lat: latitude.toFixed(4),
    lng: longitude.toFixed(4),
    isUpdate,
  });

  const locationData = await reverseGeocode(latitude, longitude);
  const weather = await getWeather(latitude, longitude);

  if (locationData?.city) {
    userContext.lastCity = locationData.city;
  }

  const oldCity = userContext.locationData?.city;
  const newCity = locationData?.city;
  const cityChanged = isUpdate && oldCity && newCity && oldCity.toLowerCase() !== newCity.toLowerCase();
  if (cityChanged) {
    logger.info('City changed, clearing conversation history', { oldCity, newCity });
    userContext.conversationHistory = [];
    userContext.lastTopic = null;
    userContext.lastIntent = null;
    userContext.lastCity = newCity;
  }

  userContext.locationData = locationData;
  userContext.weather = weather;
  userContext.weatherFetchedAt = weather ? Date.now() : userContext.weatherFetchedAt;

  if (userId) {
    persistUserContext(userId, userContext);
  }

  if (weather) {
    logger.info('Weather fetched', {
      temp: weather.temperature,
      condition: weather.condition,
    });
  }

  return handleLocationReceived({
    locationData,
    userContext,
    isUpdate,
  });
}

function handleUnsupportedMedia(mediaType) {
  if (mediaType.startsWith('image/')) {
    return "I can't view images yet. Describe the place or what you're looking for and I'll find the best options!";
  }
  if (mediaType.startsWith('video/')) {
    return "I can't watch videos yet. Describe the destination and I'll share what I know!";
  }
  if (mediaType.startsWith('application/')) {
    return "I received a document. If you have travel questions, just type them and I'll help!";
  }
  return null;
}

// =============================================================================
// Helpers
// =============================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function persistUserContext(userId, userContext) {
  userMemory.set(userId, userContext);
  const currentRegistry = userRegistry.get(userId) || {};
  userRegistry.set(userId, {
    ...currentRegistry,
    phoneNumber: userContext.phoneNumber || currentRegistry.phoneNumber,
    name: userContext.name || currentRegistry.name,
    firstSeenAt: currentRegistry.firstSeenAt || Date.now(),
    lastSeenAt: Date.now(),
    totalMessages: (currentRegistry.totalMessages || 0) + 1,
    savedPlaces: userContext.savedPlaces,
    preferences: userContext.preferences,
    travelStyle: userContext.travelStyle,
    lastCity: userContext.lastCity,
    locationData: userContext.locationData,
    lastTopic: userContext.lastTopic,
    lastIntent: userContext.lastIntent,
    conversationHistory: userContext.conversationHistory || [],
    onboarding: userContext.onboarding || null,
    language: userContext.language || null,
    interestedIn: userContext.interestedIn || {},
    feedbackHistory: (userContext.feedbackHistory || []).slice(-50),
    dailyUsage: userContext.dailyUsage || null,
  });
}

// =============================================================================
// Express Server
// =============================================================================

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.get('/', (req, res) => {
  res.send('Amiplore WhatsApp Bot (Meta Cloud API) is running! 🌍');
});

// Meta Cloud API webhook verification (GET)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
    logger.info('Meta webhook verified');
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

app.post('/webhook', handleInboundWebhook);

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    ready: isReady,
    uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
    timestamp: new Date().toISOString(),
    stats: {
      activeSessions: userMemory.size,
      registeredUsers: userRegistry?.size ?? 0,
      dedupeEntries: deduplicator.size,
      aiQueue: getQueueStats(),
    },
  });
});

app.get('/stats', (req, res) => {
  const today = new Date().toISOString().split('T')[0];
  let totalPositive = 0, totalNegative = 0, totalMsgsToday = 0, totalMsgsAllTime = 0;

  if (userRegistry?.cache) {
    for (const data of userRegistry.cache.values()) {
      totalMsgsAllTime += data.totalMessages || 0;
      if (data.dailyUsage?.date === today) totalMsgsToday += data.dailyUsage.count;
      for (const fb of data.feedbackHistory || []) {
        if (fb.rating === 'positive') totalPositive++;
        else if (fb.rating === 'negative') totalNegative++;
      }
    }
  }

  const totalFeedback = totalPositive + totalNegative;
  res.json({
    timestamp: new Date().toISOString(),
    uptime: formatUptime(Date.now() - startTime),
    whatsapp: { transport: 'meta', ready: isReady },
    users: {
      total: userRegistry?.size ?? 0,
      activeSessions: userMemory.size,
    },
    messages: {
      today: totalMsgsToday,
      allTime: totalMsgsAllTime,
      dailyLimit: DAILY_MSG_LIMIT,
    },
    feedback: {
      positive: totalPositive,
      negative: totalNegative,
      satisfactionRate: totalFeedback > 0 ? `${Math.round(totalPositive / totalFeedback * 100)}%` : 'N/A',
    },
    ai: getQueueStats(),
  });
});

app.get('/admin', (req, res) => {
  res.sendFile(new URL('./admin.html', import.meta.url).pathname);
});

app.get('/admin/data', (req, res) => {
  const today = new Date().toISOString().split('T')[0];
  let totalPositive = 0, totalNegative = 0, totalMsgsToday = 0, totalMsgsAllTime = 0;
  const interestTotals = {};
  const cityCounts = {};
  const recentUsers = [];

  if (userRegistry?.cache) {
    for (const [, data] of userRegistry.cache.entries()) {
      totalMsgsAllTime += data.totalMessages || 0;
      if (data.dailyUsage?.date === today) totalMsgsToday += data.dailyUsage.count;

      for (const fb of data.feedbackHistory || []) {
        if (fb.rating === 'positive') totalPositive++;
        else if (fb.rating === 'negative') totalNegative++;
      }

      for (const [topic, count] of Object.entries(data.interestedIn || {})) {
        interestTotals[topic] = (interestTotals[topic] || 0) + count;
      }

      if (data.lastCity) {
        cityCounts[data.lastCity] = (cityCounts[data.lastCity] || 0) + 1;
      }

      recentUsers.push({
        name: data.name || null,
        phone: data.phoneNumber ? data.phoneNumber.slice(-4).padStart(10, '*') : null,
        city: data.lastCity || null,
        messages: data.totalMessages || 0,
        saves: (data.savedPlaces || []).length,
        lastSeen: data.lastSeenAt || null,
      });
    }
  }

  const topInterests = Object.entries(interestTotals)
    .map(([topic, count]) => ({ topic, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const topCities = Object.entries(cityCounts)
    .map(([city, count]) => ({ city, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  recentUsers.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));

  const totalFeedback = totalPositive + totalNegative;
  res.json({
    timestamp: new Date().toISOString(),
    uptime: formatUptime(Date.now() - startTime),
    whatsapp: { transport: 'meta', ready: isReady },
    users: { total: userRegistry?.size ?? 0, activeSessions: userMemory.size },
    messages: { today: totalMsgsToday, allTime: totalMsgsAllTime, dailyLimit: DAILY_MSG_LIMIT },
    feedback: {
      positive: totalPositive,
      negative: totalNegative,
      satisfactionRate: totalFeedback > 0 ? `${Math.round(totalPositive / totalFeedback * 100)}%` : 'N/A',
    },
    ai: getQueueStats(),
    topInterests,
    topCities,
    recentUsers: recentUsers.slice(0, 20),
  });
});

// =============================================================================
// Graceful Shutdown
// =============================================================================

async function shutdown(signal) {
  logger.info('Shutdown signal received', { signal });

  const hardKill = setTimeout(() => {
    logger.error('Shutdown took too long, forcing exit');
    process.exit(1);
  }, 25_000);
  hardKill.unref();

  isReady = false;

  try {
    if (userRegistry) {
      userRegistry.flushSync();
      logger.info('User registry flushed', { users: userRegistry.size });
    }
  } catch (error) {
    logger.error('Failed to flush user registry', { error: error.message });
  }

  userMemory.destroy();
  deduplicator.destroy();
  await closeDB();

  logger.info('Cleanup complete, exiting');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception', { error: error.message, stack: error.stack });
  Sentry.captureException(error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection', { reason: reason?.message || reason });
});

// =============================================================================
// Main
// =============================================================================

async function main() {
  if (process.env.SENTRY_DSN) {
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.NODE_ENV || 'production',
      tracesSampleRate: 0.1,
    });
    logger.info('Sentry error monitoring enabled');
  }

  logger.info('Starting Amiplore WhatsApp Bot (Meta Cloud API)', {
    nodeVersion: process.version,
    port: PORT,
    cooldownMs: USER_COOLDOWN_MS,
    phoneNumberId: META_PHONE_NUMBER_ID,
  });

  const db = await connectDB();
  userRegistry = new MongoUserStore(db.collection('users'));
  await userRegistry.load();

  app.listen(PORT, '0.0.0.0', () => {
    logger.info('HTTP server listening', { port: PORT });
    isReady = true;
    logger.info('Ready to receive Meta webhooks at POST /webhook');
  });
}

main().catch((error) => {
  logger.error('Fatal error in main', { error: error.message, stack: error.stack });
  process.exit(1);
});
