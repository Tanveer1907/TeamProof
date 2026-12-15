import { connectDB, closeDB } from '../apps/api/src/config/db.js';
import { testing } from '../apps/api/src/config/local.js';

try {
  const db = await connectDB();
  await db.connection.db.command({ ping: 1 });
  const expected = testing ? 'teamproof_v2_test' : 'teamproof_v2';
  if (db.connection.name !== expected) {
    throw new Error(`Unexpected database "${db.connection.name}". Expected "${expected}".`);
  }
  console.log(testing
    ? 'V2 standalone, storage and isolated test database verified.'
    : 'V2 Atlas database "teamproof_v2" verified.');
} finally {
  await closeDB();
}
