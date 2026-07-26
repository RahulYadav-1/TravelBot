/**
 * WhatsApp Travel Assistant Bot - Amiplore
 * Using Baileys for reliable WhatsApp connection
 * Enhanced with smart greetings, location awareness, weather, conversation memory,
 * quick actions, save/bookmark, emergency detection, and intelligent responses
 */

import 'dotenv/config';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  makeInMemoryStore,
  fetchLatestBaileysVersion,
} from 'baileys';
import qrcode from 'qrcode-terminal';
import express from 'express';
import pino from 'pino';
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
} from './ai/gemini.js';
import path from 'node:path';
import { TTLMap } from './util/ttlMap.js';
import { PersistentStore } from './util/storage.js';
import { deduplicator } from './util/dedupe.js';
import { reverseGeocode, getLocationDisplay } from './util/geocoding.js';
import { getWeather } from './util/weather.js';
import { extractCity } from './util/cityExtractor.js';
import { parseOptions, extractOrdinalReference, findReferencedOption } from './util/optionParser.js';
import logger from './util/logger.js';

// =============================================================================
// Configuration
// =============================================================================

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_PATH = process.env.DATA_PATH || '/app/data';
const USER_COOLDOWN_MS = parseInt(process.env.USER_COOLDOWN_MS, 10) || 2000;
// 8-hour session window. Long enough that a traveler returning from sightseeing
// still finds their context (location, preferences, history) intact without
// re-sharing. Persistent registry survives beyond this anyway.
const USER_MEMORY_TTL = 8 * 60 * 60 * 1000;
const MAX_CONVERSATION_HISTORY = 14; // Store last 14 messages — keeps option-3 recall window wider

// Baileys logger (silent to reduce noise)
const baileysLogger = pino({ level: 'silent' });

// =============================================================================
// State
// =============================================================================

let isReady = false;
let sock = null;
let pendingQR = null;   // latest QR string, served via /qr for first-time setup
const startTime = Date.now();

// User memory: ephemeral session data (30-min TTL). On miss, hydrated from
// the persistent registry. Holds session-only fields like hasGreeted,
// sessionStartedAt, and the live messageCount.
const userMemory = new TTLMap(USER_MEMORY_TTL);

// Persistent user registry. Survives restarts. Holds long-lived fields:
// savedPlaces, preferences, travelStyle, lastCity, locationData, weather,
// conversationHistory (last N), lastTopic, lastIntent, firstSeenAt, lastSeenAt.
// Default TTL Infinity (no automatic expiry); we manage staleness via lastSeenAt.
const userRegistry = new PersistentStore({
  filePath: path.join(DATA_PATH, 'users.json'),
  defaultTTL: Infinity,
  flushDebounceMs: 500,
});

// User cooldowns: stores lastReplyAt timestamp
const userCooldowns = new TTLMap(USER_COOLDOWN_MS * 2);

// Inflight requests: prevents multiple parallel replies to same user
const inflightRequests = new Map();

// Store for message history (optional, helps with some features)
const store = makeInMemoryStore({ logger: baileysLogger });

// =============================================================================
// Intent & Pattern Detection
// =============================================================================

const INTENTS = {
  greeting: /^(hi|hello|hey|hola|start|begin|namaste|hii+|yo|sup)$/i,
  help: /^(help|menu|options|commands|\?|what can you do)$/i,
  food: /\b(food|eat|restaurant|dining|cuisine|hungry|breakfast|lunch|dinner|cafe|coffee|snack|dessert|drink|bar|pub)\b/i,
  attractions: /\b(visit|see|attraction|sightseeing|temple|museum|park|monument|landmark|tourist|explore|things to do|places)\b/i,
  transport: /\b(transport|taxi|uber|ola|metro|bus|train|airport|auto|rickshaw|how to get|getting around|directions|reach)\b/i,
  shopping: /\b(shop|shopping|mall|market|buy|souvenir|store)\b/i,
  safety: /\b(safe|safety|dangerous|scam|avoid|warning|crime|precaution)\b/i,
  budget: /\b(cheap|budget|free|affordable|expensive|cost|price)\b/i,
  thanks: /^(thanks|thank you|thx|ty|appreciated|cool|nice|awesome|great)$/i,
  emergency: /\b(emergency|help me|police|ambulance|hospital|stolen|lost passport|robbery|attack|accident|fire|danger)\b/i,
  save: /^(save|save this|bookmark|remember this|note this)$/i,
  mySaves: /^(my saves|saved|bookmarks|my bookmarks|my places|saved places)$/i,
};

// Quick action patterns for conversation continuity
const QUICK_ACTIONS = {
  more: /^(more|show more|any more|another|else|other|other options|and|what else)$/i,
  cheaper: /^(cheaper|budget|less expensive|affordable|low cost|inexpensive)$/i,
  closer: /^(closer|nearer|nearby|near me|walking distance)$/i,
  different: /^(different|something else|change|other type|try something else)$/i,
  again: /^(again|repeat|say again|what|huh|sorry|pardon|\?)$/i,
  yes: /^(yes|yeah|yep|sure|ok|okay|go ahead|do it|yup)$/i,
  no: /^(no|nope|nah|not now|later|cancel|stop)$/i,
};

const PREFERENCES = {
  vegetarian: /\b(veg|vegetarian|veggie|no meat|plant based)\b/i,
  vegan: /\b(vegan)\b/i,
  nonVeg: /\b(non-?veg|meat|chicken|fish|seafood|mutton|lamb)\b/i,
  budgetFriendly: /\b(cheap|budget|affordable|low cost|backpacker)\b/i,
  premium: /\b(premium|luxury|expensive|high end|fine dining|upscale)\b/i,
  family: /\b(family|kids|children|child friendly)\b/i,
  solo: /\b(solo|alone|by myself|single)\b/i,
  couple: /\b(couple|romantic|date|anniversary|honeymoon)\b/i,
  group: /\b(friends|group|gang|party|bunch)\b/i,
};

/**
 * Detect intent from message
 */
function detectIntent(text) {
  for (const [intent, pattern] of Object.entries(INTENTS)) {
    if (pattern.test(text)) {
      return intent;
    }
  }
  return null;
}

/**
 * Detect quick action from message
 */
function detectQuickAction(text) {
  for (const [action, pattern] of Object.entries(QUICK_ACTIONS)) {
    if (pattern.test(text)) {
      return action;
    }
  }
  return null;
}

/**
 * Detect and extract preferences
 */
function detectPreferences(text) {
  const prefs = {};

  if (PREFERENCES.vegetarian.test(text)) prefs.dietaryRestriction = 'vegetarian';
  else if (PREFERENCES.vegan.test(text)) prefs.dietaryRestriction = 'vegan';
  else if (PREFERENCES.nonVeg.test(text)) prefs.dietaryRestriction = 'non-vegetarian';

  if (PREFERENCES.budgetFriendly.test(text)) prefs.budget = 'budget-friendly';
  else if (PREFERENCES.premium.test(text)) prefs.budget = 'premium';

  return Object.keys(prefs).length > 0 ? prefs : null;
}

/**
 * Detect travel style from message
 */
function detectTravelStyle(text) {
  if (PREFERENCES.family.test(text)) return 'family';
  if (PREFERENCES.solo.test(text)) return 'solo';
  if (PREFERENCES.couple.test(text)) return 'couple';
  if (PREFERENCES.group.test(text)) return 'group';
  return null;
}

/**
 * Detect city names in text. Uses cityExtractor (known-city set + preposition-led
 * fallback) so cities outside the legacy regex list are still captured.
 */
function detectCity(text) {
  return extractCity(text);
}

/**
 * Detect when a user message is referencing a specific option from the bot's
 * last reply. Returns the matched option body (so we can either show it
 * directly or hand it to Gemini for a deeper response), or null.
 */
function handleOrdinalReference(text, userContext) {
  const lastResponse = getLastBotResponse(userContext);
  const lastResponseHadList = !!(lastResponse && parseOptions(lastResponse).length > 0);

  const ordinal = extractOrdinalReference(text, { lastResponseHadList });
  if (!ordinal) return null;

  const details = lastResponse ? findReferencedOption(lastResponse, text) : null;
  if (details) {
    // Hand this to Gemini so it can EXPAND on the option (more depth, current
    // info via search) rather than just re-quoting. The previous code just
    // re-quoted, which is what made continuity feel "weak".
    return {
      kind: 'expand',
      ordinal,
      optionText: details,
    };
  }

  if (lastResponse) {
    return {
      kind: 'clarify',
      ordinal,
    };
  }

  return null;
}

// =============================================================================
// Conversation History Management
// =============================================================================

/**
 * Add message to conversation history
 */
function addToHistory(userContext, role, text) {
  if (!userContext.conversationHistory) {
    userContext.conversationHistory = [];
  }

  userContext.conversationHistory.push({
    role,
    text,
    timestamp: Date.now(),
  });

  // Keep only last N messages
  if (userContext.conversationHistory.length > MAX_CONVERSATION_HISTORY) {
    userContext.conversationHistory = userContext.conversationHistory.slice(-MAX_CONVERSATION_HISTORY);
  }
}

/**
 * Get last bot response for "again" action
 */
function getLastBotResponse(userContext) {
  if (!userContext.conversationHistory) return null;

  for (let i = userContext.conversationHistory.length - 1; i >= 0; i--) {
    if (userContext.conversationHistory[i].role === 'assistant') {
      return userContext.conversationHistory[i].text;
    }
  }
  return null;
}

/**
 * Get last topic discussed
 */
function getLastTopic(userContext) {
  if (!userContext.conversationHistory) return null;

  // Look for last user message that had a clear topic
  for (let i = userContext.conversationHistory.length - 1; i >= 0; i--) {
    const msg = userContext.conversationHistory[i];
    if (msg.role === 'user') {
      const intent = detectIntent(msg.text);
      if (intent && !['greeting', 'help', 'thanks'].includes(intent)) {
        return intent;
      }
    }
  }
  return null;
}

// =============================================================================
// Save/Bookmark Feature
// =============================================================================

/**
 * Save last suggestion to user's bookmarks
 */
function saveLastSuggestion(userContext) {
  if (!userContext.conversationHistory || userContext.conversationHistory.length === 0) {
    return null;
  }

  // Find last bot response
  const lastBot = getLastBotResponse(userContext);
  if (!lastBot) return null;

  // Extract a meaningful summary (first 100 chars or first sentence)
  let summary = lastBot;
  const firstSentenceEnd = lastBot.search(/[.!?]\s/);
  if (firstSentenceEnd > 20 && firstSentenceEnd < 150) {
    summary = lastBot.substring(0, firstSentenceEnd + 1);
  } else if (lastBot.length > 100) {
    summary = lastBot.substring(0, 100) + '...';
  }

  if (!userContext.savedPlaces) {
    userContext.savedPlaces = [];
  }

  // Don't save duplicates
  if (!userContext.savedPlaces.includes(summary)) {
    userContext.savedPlaces.push(summary);
    return summary;
  }

  return null;
}

// =============================================================================
// Baileys WhatsApp Connection
// =============================================================================

async function connectToWhatsApp() {
  const authPath = `${DATA_PATH}/baileys_auth`;
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const { version } = await fetchLatestBaileysVersion();

  logger.info('Connecting to WhatsApp', { version, authPath });

  sock = makeWASocket({
    version,
    logger: baileysLogger,
    auth: state,
    printQRInTerminal: false, // We'll handle QR ourselves
    browser: ['Amiplore', 'Chrome', '120.0.0'],
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 30000,
    markOnlineOnConnect: true,
    syncFullHistory: false,
  });

  // Bind store to socket events
  store.bind(sock.ev);

  // Handle connection updates
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // QR Code received
    if (qr) {
      pendingQR = qr;
      logger.info('QR Code received - scan with WhatsApp (also available at GET /qr)');
      console.log('\n========== SCAN THIS QR CODE ==========\n');
      qrcode.generate(qr, { small: true });
      console.log('\n========================================\n');
    }

    // Connection opened
    if (connection === 'open') {
      isReady = true;
      logger.info('WhatsApp connected successfully!');
    }

    // Connection closed
    if (connection === 'close') {
      isReady = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      logger.warn('WhatsApp connection closed', {
        statusCode,
        shouldReconnect,
        error: lastDisconnect?.error?.message,
      });

      if (shouldReconnect) {
        logger.info('Reconnecting in 5 seconds...');
        setTimeout(connectToWhatsApp, 5000);
      } else {
        logger.error('Logged out from WhatsApp. Please delete auth folder and restart to re-scan QR.');
      }
    }
  });

  // Save credentials on update
  sock.ev.on('creds.update', saveCreds);

  // Handle incoming messages
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      await handleMessage(msg);
    }
  });

  return sock;
}

// =============================================================================
// Message Handling
// =============================================================================

async function handleMessage(msg) {
  try {
    // Ignore if no message content
    if (!msg.message) return;

    // Get sender JID
    const jid = msg.key.remoteJid;

    // Ignore group messages
    if (jid.includes('@g.us')) {
      logger.debug('Ignoring group message', { from: jid });
      return;
    }

    // Ignore status updates
    if (jid === 'status@broadcast') return;

    // Ignore messages from self
    if (msg.key.fromMe) return;

    const messageId = msg.key.id;
    const userId = jid;

    logger.info('Received message', {
      from: userId,
      messageId,
    });

    // Deduplication check
    if (deduplicator.checkAndMark(messageId)) {
      logger.debug('Skipping duplicate message', { messageId });
      return;
    }

    // Per-user serial queue. Each new message chains after the prior one's
    // settlement so we never produce two replies in parallel for the same user.
    // We always update inflightRequests with a "tail" promise that resolves
    // when the chain is idle, and we delete the entry only when this exact
    // tail is still the current one — so concurrent inserts can't orphan it.
    const prior = inflightRequests.get(userId) || Promise.resolve();
    const tail = prior
      .catch(() => { /* prior errors already logged below */ })
      .then(() => processMessage(msg, userId))
      .catch((error) => {
        logger.error('processMessage failed', {
          userId,
          error: error.message,
          stack: error.stack,
        });
      });
    inflightRequests.set(userId, tail);
    tail.finally(() => {
      // Only clear if we're still the current tail (no newer message chained on top).
      if (inflightRequests.get(userId) === tail) {
        inflightRequests.delete(userId);
      }
    });
  } catch (error) {
    logger.error('Error handling message', {
      error: error.message,
      stack: error.stack,
    });
  }
}

async function processMessage(msg, userId) {
  // Apply cooldown
  const lastReplyAt = userCooldowns.get(userId);
  if (lastReplyAt) {
    const elapsed = Date.now() - lastReplyAt;
    if (elapsed < USER_COOLDOWN_MS) {
      const waitTime = USER_COOLDOWN_MS - elapsed;
      logger.debug('Applying cooldown', { userId, waitMs: waitTime });
      await sleep(waitTime);
    }
  }

  // Get or create user context
  let userContext = userMemory.get(userId) || {};
  const isFirstEverMessage = !userRegistry.has(userId);
  const registryData = userRegistry.get(userId) || {};

  // Initialize new session if needed. Hydrates from the persistent registry
  // so a returning user (after process restart, deploy, or session expiry)
  // sees their saved places, preferences, location, and recent conversation.
  if (!userContext.sessionStartedAt) {
    userContext = {
      ...userContext,
      sessionStartedAt: Date.now(),
      isNewUser: isFirstEverMessage,
      messageCount: 0,
      hasGreeted: false,
      conversationHistory: userContext.conversationHistory || registryData.conversationHistory || [],
      savedPlaces: registryData.savedPlaces || [],
      preferences: { ...userContext.preferences, ...registryData.preferences },
      travelStyle: userContext.travelStyle || registryData.travelStyle,
      lastCity: userContext.lastCity || registryData.lastCity,
      locationData: userContext.locationData || registryData.locationData,
      weather: userContext.weather || registryData.weather,
      lastTopic: userContext.lastTopic || registryData.lastTopic,
      lastIntent: userContext.lastIntent || registryData.lastIntent,
    };

    // On a new session, re-anchor lastCity to the GPS city so a city the user
    // mentioned in a PREVIOUS session doesn't bleed into this one and cause
    // buildContext to treat an unrelated city as the active recommendation anchor.
    const gpsCity = userContext.locationData?.city;
    if (gpsCity && userContext.lastCity !== gpsCity) {
      userContext.lastCity = gpsCity;
    }

    // Register user (seed with full context shape so subsequent reads are stable)
    if (isFirstEverMessage) {
      userRegistry.set(userId, {
        firstSeenAt: Date.now(),
        savedPlaces: [],
        preferences: {},
      });
      logger.info('New user registered', { userId });
    }
  }

  // Increment message count
  userContext.messageCount = (userContext.messageCount || 0) + 1;

  let reply;

  // Extract message content
  const messageContent = msg.message;

  // Handle different message types
  if (messageContent.conversation || messageContent.extendedTextMessage) {
    // Text message
    const text = messageContent.conversation || messageContent.extendedTextMessage?.text;
    reply = await handleTextMessage(text, userContext, isFirstEverMessage);
  } else if (messageContent.locationMessage) {
    // Location message
    reply = await handleLocationMessage(messageContent.locationMessage, userContext, userId);
  } else {
    // Unsupported message type
    reply = handleUnsupportedMessage(messageContent);
  }

  // Send reply
  if (reply) {
    // Add bot response to history
    addToHistory(userContext, 'assistant', reply);

    // Persist context BEFORE sending. If WhatsApp send fails (network, disconnect),
    // we still want the location/preferences/history captured this turn to survive.
    persistUserContext(userId, userContext);
    userCooldowns.set(userId, Date.now());

    await sock.sendMessage(userId, { text: reply });

    logger.info('Sent reply', {
      to: userId,
      replyLength: reply.length,
      messageCount: userContext.messageCount,
      hasLocation: !!userContext.locationData,
      lastCity: userContext.lastCity || null,
    });
  } else {
    // No reply but the user message still updated context (preferences, lastCity, etc).
    // Persist so we don't drop those side-effects and so lastSeenAt stays fresh.
    persistUserContext(userId, userContext);
  }
}

async function handleTextMessage(text, userContext, isFirstEverMessage) {
  text = text?.trim();

  if (!text) {
    return getFallbackMessage(!!userContext.locationData);
  }

  // Add user message to history
  addToHistory(userContext, 'user', text);

  // Detect patterns
  const intent = detectIntent(text);
  const quickAction = detectQuickAction(text);
  const detectedCity = detectCity(text);
  const detectedPrefs = detectPreferences(text);
  const travelStyle = detectTravelStyle(text);

  // Handle explicit ordinal follow-up requests like "option 3", "third choice",
  // or just "3" after a numbered reply. We hand the matched option to Gemini so
  // it can EXPAND with more detail, rather than just re-quoting the prior text.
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

  // Update context with detected info
  if (intent && !['greeting', 'help', 'thanks'].includes(intent)) {
    userContext.lastIntent = intent;
    userContext.lastTopic = intent;
  }
  if (detectedCity) {
    userContext.lastCity = detectedCity;
  }
  if (detectedPrefs) {
    userContext.preferences = { ...userContext.preferences, ...detectedPrefs };
  }
  if (travelStyle) {
    userContext.travelStyle = travelStyle;
  }

  logger.debug('Message analysis', {
    intent,
    quickAction,
    detectedCity,
    detectedPrefs,
    travelStyle,
    messageCount: userContext.messageCount,
  });

  // ==========================================================================
  // Handle Emergency - highest priority
  // ==========================================================================
  if (intent === 'emergency') {
    const country = userContext.locationData?.country || 'India';
    return getEmergencyResponse(country);
  }

  // ==========================================================================
  // Handle Save/Bookmark
  // ==========================================================================
  if (intent === 'save') {
    const saved = saveLastSuggestion(userContext);
    if (saved) {
      return `Saved! 📌\n\nI've bookmarked: "${saved.substring(0, 50)}..."\n\nType "my saves" to see all your bookmarks.`;
    }
    return "Nothing to save yet! Ask me for a recommendation first, then say 'save this' to bookmark it.";
  }

  if (intent === 'mySaves') {
    return getSavedPlacesResponse(userContext.savedPlaces);
  }

  // ==========================================================================
  // Handle Quick Actions (more, cheaper, closer, again, different)
  // ==========================================================================
  if (quickAction) {
    const lastTopic = getLastTopic(userContext);

    if (quickAction === 'again') {
      const lastResponse = getLastBotResponse(userContext);
      if (lastResponse) {
        return lastResponse;
      }
      return "I haven't suggested anything yet. What are you looking for?";
    }

    if (quickAction === 'yes' || quickAction === 'no') {
      // Pass through to Gemini for context-aware handling
      return getTravelReply({ text, userContext });
    }

    // For more/cheaper/closer/different, modify the request
    if (lastTopic) {
      const modifiedText = `[USER WANTS ${quickAction.toUpperCase()} OPTIONS] - Previous topic was ${lastTopic}. User said: "${text}"`;
      return getTravelReply({ text: modifiedText, userContext });
    }

    return "What would you like more/different options for? Tell me what you're looking for!";
  }

  // ==========================================================================
  // Handle Greetings - with anti-repeat logic
  // ==========================================================================
  if (intent === 'greeting') {
    // Only do full greeting on first message of session
    if (userContext.messageCount === 1 && !userContext.hasGreeted) {
      userContext.hasGreeted = true;

      if (isFirstEverMessage) {
        return getWelcomeMessage({
          hasLocation: !!userContext.locationData,
          locationData: userContext.locationData,
        });
      } else {
        return getWelcomeBackMessage({
          hasLocation: !!userContext.locationData,
          locationData: userContext.locationData,
        });
      }
    }

    // For subsequent greetings, just be casual
    userContext.hasGreeted = true;
    return getTravelReply({
      text: '[User said hello again - respond casually without formal greeting, just ask how you can help]',
      userContext,
    });
  }

  // Mark as greeted if any message is processed
  if (!userContext.hasGreeted && userContext.messageCount > 0) {
    userContext.hasGreeted = true;
  }

  // ==========================================================================
  // Handle Help
  // ==========================================================================
  if (intent === 'help') {
    const locationDisplay = getLocationDisplay(userContext.locationData);
    return getHelpMenu(locationDisplay);
  }

  // ==========================================================================
  // Handle Thanks - short response
  // ==========================================================================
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

  // ==========================================================================
  // Regular Query - send to Gemini with full context
  // ==========================================================================
  return getTravelReply({ text, userContext });
}

async function handleLocationMessage(location, userContext, userId) {
  if (!location || typeof location.degreesLatitude !== 'number') {
    return "I received a location but couldn't read the coordinates. Could you try sharing again?";
  }

  const latitude = location.degreesLatitude;
  const longitude = location.degreesLongitude;
  const isUpdate = !!userContext.locationData;

  logger.info('Processing location', {
    lat: latitude.toFixed(4),
    lng: longitude.toFixed(4),
    isUpdate,
  });

  // Reverse geocode the location
  const locationData = await reverseGeocode(latitude, longitude);

  // Fetch weather for the location
  const weather = await getWeather(latitude, longitude);

  // Always sync lastCity from GPS when we have a resolved city name.
  // Without this, a stale text-mentioned city (e.g. "Delhi" from a previous
  // message) would override the GPS city anchor in buildContext even after the
  // user physically shares their Mumbai coordinates.
  if (locationData?.city) {
    userContext.lastCity = locationData.city;
  }

  // If the user has moved cities, the prior conversation history is stale —
  // it would inject the OLD city's recommendations into every future prompt
  // and the model would keep recommending places from the wrong city. Drop
  // it. Saved places, preferences, and travelStyle stay (those are not
  // location-specific to the same degree).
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

  // Update user context
  userContext.locationData = locationData;
  userContext.weather = weather;

  // Persist IMMEDIATELY upon receipt. If the AI reply later fails or the bot
  // crashes before sending, we must not lose the user's freshly-shared location.
  if (userId) {
    persistUserContext(userId, userContext);
  }

  // Log weather if available
  if (weather) {
    logger.info('Weather fetched', {
      temp: weather.temperature,
      condition: weather.condition,
    });
  }

  // Generate response
  return handleLocationReceived({
    locationData,
    userContext,
    isUpdate,
  });
}

function handleUnsupportedMessage(messageContent) {
  const types = Object.keys(messageContent);
  let typeName = 'that type of message';

  if (types.includes('imageMessage')) typeName = 'image';
  else if (types.includes('videoMessage')) typeName = 'video';
  else if (types.includes('audioMessage')) typeName = 'voice message';
  else if (types.includes('documentMessage')) typeName = 'document';
  else if (types.includes('stickerMessage')) typeName = 'sticker';
  else if (types.includes('contactMessage')) typeName = 'contact';

  return `Thanks for the ${typeName}! 📱

For now, I work best with:
💬 Text messages - Ask me anything about travel
📍 Location - Share your location for local recommendations

How can I help with your travel plans?`;
}

// =============================================================================
// Helper Functions
// =============================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Mirror user context into both the short-lived session memory and the long-lived
 * registry. Centralised so every save site captures the same fields.
 */
function persistUserContext(userId, userContext) {
  userMemory.set(userId, userContext);
  const currentRegistry = userRegistry.get(userId) || {};
  userRegistry.set(userId, {
    ...currentRegistry,
    lastSeenAt: Date.now(),
    savedPlaces: userContext.savedPlaces,
    preferences: userContext.preferences,
    travelStyle: userContext.travelStyle,
    lastCity: userContext.lastCity,
    locationData: userContext.locationData,
    weather: userContext.weather,
    lastTopic: userContext.lastTopic,
    lastIntent: userContext.lastIntent,
    // Persist conversation history so continuity survives restarts.
    // MAX_CONVERSATION_HISTORY already caps the array length upstream.
    conversationHistory: userContext.conversationHistory || [],
  });
}

// =============================================================================
// Express Health Server
// =============================================================================

const app = express();

app.get('/', (req, res) => {
  res.send('Amiplore WhatsApp Bot is running! 🌍');
});

// Serves the latest WhatsApp QR code as an HTML page with an embedded image.
// Open this in a browser during first-time setup to scan without needing terminal access.
// Once connected (isReady = true) this endpoint returns 204 No Content.
app.get('/qr', async (req, res) => {
  if (isReady) {
    return res.status(204).send();
  }
  if (!pendingQR) {
    return res.status(503).send('QR not yet generated — bot is still starting up. Refresh in a few seconds.');
  }
  try {
    const qrLib = await import('qrcode');
    const imgDataUrl = await qrLib.default.toDataURL(pendingQR, { width: 300, margin: 2 });
    res.send(`<!DOCTYPE html><html><head><title>Amiplore QR</title>
<meta http-equiv="refresh" content="20">
<style>body{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;font-family:sans-serif;background:#f5f5f5}
img{border:8px solid #25D366;border-radius:12px}p{color:#555;margin-top:16px}</style></head>
<body><h2>Scan with WhatsApp</h2>
<img src="${imgDataUrl}" alt="WhatsApp QR Code"/>
<p>Page auto-refreshes every 20s. Once scanned, this page shows no QR.</p></body></html>`);
  } catch {
    // qrcode npm package not installed — fall back to plain text
    res.type('text').send(`QR data (paste into a QR generator):\n\n${pendingQR}`);
  }
});

app.get('/health', (req, res) => {
  const queueStats = getQueueStats();

  res.json({
    status: 'ok',
    ready: isReady,
    uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
    timestamp: new Date().toISOString(),
    stats: {
      activeSessions: userMemory.size,
      registeredUsers: userRegistry.size,
      dedupeEntries: deduplicator.size,
      aiQueue: queueStats,
    },
  });
});

// =============================================================================
// Graceful Shutdown
// =============================================================================

async function shutdown(signal) {
  logger.info('Shutdown signal received', { signal });

  // Render gives us 30s to exit cleanly. Hard-kill ourselves at 25s so we never
  // trail beyond that window even if Baileys.logout() hangs on a dead socket.
  const hardKill = setTimeout(() => {
    logger.error('Shutdown took too long, forcing exit');
    process.exit(1);
  }, 25_000);
  hardKill.unref();

  // Persist FIRST so we never lose state to a hung sock.logout below.
  try {
    userRegistry.flushSync();
    logger.info('User registry flushed', { users: userRegistry.size });
  } catch (error) {
    logger.error('Failed to flush user registry', { error: error.message });
  }

  if (sock) {
    try {
      // Close the WebSocket WITHOUT calling logout() — logout() deregisters the
      // device on WhatsApp's servers, forcing a QR re-scan on next startup.
      // We just want to drop the TCP connection; auth state is already on disk.
      sock.ev.removeAllListeners();
      sock.ws?.close();
      logger.info('WhatsApp socket closed');
    } catch (error) {
      logger.warn('Socket close skipped', { error: error.message });
    }
  }

  userMemory.destroy();
  userRegistry.destroy();
  deduplicator.destroy();

  logger.info('Cleanup complete, exiting');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception', {
    error: error.message,
    stack: error.stack,
  });
  // Best-effort flush before crashing so we don't lose recent writes.
  try { userRegistry.flushSync(); } catch (_) { /* already crashing */ }
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection', {
    reason: reason?.message || reason,
  });
});

// =============================================================================
// Main
// =============================================================================

async function main() {
  logger.info('Starting Amiplore WhatsApp Bot (Baileys)', {
    nodeVersion: process.version,
    port: PORT,
    dataPath: DATA_PATH,
    cooldownMs: USER_COOLDOWN_MS,
  });

  // Load persistent user state BEFORE serving any traffic so returning users
  // are recognised on the very first message after a restart.
  userRegistry.load();
  logger.info('User registry loaded', { users: userRegistry.size });

  app.listen(PORT, '0.0.0.0', () => {
    logger.info('Health server listening', { port: PORT });
  });

  try {
    await connectToWhatsApp();
    logger.info('WhatsApp connection initiated');
  } catch (error) {
    logger.error('Failed to connect to WhatsApp', {
      error: error.message,
    });
    // Retry connection
    setTimeout(connectToWhatsApp, 5000);
  }
}

main().catch((error) => {
  logger.error('Fatal error in main', { error: error.message });
  process.exit(1);
});
