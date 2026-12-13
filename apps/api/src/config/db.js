import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import mongoose from 'mongoose';
import { approvedUri, dataPath } from './local.js';

let pending;
let verifiedClient;

// Use the same direct connection for server identity checks and model operations.
// No Model.init, automatic index creation or writes until identity is confirmed.
async function open(uri) {
  const client = new mongoose.mongo.MongoClient(uri, {
    directConnection: true, serverSelectionTimeoutMS: 4000, socketTimeoutMS: 45000,
  });
  try {
    await client.connect();
    const { parsed } = await client.db('admin').command({ getCmdLineOpts: 1 });
    const actualDbPath = parsed?.storage?.dbPath
      ? realpathSync(resolve(dataPath, '../../..', parsed.storage.dbPath))
      : '';
    if (actualDbPath !== dataPath || parsed.net?.port !== 27292
      || parsed.net?.bindIp !== '127.0.0.1' || parsed.replication || parsed.sharding) {
      throw new Error('Unexpected MongoDB process');
    }
    mongoose.connection.setClient(client);
    verifiedClient = client;
    return mongoose;
  } catch {
    await client.close();
    throw new Error('V2 MongoDB unavailable or unverified. Check scripts/local db.');
  }
}

export async function connectDB(uri) {
  const target = approvedUri(uri);
  if (pending) return pending;
  if (mongoose.connection.readyState !== 0) {
    if (mongoose.connection.readyState !== 1 || mongoose.connection.getClient() !== verifiedClient
      || mongoose.connection.name !== target.split('/').at(-1)) throw new Error('Unexpected database connection');
    return mongoose;
  }
  pending = open(target).finally(() => { pending = undefined; });
  return pending;
}

export async function closeDB() {
  await mongoose.disconnect();
  verifiedClient = undefined;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await closeDB();
    process.exit(0);
  });
}
