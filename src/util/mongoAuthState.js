/**
 * MongoDB-backed Baileys auth state.
 * Drop-in replacement for useMultiFileAuthState so WhatsApp session
 * survives container restarts without needing a persistent disk.
 *
 * Collections used:
 *   wa_creds  — one document { _id: 'creds', data: {...} }
 *   wa_keys   — one document per key  { _id: '<type>:<id>', data: {...} }
 */

import { initAuthCreds, BufferJSON } from 'baileys';
import logger from './logger.js';

// proto is needed to deserialise app-state-sync-key values.
// Import lazily so a missing export doesn't crash the whole file.
let proto;
try {
  const b = await import('baileys');
  proto = b.proto;
} catch { /* proto unavailable — app-state-sync-key fallback used */ }

export async function useMongoDBAuthState(db) {
  const credsCol = db.collection('wa_creds');
  const keysCol  = db.collection('wa_keys');

  // ── Load credentials ──────────────────────────────────────────────────────
  const credsDoc = await credsCol.findOne({ _id: 'creds' });
  const creds = credsDoc?.data
    ? JSON.parse(JSON.stringify(credsDoc.data), BufferJSON.reviver)
    : initAuthCreds();

  logger.info('WhatsApp auth state loaded', { fresh: !credsDoc });

  // ── Key helpers ───────────────────────────────────────────────────────────
  async function writeKey(docId, value) {
    if (value != null) {
      await keysCol.updateOne(
        { _id: docId },
        { $set: { data: JSON.parse(JSON.stringify(value, BufferJSON.replacer)) } },
        { upsert: true },
      );
    } else {
      await keysCol.deleteOne({ _id: docId });
    }
  }

  // ── Auth state object (matches Baileys SignalKeyStoreWithTransaction) ──────
  const state = {
    creds,
    keys: {
      get: async (type, ids) => {
        const result = {};
        await Promise.all(ids.map(async (id) => {
          const doc = await keysCol.findOne({ _id: `${type}:${id}` });
          if (!doc?.data) return;
          let val = JSON.parse(JSON.stringify(doc.data), BufferJSON.reviver);
          if (type === 'app-state-sync-key' && proto) {
            val = proto.Message.AppStateSyncKeyData.fromObject(val);
          }
          result[id] = val;
        }));
        return result;
      },

      set: async (data) => {
        await Promise.all(
          Object.entries(data).flatMap(([type, typeData]) =>
            Object.entries(typeData || {}).map(([id, value]) =>
              writeKey(`${type}:${id}`, value),
            ),
          ),
        );
      },

      // Baileys calls this for atomic multi-key updates; simple sequential is fine.
      transaction: async (exec) => exec(),
    },
  };

  // ── saveCreds — called by Baileys whenever identity rotates ───────────────
  const saveCreds = async () => {
    try {
      await credsCol.updateOne(
        { _id: 'creds' },
        { $set: { data: JSON.parse(JSON.stringify(state.creds, BufferJSON.replacer)), updatedAt: new Date() } },
        { upsert: true },
      );
    } catch (err) {
      logger.error('Failed to save WhatsApp creds to MongoDB', { error: err.message });
    }
  };

  return { state, saveCreds };
}

export default useMongoDBAuthState;
