/**
 * Pure pattern-detection functions extracted for testability.
 * No side effects, no external imports — safe to import in tests.
 */

// =============================================================================
// Pattern Constants
// =============================================================================

export const INTENTS = {
  greeting: /^(hi|hello|hey|hola|start|begin|namaste|hii+|yo|sup)$/i,
  help: /^(help|menu|options|commands|\?|what can you do)$/i,
  food: /\b(food|eat|restaurant|dining|cuisine|hungry|breakfast|lunch|dinner|cafe|coffee|snack|dessert|drink|bar|pub)\b/i,
  attractions: /\b(visit|see|attraction|sightseeing|temple|museum|park|monument|landmark|tourist|explore|things to do|places)\b/i,
  transport: /\b(transport|taxi|uber|ola|metro|bus|train|airport|auto|rickshaw|how to get|getting around|directions|reach)\b/i,
  shopping: /\b(shop|shopping|mall|market|buy|souvenir|store)\b/i,
  safety: /\b(safe|safety|dangerous|scam|avoid|warning|crime|precaution)\b/i,
  budget: /\b(cheap|budget|free|affordable|expensive|cost|price)\b/i,
  thanks: /^(thanks|thank you|thx|ty)[!.,\s]*$/i,
  emergency: /\b(emergency|help me|police|ambulance|hospital|stolen|lost passport|robbery|attack|accident|fire|danger)\b/i,
  save: /^(save|save this|bookmark|remember this|note this)$/i,
  mySaves: /^(my saves|saved|bookmarks|my bookmarks|my places|saved places)$/i,
  thumbsUp: /^(👍|helpful|that helped|spot on|perfect|nailed it|love it|loved it)$/i,
  thumbsDown: /^(👎|not helpful|didn't help|wrong recommendation|bad suggestion|unhelpful)$/i,
};

export const QUICK_ACTIONS = {
  more: /^(more|show more|any more|another|other options?|what else)\b/i,
  cheaper: /^(cheaper|budget|less expensive|affordable|low cost|inexpensive)\b/i,
  closer: /^(closer|nearer|nearby|near me|walking distance)\b/i,
  different: /^(different|something else|change|other type|try something else)\b/i,
  again: /^(again|repeat|say again|sorry|pardon)\b/i,
  yes: /^(yes|yeah|yep|sure|ok|okay|go ahead|do it|yup)\b/i,
  no: /^(no|nope|nah|not now|later|cancel)\b/i,
};

export const PREFERENCES = {
  vegetarian: /\b(veg|vegetarian|veggie|no meat|plant based)\b/i,
  vegan: /\b(vegan)\b/i,
  nonVeg: /\b(non-?veg|meat|chicken|fish|seafood|mutton|lamb)\b/i,
  jain: /\b(jain|no onion|no garlic|without onion|without garlic)\b/i,
  glutenFree: /\bgluten.?free\b/i,
  halal: /\bhalal\b/i,
  budgetFriendly: /\b(cheap|budget|affordable|low cost|backpacker)\b/i,
  premium: /\b(premium|luxury|expensive|high end|fine dining|upscale)\b/i,
  family: /\b(family|kids|children|child friendly)\b/i,
  solo: /\b(solo|alone|by myself|single)\b/i,
  couple: /\b(couple|romantic|date|anniversary|honeymoon)\b/i,
  group: /\b(friends|group|gang|party|bunch)\b/i,
};

export const CUISINE_PATTERNS = [
  [/\b(north[\s-]?indian|punjabi|mughlai|dhaba)\b/i, 'north-indian'],
  [/\b(south[\s-]?indian|udupi|chettinad|kerala|dosa|idli|sambar)\b/i, 'south-indian'],
  [/\b(chinese|indo-?chinese|manchurian|hakka)\b/i, 'chinese'],
  [/\b(italian|pasta|pizza|risotto)\b/i, 'italian'],
  [/\b(mexican|tex-?mex|burrito|taco)\b/i, 'mexican'],
  [/\b(thai|pad thai|tom yum)\b/i, 'thai'],
  [/\b(japanese|sushi|ramen|tempura)\b/i, 'japanese'],
  [/\b(seafood|fish|prawns|lobster|crab|shrimp)\b/i, 'seafood'],
  [/\b(street food|chaat|pani puri|golgappa|bhelpuri)\b/i, 'street-food'],
  [/\b(continental|european|french|mediterranean)\b/i, 'continental'],
  [/\b(biryani|dum biryani)\b/i, 'biryani'],
  [/\b(cafe|coffee|bakery|brunch)\b/i, 'cafe'],
];

export const INTEREST_KEYWORDS = {
  rooftop: /\brooftop\b/i,
  beach: /\bbeach\b/i,
  nightlife: /\b(bar|pub|nightclub|night[\s-]?life|party|live music)\b/i,
  luxury: /\b(luxury|5[\s-]?star|five[\s-]?star|premium|high[\s-]?end)\b/i,
  budget: /\b(budget|cheap|affordable|backpacker)\b/i,
  cultural: /\b(temple|museum|heritage|culture|history|fort|palace)\b/i,
  outdoor: /\b(trek|hike|hiking|adventure|outdoor|nature|waterfall)\b/i,
  cafe: /\b(cafe|coffee|brunch|bakery|dessert)\b/i,
};

// =============================================================================
// Detection Functions
// =============================================================================

export function detectIntent(text) {
  for (const [intent, pattern] of Object.entries(INTENTS)) {
    if (pattern.test(text)) return intent;
  }
  return null;
}

export function detectQuickAction(text) {
  for (const [action, pattern] of Object.entries(QUICK_ACTIONS)) {
    if (pattern.test(text)) return action;
  }
  return null;
}

export function detectCuisines(text) {
  const found = [];
  for (const [pattern, cuisine] of CUISINE_PATTERNS) {
    if (pattern.test(text) && !found.includes(cuisine)) found.push(cuisine);
  }
  return found;
}

export function detectPreferences(text) {
  const prefs = {};
  const dietary = [];

  if (PREFERENCES.vegan.test(text)) dietary.push('vegan');
  else if (PREFERENCES.vegetarian.test(text)) dietary.push('vegetarian');
  else if (PREFERENCES.nonVeg.test(text)) dietary.push('non-vegetarian');

  if (PREFERENCES.jain.test(text)) dietary.push('jain');
  if (PREFERENCES.glutenFree.test(text)) dietary.push('gluten-free');
  if (PREFERENCES.halal.test(text)) dietary.push('halal');

  if (dietary.length > 0) prefs.dietary = dietary;

  if (PREFERENCES.budgetFriendly.test(text)) prefs.budget = 'budget-friendly';
  else if (PREFERENCES.premium.test(text)) prefs.budget = 'premium';

  const cuisines = detectCuisines(text);
  if (cuisines.length > 0) prefs.cuisines = cuisines;

  return Object.keys(prefs).length > 0 ? prefs : null;
}

export function detectTravelStyle(text) {
  if (PREFERENCES.family.test(text)) return 'family';
  if (PREFERENCES.solo.test(text)) return 'solo';
  if (PREFERENCES.couple.test(text)) return 'couple';
  if (PREFERENCES.group.test(text)) return 'group';
  return null;
}

/**
 * Returns 'hindi' | 'hinglish' | 'english'.
 */
export function detectLanguage(text) {
  if (/[ऀ-ॿ]/.test(text)) return 'hindi';
  if (/\b(kya|hai|hain|mujhe|nahi|kahan|batao|chahiye|yahan|karo|kal|aaj|abhi|accha|theek|bhai|yaar|saste|sasta|khana|milega|milta|btao|pta|pata|lgta|lagta|bahut|zyada|kaafi|dekho|dikhao|ghumna)\b/i.test(text)) return 'hinglish';
  return 'english';
}

export function updateInterestHistory(text, intent, userContext) {
  if (!userContext.interestedIn) userContext.interestedIn = {};
  const inc = key => { userContext.interestedIn[key] = (userContext.interestedIn[key] || 0) + 1; };

  const intentTopics = { food: 'food', attractions: 'sightseeing', transport: 'transport', shopping: 'shopping' };
  if (intent && intentTopics[intent]) inc(intentTopics[intent]);

  for (const [key, pattern] of Object.entries(INTEREST_KEYWORDS)) {
    if (pattern.test(text)) inc(key);
  }

  for (const cuisine of detectCuisines(text)) {
    inc(cuisine);
  }
}

// =============================================================================
// General Helpers
// =============================================================================

/** Haversine distance between two GPS points, in km. */
export function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Format milliseconds to "2d 3h 15m" or "45m 30s". */
export function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}d ${h % 24}h ${m % 60}m`;
  if (h > 0) return `${h}h ${m % 60}m`;
  return `${m}m ${s % 60}s`;
}

/**
 * Returns true for the Gemini error fallback strings so they're never stored
 * in conversation history.
 */
export function isAIError(text) {
  return (
    text.startsWith('I am handling a high volume') ||
    text.startsWith("I couldn't find a safe answer") ||
    text.startsWith('I had trouble reaching my data source')
  );
}

/**
 * Detect when the user has asked for an explicit number of options.
 * Returns the integer (1-10) or null.
 */
const WORD_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  single: 1,
};
const NUMBER_TOKEN = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|single)';
const COUNT_PATTERNS = [
  new RegExp(`\\b(?:give\\s+(?:me\\s+)?|list|show|recommend|suggest|find|get\\s+(?:me\\s+)?|need|want|share|name|tell\\s+me)\\s+${NUMBER_TOKEN}\\b`, 'i'),
  new RegExp(`\\btop\\s+${NUMBER_TOKEN}\\b`, 'i'),
  new RegExp(`\\bbest\\s+${NUMBER_TOKEN}\\b`, 'i'),
  new RegExp(`\\bjust\\s+${NUMBER_TOKEN}\\b`, 'i'),
  new RegExp(`\\bonly\\s+${NUMBER_TOKEN}\\b`, 'i'),
  new RegExp(`\\b${NUMBER_TOKEN}\\s+(?:best|top|good|great|recommended|popular|options?|places?|spots?|restaurants?|hotels?|cafes?|bars?|picks?|choices?|recommendations?|suggestions?)\\b`, 'i'),
];

function tokenToInt(token) {
  if (!token) return null;
  const lower = String(token).toLowerCase();
  if (WORD_NUMBERS[lower]) return WORD_NUMBERS[lower];
  const n = parseInt(lower, 10);
  return Number.isFinite(n) ? n : null;
}

export function detectRequestedCount(text) {
  if (!text || typeof text !== 'string') return null;
  let best = null;
  for (const re of COUNT_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const n = tokenToInt(m[1]);
    if (n === null || n < 1 || n > 10) continue;
    if (best === null || n < best) best = n;
  }
  return best;
}

/**
 * Strip markdown that WhatsApp can't render.
 * Preserves *single-asterisk* bold and raw URLs.
 */
export function cleanMarkdown(text) {
  if (!text) return text;
  text = text.replace(/^\s*#{1,6}\s+/gm, '');
  text = text.replace(/\*\*([^*\n]{1,120})\*\*/g, '*$1*');
  text = text.replace(/\[([^\]]{1,80})\]\((https?:\/\/[^\s)]+)\)/g, '$1 $2');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

/**
 * Detect if a query is asking for a multi-day itinerary so we can bypass
 * the count contract (which doesn't make sense for day-by-day plans).
 */
export function isItineraryQuery(text) {
  if (!text) return false;
  return /\b(\d+[\s-]?day|day[\s-]?\d+|itinerary|trip plan|travel plan|full day|week[\s-]?long|weekend plan|schedule)\b/i.test(text);
}
