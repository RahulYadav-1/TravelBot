import { MongoClient } from 'mongodb';
import logger from './logger.js';

const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  logger.error('MONGODB_URI environment variable is required');
  process.exit(1);
}

let client = null;
let db = null;

export async function connectDB() {
  client = new MongoClient(MONGODB_URI, {
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
    socketTimeoutMS: 45_000,
  });
  await client.connect();
  // DB name comes from the URI (e.g. mongodb+srv://...@.../amiplore)
  db = client.db();
  logger.info('MongoDB connected', { db: db.databaseName });
  return db;
}

export function getDB() {
  if (!db) throw new Error('Database not initialised — call connectDB() first');
  return db;
}

export async function closeDB() {
  if (client) {
    await client.close();
    client = null;
    db = null;
    logger.info('MongoDB connection closed');
  }
}

export default { connectDB, getDB, closeDB };
