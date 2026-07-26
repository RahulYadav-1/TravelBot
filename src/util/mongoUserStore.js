/**
 * MongoDB-backed user registry.
 * Keeps an in-memory cache (Map) so all reads are synchronous — maintaining
 * full backward-compatibility with the PersistentStore interface used in
 * index.js. Writes go to both cache and MongoDB (async, fire-and-forget).
 */

import logger from './logger.js';

export class MongoUserStore {
  constructor(collection) {
    this.collection = collection;
    this.cache = new Map();
  }

  // ── Startup: pull every user document into the in-memory cache ─────────────
  async load() {
    const docs = await this.collection.find({}).toArray();
    for (const { _id, ...data } of docs) {
      this.cache.set(_id, data);
    }
    logger.info('MongoUserStore loaded', { users: this.cache.size });
  }

  // ── Synchronous reads (served from cache) ──────────────────────────────────
  get(key) { return this.cache.get(key); }
  has(key) { return this.cache.has(key); }
  get size() { return this.cache.size; }

  // ── Writes: update cache + async MongoDB upsert ────────────────────────────
  set(key, value) {
    this.cache.set(key, value);
    this.collection
      .updateOne({ _id: key }, { $set: value }, { upsert: true })
      .catch((err) => logger.error('MongoUserStore: write failed', { key, error: err.message }));
  }

  delete(key) {
    this.cache.delete(key);
    this.collection
      .deleteOne({ _id: key })
      .catch((err) => logger.error('MongoUserStore: delete failed', { key, error: err.message }));
  }

  // ── PersistentStore compat stubs (no-op — MongoDB writes are immediate) ────
  flushSync() {}
  destroy() {}
}

export default MongoUserStore;
