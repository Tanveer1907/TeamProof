import { once } from 'node:events';
import { closeDB, connectDB } from '../../src/config/db.js';
import { testing, testUri } from '../../src/config/local.js';
import { createWorkspace } from '../../src/services/projectMembershipRecovery.js';
import { Project } from '../../src/models/Project.js';
import { Activity } from '../../src/models/Activity.js';
import { User } from '../../src/models/User.js';
import { Membership } from '../../src/models/Membership.js';

if (!process.send || !testing) throw new Error('Test worker only');
const [, , user, key, stage] = process.argv;
try {
  const db = await connectDB(testUri);
  if (db.connection.name !== 'teamproof_v2_test') throw new Error('Wrong database');
  const [model, method] = {
    reservation: [Project.prototype, 'save'],
    project: [Activity, 'updateOne'],
    audit: [Membership, 'updateOne'],
  }[stage];
  const original = model[method];
  // Pause only this child at a real write boundary in the guarded test store.
  model[method] = async function (...args) {
    const stop = once(process, 'message', { signal: AbortSignal.timeout(10000) });
    process.send('ready');
    await stop;
    return original.apply(this, args);
  };
  await createWorkspace(await User.findById(user), {
    title: 'Recovery case', description: 'Synthetic project', category: 'Academic Engineering',
  }, key);
} finally {
  await closeDB();
}
