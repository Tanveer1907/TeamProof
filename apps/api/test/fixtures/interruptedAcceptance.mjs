import { once } from 'node:events';
import { closeDB, connectDB } from '../../src/config/db.js';
import { testing, testUri } from '../../src/config/local.js';
import { projectCommand } from '../../src/services/authority.js';
import { leadership } from '../../src/services/leadershipService.js';

if (!process.send || !testing) throw new Error('Test worker only');
const [, , project, to, stage] = process.argv;
try {
  const db = await connectDB(testUri);
  if (db.connection.name !== 'teamproof_v2_test') throw new Error('Wrong database');
  await projectCommand(project, async () => {
    if (stage === 'accepted') {
      const result = await leadership(project, to, { action: 'accept', expectedRevision: 1 });
      if (result.status !== 201) throw new Error('Transfer failed');
    }
    // The test terminates this exact worker while the command claim is held.
    const stop = once(process, 'message', { signal: AbortSignal.timeout(10000) });
    process.send('ready');
    await stop;
  }, to);
} finally {
  await closeDB();
}
