import { once } from 'node:events';
import { closeDB, connectDB } from '../../src/config/db.js';
import { testing, testUri } from '../../src/config/local.js';
import { projectCommand } from '../../src/services/authority.js';
import { leadership } from '../../src/services/leadershipService.js';

if (!process.send || !testing) throw new Error('Test worker only');
const [, , projectId, recipientId] = process.argv;

try {
  const db = await connectDB(testUri);
  if (db.connection.name !== 'teamproof_v2_test') throw new Error('Expected the V2 test database');
  await projectCommand(projectId, async () => {
    const barrier = once(process, 'message', { signal: AbortSignal.timeout(10000) });
    process.send('held');
    const [action] = await barrier;
    if (action === 'interrupt') process.exit(27);
    if (action === 'accept') {
      const result = await leadership(projectId, recipientId, { action: 'accept', expectedRevision: 1 });
      if (result.status !== 201) throw new Error('Worker could not accept the offer');
    }
  });
} finally {
  await closeDB();
}
