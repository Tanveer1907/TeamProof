import { connectDB, closeDB } from '../apps/api/src/config/db.js';
try {
  const db = await connectDB();
  await db.connection.db.command({ ping: 1 });
  console.log('V2 standalone, storage and development database verified.');
} finally {
  await closeDB();
}
