import { githubConfig, githubLive, webhookSecret } from '../config/local.js';
import crypto from 'crypto';
import { Membership } from '../models/Membership.js';

export function isGitHubAppConfigured() {
  return Boolean(
    githubLive &&
      githubConfig.appId &&
      githubConfig.privateKey &&
      webhookSecret
  );
}

export function getAppSlug() {
  return githubLive ? (githubConfig.appSlug || 'teamproof') : 'local-fixture';
}

export function getAppInstallUrl(state) {
  if (!isGitHubAppConfigured()) return null;
  const slug = getAppSlug();
  const stateQuery = state ? `?state=${encodeURIComponent(state)}` : '';
  return `https://github.com/apps/${slug}/installations/new${stateQuery}`;
}

/**
 * Generates an RS256 signed JWT for GitHub App authentication.
 */
export function generateAppJWT() {
  if (!isGitHubAppConfigured()) throw new Error('Live GitHub disabled');
  const appId = githubConfig.appId;
  let privateKey = githubConfig.privateKey;

  if (!appId || !privateKey) {
    throw new Error('GitHub App credentials missing: GITHUB_APP_ID and GITHUB_PRIVATE_KEY are required.');
  }

  // Handle base64 encoded private key or literal \n sequences
  if (!privateKey.includes('-----BEGIN')) {
    try {
      const decoded = Buffer.from(privateKey, 'base64').toString('utf-8');
      if (decoded.includes('-----BEGIN')) {
        privateKey = decoded;
      }
    } catch {
      // Keep as-is if decoding fails
    }
  }
  privateKey = privateKey.replace(/\\n/g, '\n');

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iat: now - 60, // allow 60 seconds clock drift
    exp: now + 480, // Nine minutes including the clock-skew allowance.
    iss: appId,
  };

  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const unsignedToken = `${encodedHeader}.${encodedPayload}`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedToken);
  const signature = signer.sign(privateKey, 'base64url');

  return `${unsignedToken}.${signature}`;
}

/**
 * Exchanges the GitHub App JWT for a scoped installation access token.
 */
export async function getInstallationAccessToken(installationId) {
  const hosted = process.env.NODE_ENV === 'production';
  if (hosted && installationId !== Number(process.env.GITHUB_INSTALLATION_ID)) {
    throw new Error('Unexpected installation');
  }
  const jwt = generateAppJWT();
  const response = await fetch(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    body: hosted ? JSON.stringify({ repository_ids: [Number(process.env.GITHUB_REPOSITORY_ID)],
      permissions: { contents: 'read', issues: 'read', pull_requests: 'read' } }) : undefined,
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TeamProof-Academic-Platform',
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to obtain installation token (${response.status})`);
  }

  const data = await response.json();
  if (typeof data.token !== 'string' || !data.token.trim() ||
      !(Date.parse(data.expires_at) > Date.now() + 30000)) {
    throw new Error('Missing or expiring GitHub installation token');
  }
  return data.token;
}

/**
 * Lists installations registered on the GitHub App using the App JWT.
 */
export async function listAppInstallations() {
  const jwt = generateAppJWT();
  const response = await fetch('https://api.github.com/app/installations?per_page=100', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TeamProof-Academic-Platform',
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Failed to list GitHub App installations (${response.status}): ${errorBody}`);
  }

  return response.json();
}

/**
 * Lists repositories accessible by a given GitHub App installation.
 */
export async function listInstallationRepositories(installationId) {
  const token = await getInstallationAccessToken(installationId);
  return repositoriesForToken(token);
}

async function repositoriesForToken(token) {
  const response = await fetch('https://api.github.com/installation/repositories?per_page=100', {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TeamProof-Academic-Platform',
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to list installation repositories (${response.status})`);
  }

  const data = await response.json();

  return data.repositories.map((repo) => ({
    id: repo.id,
    name: repo.name,
    fullName: repo.full_name,
    private: repo.private,
    htmlUrl: repo.html_url,
    defaultBranch: repo.default_branch || 'main',
    description: repo.description,
    owner: {
      login: repo.owner.login,
      avatarUrl: repo.owner.avatar_url,
    },
  }));
}

/**
 * Verifies HMAC SHA-256 webhook signatures from GitHub.
 */
export function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = webhookSecret;
  if (!secret || !signatureHeader || !rawBody) {
    return false;
  }

  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(rawBody);
  const expectedSignature = `sha256=${hmac.digest('hex')}`;

  if (expectedSignature.length !== signatureHeader.length) {
    return false;
  }

  try {
    return crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signatureHeader));
  } catch {
    return false;
  }
}

// An explicit username mapping is an unverified candidate. Never match by email.
export async function findMappedContributor(project, githubUsername) {
  if (!githubUsername) return undefined;
  const mapping = project.githubContributorMappings?.find(m => m.githubUsername === githubUsername.toLowerCase());
  if (!mapping || !await Membership.exists({ project: project._id, user: mapping.user, status: 'active' })) {
    return undefined;
  }
  return mapping.user;
}

// Preserve legacy rows with random IDs, including rows without installation fields.
// A stable ObjectId also serializes competing manual inserts via MongoDB's built-in
// _id index, even on hosted databases where automatic index creation is disabled.
async function insertUnseen(Activity, project, activityType, externalId, author, fields) {
  const { installationId, repositoryId, fullName } = project.githubConnection;
  const identity = { project: project._id, activityType, externalId };
  const match = { ...identity, $or: [
    { repositoryId },
    { repositoryId: null, repository: fullName },
  ] };
  if (await Activity.exists(match).collation({ locale: 'en', strength: 2 })) return 0;

  const id = crypto.createHash('sha256')
    .update(JSON.stringify([String(project._id), repositoryId, activityType, externalId]))
    .digest('hex').slice(0, 24);
  const contributor = await findMappedContributor(project, author?.login);
  try {
    // Never use an update, even for a no-op match. Mongoose adds updatedAt.
    await Activity.create({
      _id: id, ...identity, installationId, repositoryId, repository: fullName,
      isDemoData: false, ...fields,
      githubUserId: author?.id, githubUsername: author?.login,
      githubAuthorAvatar: author?.avatar_url,
      ...(contributor ? { candidate: contributor, contributor } : {}),
    });
    return 1;
  } catch (error) {
    // Only a confirmed duplicate of this activity is safe to ignore.
    if (error.code === 11000 && await Activity.exists({ ...identity, repositoryId })) return 0;
    throw error;
  }
}

async function fetchActivityPages(fullName, token, resource, pages, truncated, branch) {
  const rows = [];
  const state = resource === 'commits' ? '' : 'state=all&';
  const ref = branch ? 'sha=' + encodeURIComponent(branch) + '&' : '';
  for (let page = 1; page <= pages; page++) {
    const response = await fetch(
      `https://api.github.com/repos/${fullName}/${resource}?${state}${ref}per_page=100&page=${page}`,
      { redirect: 'error', signal: AbortSignal.timeout(15000), headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'TeamProof-Platform',
      } }
    );
    if (!response.ok) throw new Error(`GitHub ${resource} fetch returned ${response.status}`);
    const batch = await response.json();
    if (!Array.isArray(batch)) throw new Error(`Invalid GitHub ${resource} response`);
    rows.push(...batch);
    const more = /rel="next"/i.test(response.headers.get('link') || '');
    if (more && page === pages) truncated.push(branch || resource);
    if (!more && batch.length < 100) break;
  }
  return rows;
}

export async function syncRepositoryActivities(project, recheckAccess) {
  const { installationId, repositoryId, fullName } = project.githubConnection ?? {};
  if (!Number.isSafeInteger(installationId) || installationId <= 0 ||
      !Number.isSafeInteger(repositoryId) || repositoryId <= 0 || !fullName ||
      (process.env.NODE_ENV === 'production' && (
        String(project._id) !== '6b06f922ca77af68fa3f63f3' ||
        String(project._id) !== process.env.GITHUB_PROJECT_ID ||
        installationId !== 185391120 || repositoryId !== 1469931623 ||
        fullName.toLowerCase() !== 'tanveer1907/teamproof' ||
        installationId !== Number(process.env.GITHUB_INSTALLATION_ID) ||
        repositoryId !== Number(process.env.GITHUB_REPOSITORY_ID)
      ))) throw new Error('Unexpected GitHub sync scope');

  const token = await getInstallationAccessToken(installationId);
  const repos = await repositoriesForToken(token);
  const repo = repos.find(r => r.id === repositoryId && r.fullName.toLowerCase() === fullName.toLowerCase());
  if (!repo) throw new Error('GitHub repository access denied');
  const { GitHubActivity } = await import('../models/GitHubActivity.js');

  // Finish all remote reads before inserting. A failed local insert can be retried
  // safely because prior inserts are immutable and never counted twice.
  const truncated = [];
  const commits = await fetchActivityPages(fullName, token, 'commits', 3, truncated);
  // Prefer the default branch when a SHA is reachable from both release lines.
  const deployment = 'deployment/teamproof-production';
  const bySha = new Map();
  function collect(rows, branch) {
    for (const commit of rows) {
      if (typeof commit.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(commit.sha)) {
        throw new Error('Invalid GitHub activity identifier');
      }
      const sha = commit.sha.toLowerCase();
      if (!bySha.has(sha)) bySha.set(sha, { commit, branch });
    }
  }
  collect(commits, repo.defaultBranch);
  if (process.env.NODE_ENV === 'production' && repo.defaultBranch !== deployment) {
    collect(await fetchActivityPages(fullName, token, 'commits', 3, truncated, deployment), deployment);
  }
  const pulls = await fetchActivityPages(fullName, token, 'pulls', 2, truncated);
  const issues = (await fetchActivityPages(fullName, token, 'issues', 1, truncated)).filter(i => !i.pull_request);
  if ([...pulls, ...issues].some(row => !Number.isSafeInteger(row.number) || row.number <= 0)) {
    throw new Error('Invalid GitHub activity identifier');
  }

  // Authentication and project binding may have changed during remote reads.
  if (recheckAccess) await recheckAccess();
  let syncedCommits = 0;
  for (const [sha, { commit, branch }] of bySha) {
    const message = commit.commit?.message;
    syncedCommits += await insertUnseen(GitHubActivity, project, 'commit', sha, commit.author, {
      title: message?.split('\n')[0] || 'No commit message',
      description: message, refNumber: sha.slice(0, 7), externalUrl: commit.html_url,
      branch, occurredAt: new Date(commit.commit?.author?.date || Date.now()),
      githubAuthorName: commit.commit?.author?.name, githubAuthorEmail: commit.commit?.author?.email,
    });
  }

  async function insertNumbered(rows, type, label) {
    let inserted = 0;
    for (const row of rows) {
      inserted += await insertUnseen(GitHubActivity, project, type, String(row.number), row.user, {
        title: row.title || `${label} #${row.number}`,
        description: row.body || '', refNumber: `#${row.number}`, externalUrl: row.html_url,
        branch: row.head?.ref, state: row.merged_at ? 'merged' : row.state,
        occurredAt: new Date(row.updated_at || row.created_at || Date.now()),
      });
    }
    return inserted;
  }

  const syncedPRs = await insertNumbered(pulls, 'pull_request', 'Pull Request');
  const syncedIssues = await insertNumbered(issues, 'issue', 'Issue');
  return { syncedCommits, syncedPRs, syncedIssues, truncated, syncedAt: new Date() };
}
