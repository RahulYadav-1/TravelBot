/**
 * Core unit tests for Amiplore bot logic.
 * Uses Node.js built-in test runner (node:test) — no extra dependencies.
 *
 * Run: npm test
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  detectIntent,
  detectQuickAction,
  detectPreferences,
  detectCuisines,
  detectTravelStyle,
  detectLanguage,
  haversineDistance,
  formatUptime,
  isAIError,
  detectRequestedCount,
  cleanMarkdown,
  isItineraryQuery,
  updateInterestHistory,
} from '../src/util/patterns.js';

// =============================================================================
// detectIntent
// =============================================================================

describe('detectIntent', () => {
  test('recognises greeting variants', () => {
    assert.equal(detectIntent('hi'), 'greeting');
    assert.equal(detectIntent('Hello'), 'greeting');
    assert.equal(detectIntent('namaste'), 'greeting');
    assert.equal(detectIntent('hii'), 'greeting');
  });

  test('recognises food intent', () => {
    assert.equal(detectIntent('I want food'), 'food');
    assert.equal(detectIntent('best restaurant near me'), 'food');
    assert.equal(detectIntent('hungry'), 'food');
  });

  test('recognises emergency intent', () => {
    assert.equal(detectIntent('help me police'), 'emergency');
    assert.equal(detectIntent('lost passport emergency'), 'emergency');
  });

  test('returns null for unknown text', () => {
    assert.equal(detectIntent('xyzzy42'), null);
    assert.equal(detectIntent(''), null);
  });

  test('thumbsUp and thumbsDown intents', () => {
    assert.equal(detectIntent('👍'), 'thumbsUp');
    assert.equal(detectIntent('helpful'), 'thumbsUp');
    assert.equal(detectIntent('👎'), 'thumbsDown');
    assert.equal(detectIntent('not helpful'), 'thumbsDown');
  });

  test('save and mySaves intents', () => {
    assert.equal(detectIntent('save this'), 'save');
    assert.equal(detectIntent('my saves'), 'mySaves');
    assert.equal(detectIntent('my bookmarks'), 'mySaves');
  });
});

// =============================================================================
// detectQuickAction
// =============================================================================

describe('detectQuickAction', () => {
  test('recognises "more" variants', () => {
    assert.equal(detectQuickAction('more'), 'more');
    assert.equal(detectQuickAction('show more'), 'more');
    assert.equal(detectQuickAction('what else'), 'more');
  });

  test('recognises "cheaper" variants', () => {
    assert.equal(detectQuickAction('cheaper'), 'cheaper');
    assert.equal(detectQuickAction('budget option'), 'cheaper');
  });

  test('recognises "again"', () => {
    assert.equal(detectQuickAction('again'), 'again');
    assert.equal(detectQuickAction('repeat'), 'again');
  });

  test('returns null for regular text', () => {
    assert.equal(detectQuickAction('what are the best biryani places'), null);
  });
});

// =============================================================================
// detectPreferences
// =============================================================================

describe('detectPreferences', () => {
  test('detects vegetarian preference', () => {
    const p = detectPreferences('I am vegetarian');
    assert.deepEqual(p.dietary, ['vegetarian']);
  });

  test('detects vegan preference', () => {
    const p = detectPreferences('I am vegan');
    assert.deepEqual(p.dietary, ['vegan']);
  });

  test('vegan takes precedence over veg keyword', () => {
    const p = detectPreferences('completely vegan please');
    assert.deepEqual(p.dietary, ['vegan']);
  });

  test('detects jain in addition to vegetarian', () => {
    const p = detectPreferences('veg and jain food please');
    assert.ok(p.dietary.includes('vegetarian'));
    assert.ok(p.dietary.includes('jain'));
  });

  test('detects budget preference', () => {
    const p = detectPreferences('looking for cheap eats');
    assert.equal(p.budget, 'budget-friendly');
  });

  test('detects premium preference', () => {
    const p = detectPreferences('luxury dining experience');
    assert.equal(p.budget, 'premium');
  });

  test('returns null when no preferences detected', () => {
    assert.equal(detectPreferences('show me attractions'), null);
  });
});

// =============================================================================
// detectCuisines
// =============================================================================

describe('detectCuisines', () => {
  test('detects north indian', () => {
    assert.ok(detectCuisines('I want north indian food').includes('north-indian'));
  });

  test('detects biryani', () => {
    assert.ok(detectCuisines('best biryani in the city').includes('biryani'));
  });

  test('detects multiple cuisines', () => {
    const result = detectCuisines('either Italian pasta or Japanese sushi');
    assert.ok(result.includes('italian'));
    assert.ok(result.includes('japanese'));
  });

  test('returns empty array for no match', () => {
    assert.deepEqual(detectCuisines('something for dinner'), []);
  });
});

// =============================================================================
// detectTravelStyle
// =============================================================================

describe('detectTravelStyle', () => {
  test('detects solo', () => {
    assert.equal(detectTravelStyle('travelling solo'), 'solo');
  });

  test('detects family', () => {
    assert.equal(detectTravelStyle('with kids and family'), 'family');
  });

  test('detects couple', () => {
    assert.equal(detectTravelStyle('romantic anniversary dinner'), 'couple');
  });

  test('returns null for no match', () => {
    assert.equal(detectTravelStyle('food recommendations'), null);
  });
});

// =============================================================================
// detectLanguage
// =============================================================================

describe('detectLanguage', () => {
  test('detects Hindi script', () => {
    assert.equal(detectLanguage('मुझे खाना चाहिए'), 'hindi');
  });

  test('detects Hinglish', () => {
    assert.equal(detectLanguage('bhai kya khana milega yahan'), 'hinglish');
  });

  test('defaults to English', () => {
    assert.equal(detectLanguage('show me restaurants near me'), 'english');
  });
});

// =============================================================================
// haversineDistance
// =============================================================================

describe('haversineDistance', () => {
  test('same point returns ~0', () => {
    const d = haversineDistance(19.076, 72.877, 19.076, 72.877);
    assert.ok(d < 0.001, `expected < 0.001 km, got ${d}`);
  });

  test('Mumbai to Delhi is roughly 1150 km', () => {
    const d = haversineDistance(19.076, 72.877, 28.644, 77.216);
    assert.ok(d > 1100 && d < 1250, `expected ~1150 km, got ${d}`);
  });

  test('150m apart (< 0.15 km threshold)', () => {
    // Shift ~0.001 deg lat ≈ 111 m
    const d = haversineDistance(19.076, 72.877, 19.0770, 72.877);
    assert.ok(d < 0.15, `expected < 0.15 km, got ${d}`);
  });
});

// =============================================================================
// formatUptime
// =============================================================================

describe('formatUptime', () => {
  test('formats seconds only', () => {
    assert.equal(formatUptime(45_000), '0m 45s');
  });

  test('formats minutes', () => {
    assert.equal(formatUptime(5 * 60_000), '5m 0s');
  });

  test('formats hours and minutes', () => {
    assert.equal(formatUptime(2 * 3600_000 + 15 * 60_000), '2h 15m');
  });

  test('formats days', () => {
    assert.equal(formatUptime(2 * 86400_000 + 3 * 3600_000 + 10 * 60_000), '2d 3h 10m');
  });
});

// =============================================================================
// isAIError
// =============================================================================

describe('isAIError', () => {
  test('detects high volume error', () => {
    assert.ok(isAIError('I am handling a high volume of requests right now. Please try again in a minute.'));
  });

  test('detects safety error', () => {
    assert.ok(isAIError("I couldn't find a safe answer for that."));
  });

  test('detects data source error', () => {
    assert.ok(isAIError('I had trouble reaching my data source. Please try again in a moment.'));
  });

  test('returns false for normal replies', () => {
    assert.ok(!isAIError('Here are 3 great restaurants near you:'));
  });
});

// =============================================================================
// detectRequestedCount
// =============================================================================

describe('detectRequestedCount', () => {
  test('detects numeric count', () => {
    assert.equal(detectRequestedCount('give me 5 restaurants'), 5);
  });

  test('detects word count', () => {
    assert.equal(detectRequestedCount('top three cafes'), 3);
  });

  test('detects "best N" pattern', () => {
    assert.equal(detectRequestedCount('best 4 places to visit'), 4);
  });

  test('ignores time references', () => {
    assert.equal(detectRequestedCount('places open at 5 pm'), null);
  });

  test('returns null for no count', () => {
    assert.equal(detectRequestedCount('show me restaurants'), null);
  });
});

// =============================================================================
// cleanMarkdown
// =============================================================================

describe('cleanMarkdown', () => {
  test('strips ATX headers', () => {
    assert.equal(cleanMarkdown('### Best Cafes'), 'Best Cafes');
  });

  test('converts double-asterisk bold to single', () => {
    assert.equal(cleanMarkdown('**Dishoom** is great'), '*Dishoom* is great');
  });

  test('converts markdown links to plain text + url', () => {
    const result = cleanMarkdown('[Dishoom](https://example.com)');
    assert.ok(result.includes('Dishoom'));
    assert.ok(result.includes('https://example.com'));
  });

  test('collapses multiple blank lines', () => {
    const result = cleanMarkdown('line1\n\n\n\nline2');
    assert.equal(result, 'line1\n\nline2');
  });
});

// =============================================================================
// isItineraryQuery
// =============================================================================

describe('isItineraryQuery', () => {
  test('detects 2-day itinerary', () => {
    assert.ok(isItineraryQuery('plan a 2 day itinerary in Goa'));
  });

  test('detects trip plan', () => {
    assert.ok(isItineraryQuery('give me a trip plan for the weekend'));
  });

  test('detects full day', () => {
    assert.ok(isItineraryQuery('what should I do for a full day in Mumbai'));
  });

  test('returns false for regular queries', () => {
    assert.ok(!isItineraryQuery('best restaurants near me'));
    assert.ok(!isItineraryQuery('show me attractions'));
  });
});

// =============================================================================
// updateInterestHistory
// =============================================================================

describe('updateInterestHistory', () => {
  test('increments intent-based counter', () => {
    const ctx = { interestedIn: {} };
    updateInterestHistory('best restaurant near me', 'food', ctx);
    assert.equal(ctx.interestedIn.food, 1);
  });

  test('increments keyword counter', () => {
    const ctx = { interestedIn: {} };
    updateInterestHistory('I love rooftop bar', null, ctx);
    assert.equal(ctx.interestedIn.rooftop, 1);
    assert.equal(ctx.interestedIn.nightlife, 1);
  });

  test('accumulates multiple messages', () => {
    const ctx = { interestedIn: {} };
    updateInterestHistory('hungry', 'food', ctx);
    updateInterestHistory('want food again', 'food', ctx);
    assert.equal(ctx.interestedIn.food, 2);
  });

  test('initialises interestedIn if missing', () => {
    const ctx = {};
    updateInterestHistory('temple visit', 'attractions', ctx);
    assert.ok(ctx.interestedIn.sightseeing >= 1);
  });
});
