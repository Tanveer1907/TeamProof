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
    exp: now + 600, // 10 minutes max expiration allowed by GitHub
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
    method: 'POST',
    body: hosted ? JSON.stringify({ repository_ids: [Number(process.env.GITHUB_REPOSITORY_ID)],
      permissions: { contents: 'read', issues: 'read', pull_requests: 'read' } }) : undefined,
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TeamProof-Academic-Platform',
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Failed to obtain installation token (${response.status}): ${errorBody}`);
  }

  const data = await response.json();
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
  const response = await fetch('https://api.github.com/installation/repositories?per_page=100', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TeamProof-Academic-Platform',
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Failed to list repositories for installation ${installationId} (${response.status}): ${errorBody}`);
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

/**
 * Synchronizes genuine commits and pull requests from GitHub into TeamProof.
 */
export async function syncRepositoryActivities(project) {
  const installationId = project.githubConnection?.installationId;
  const repositoryId = project.githubConnection?.repositoryId;
  const fullName = project.githubConnection?.fullName;
  if (!installationId || !fullName) {
    return { syncedCommits: 0, syncedPRs: 0, syncedIssues: 0 };
  }

  const token = await getInstallationAccessToken(installationId);
  const [owner, name] = fullName.split('/');
  const { GitHubActivity } = await import('../models/GitHubActivity.js');

  // Verify repository access under this installation before syncing
  const repos = await listInstallationRepositories(installationId);
  const hasAccess = repos.some(
    (repo) => repo.fullName.toLowerCase() === fullName.toLowerCase()
  );
  if (!hasAccess) {
    throw new Error(`Installation ${installationId} does not have access to repository ${fullName}.`);
  }

  const scopeFields = {
    ...(typeof installationId === 'number' ? { installationId } : {}),
    ...(typeof repositoryId === 'number' ? { repositoryId } : {}),
  };

  // 1. Fetch recent commits from GitHub (paginated, up to 300)
  let syncedCommits = 0;
  try {
    const commits = [];
    for (let page = 1; page <= 3; page++) {
      const commitsRes = await fetch(
        `https://api.github.com/repos/${owner}/${name}/commits?per_page=100&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'TeamProof-Platform',
          },
        }
      );
      if (!commitsRes.ok) {
        throw new Error(`GitHub commits fetch returned ${commitsRes.status}`);
      }
      const batch = await commitsRes.json();
      if (!Array.isArray(batch) || batch.length === 0) break;
      commits.push(...batch);
      if (batch.length < 100) break;
    }

    for (const commit of commits) {
      const commitSha = commit.sha;
      const authorLogin = commit.author?.login;
      const authorId = commit.author?.id;
      const authorEmail = commit.commit?.author?.email;
      const authorName = commit.commit?.author?.name;
      const message = commit.commit?.message;

      const contributorId = await findMappedContributor(project, authorLogin);

      await GitHubActivity.findOneAndUpdate(
        {
          project: project._id,
          activityType: 'commit',
          externalId: commitSha,
        },
        {
          $setOnInsert: {
            project: project._id,
            ...scopeFields,
            activityType: 'commit',
            externalId: commitSha,
            repository: fullName,
            occurredAt: new Date(commit.commit?.author?.date || Date.now()),
            isDemoData: false,
          },
          $set: {
            title: (message || 'No commit message').split('\n')[0],
            description: message,
            refNumber: commitSha.substring(0, 7),
            externalUrl: commit.html_url,
            branch: project.githubConnection?.defaultBranch || 'main',
            ...(typeof authorId === 'number' ? { githubUserId: authorId } : {}),
            githubUsername: authorLogin ? authorLogin.toLowerCase() : undefined,
            githubAuthorName: authorName,
            githubAuthorEmail: authorEmail,
            githubAuthorAvatar: commit.author?.avatar_url,
            ...(contributorId ? { candidate: contributorId, contributor: contributorId } : {}),
          },
        },
        { upsert: true, returnDocument: 'after' }
      );
      syncedCommits++;
    }
  } catch (err) {
    console.error('GitHub commit synchronization failed:', err.message);
    throw err;
  }

  // 2. Fetch recent pull requests from GitHub (paginated, up to 200)
  let syncedPRs = 0;
  try {
    const pulls = [];
    for (let page = 1; page <= 2; page++) {
      const pullsRes = await fetch(
        `https://api.github.com/repos/${owner}/${name}/pulls?state=all&per_page=100&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'TeamProof-Platform',
          },
        }
      );
      if (!pullsRes.ok) break;
      const batch = await pullsRes.json();
      if (!Array.isArray(batch) || batch.length === 0) break;
      pulls.push(...batch);
      if (batch.length < 100) break;
    }

    for (const pr of pulls) {
      const prNumber = String(pr.number);
      const authorLogin = pr.user?.login;
      const authorId = pr.user?.id;
      const contributorId = await findMappedContributor(project, authorLogin);
      const state = pr.merged_at ? 'merged' : pr.state;

      await GitHubActivity.findOneAndUpdate(
        {
          project: project._id,
          activityType: 'pull_request',
          externalId: prNumber,
        },
        {
          $setOnInsert: {
            project: project._id,
            ...scopeFields,
            activityType: 'pull_request',
            externalId: prNumber,
            repository: fullName,
            isDemoData: false,
          },
          $set: {
            title: pr.title || `Pull Request #${prNumber}`,
            description: pr.body || '',
            refNumber: `#${prNumber}`,
            externalUrl: pr.html_url,
            branch: pr.head?.ref,
            state,
            occurredAt: new Date(pr.updated_at || pr.created_at || Date.now()),
            ...(typeof authorId === 'number' ? { githubUserId: authorId } : {}),
            githubUsername: authorLogin ? authorLogin.toLowerCase() : undefined,
            githubAuthorAvatar: pr.user?.avatar_url,
            ...(contributorId ? { candidate: contributorId, contributor: contributorId } : {}),
          },
        },
        { upsert: true, returnDocument: 'after' }
      );
      syncedPRs++;
    }
  } catch (err) {
    console.error('GitHub pull request synchronization failed:', err.message);
  }

  // 3. Fetch recent issues (excluding PRs) from GitHub
  let syncedIssues = 0;
  try {
    const issuesRes = await fetch(
      `https://api.github.com/repos/${owner}/${name}/issues?state=all&per_page=100`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'TeamProof-Platform',
        },
      }
    );
    if (issuesRes.ok) {
      const issues = await issuesRes.json();
      for (const issue of issues) {
        if (issue.pull_request) continue;
        const issueNumber = String(issue.number);
        const authorLogin = issue.user?.login;
        const authorId = issue.user?.id;
        const contributorId = await findMappedContributor(project, authorLogin);

        await GitHubActivity.findOneAndUpdate(
          {
            project: project._id,
            activityType: 'issue',
            externalId: issueNumber,
          },
          {
            $setOnInsert: {
              project: project._id,
              ...scopeFields,
              activityType: 'issue',
              externalId: issueNumber,
              repository: fullName,
              isDemoData: false,
            },
            $set: {
              title: issue.title || `Issue #${issueNumber}`,
              description: issue.body || '',
              refNumber: `#${issueNumber}`,
              externalUrl: issue.html_url,
              state: issue.state,
              occurredAt: new Date(issue.updated_at || issue.created_at || Date.now()),
              ...(typeof authorId === 'number' ? { githubUserId: authorId } : {}),
              githubUsername: authorLogin ? authorLogin.toLowerCase() : undefined,
              githubAuthorAvatar: issue.user?.avatar_url,
              ...(contributorId ? { candidate: contributorId, contributor: contributorId } : {}),
            },
          },
          { upsert: true, returnDocument: 'after' }
        );
        syncedIssues++;
      }
    }
  } catch (err) {
    console.error('GitHub issues synchronization failed:', err.message);
  }

  const syncedAt = new Date();
  if (typeof project.save === 'function' && project.githubConnection) {
    project.githubConnection.lastSyncedAt = syncedAt;
    await project.save();
  }

  return { syncedCommits, syncedPRs, syncedIssues, syncedAt };
}
