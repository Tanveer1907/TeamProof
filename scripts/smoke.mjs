import assert from 'node:assert/strict';
import { fixturePassword, origin, cookieName } from '../apps/api/src/config/local.js';
const request = async (path, status, options = {}) => {
  const result = await fetch(origin + path, { ...options, redirect: 'manual' });
  assert.equal(result.status, status, path);
  return result;
};
await request('/login', 200);
assert.equal((await (await request('/api/health', 200)).json()).status, 'ok');
assert.equal((await (await request('/api/ready', 200)).json()).ready, true);
await request('/api/v1/auth/logout', 403, { method: 'POST' });
await request('/api/v1/github/webhook', 503, { method: 'POST', headers: { Origin: origin } });
await request('/api/v1/github/callback', 503);
await request('/api/health', 403, { headers: { Origin: 'http://localhost:5173' } });
const login = await request('/api/v1/auth/login', 200, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
  body: JSON.stringify({ email: 'aarav@v2.example.invalid', password: fixturePassword }),
});
const raw = login.headers.get('set-cookie');
assert.ok(raw.startsWith(cookieName + '=') && raw.includes('HttpOnly'));
const headers = { Cookie: raw.split(';')[0] };
try {
  await request('/api/v1/auth/me', 401, { headers: { Cookie: headers.Cookie.replace(cookieName, 'teamproof_session') } });
  const overview = await (await request('/api/v1/dashboard/overview', 200, { headers })).json();
  assert.ok(overview.hasProjects);
  const project = '/api/v1/projects/' + overview.project._id;
  for (const resource of ['/tasks', '/faculty-workspace', '/github/status', '/github/activity']) {
    await request(project + resource, 200, { headers });
  }
  const evidence = await (await request(project + '/evidence', 200, { headers })).json();
  const required = new Set(['/uploads/sample_research_notes.pdf', '/uploads/sample_test_plan.pdf']);
  for (const row of evidence.evidence.filter(row => row.fileUrl)) {
    assert.ok(row.fileUrl.startsWith('/uploads/'));
    const res = await fetch(origin + row.fileUrl, { headers, redirect: 'manual' });
    assert.equal(res.status, 200);
    if (required.delete(row.fileUrl)) {
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.ok((await res.text()).startsWith('%PDF-'));
      await request(row.fileUrl, 401);
    }
  }
  assert.equal(required.size, 0);
  console.log('Both synthetic PDFs downloaded and anonymous downloads denied.');
} finally {
  await request('/api/v1/auth/logout', 200, { method: 'POST', headers: { ...headers, Origin: origin } });
}
await request('/api/v1/auth/me', 401, { headers });
console.log('V2 web proxy, API, fixture session, permissions and integration hold passed.');
