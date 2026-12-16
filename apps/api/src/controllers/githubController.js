import { createHash } from 'node:crypto';
import { githubLive, githubWebhookEnabled, origin, productionEnv } from '../config/local.js';
import { GitHubReceipt } from '../models/GitHubReceipt.js';
import { binding, ingestFixture, login } from '../services/githubFixtures.js';
import { sessionIsCurrent } from '../models/Session.js';
import { Membership } from '../models/Membership.js';
import { Project } from '../models/Project.js';
import { GitHubActivity } from '../models/GitHubActivity.js';
import { GitHubInstallation } from '../models/GitHubInstallation.js';
import { Activity } from '../models/Activity.js';
import { Task } from '../models/Task.js';
import { Evidence } from '../models/Evidence.js';
import {
  isGitHubAppConfigured,
  getAppSlug,
  getAppInstallUrl,
  listAppInstallations,
  listInstallationRepositories,
  verifyWebhookSignature,
  findMappedContributor,
  syncRepositoryActivities,
} from '../services/githubService.js';

/**
 * Returns GitHub App configuration status and public installation URL.
 */
export async function getGitHubAppInfo(req, res) {
  const configured = isGitHubAppConfigured();
  const appSlug = getAppSlug();
  const installUrl = getAppInstallUrl();

  res.json({
    configured,
    webhookEnabled: githubLive && githubWebhookEnabled,
    appSlug,
    installUrl,
  });
}

/**
 * Handles redirect from GitHub App installation.
 */
export async function handleGitHubCallback(req, res) {
  try {
    const { installation_id, state } = req.query;

    if (!installation_id) {
      res.status(400).json({ error: 'Missing installation_id in GitHub callback query.' });
      return;
    }

    const installationIdNum = parseInt(String(installation_id), 10);
    if (isNaN(installationIdNum)) {
      res.status(400).json({ error: 'Invalid installation_id.' });
      return;
    }

    if (productionEnv) {
      if (installationIdNum !== Number(process.env.GITHUB_INSTALLATION_ID)) return res.sendStatus(403);
      // Setup redirects never grant access or mutate a project.
      return res.redirect(origin + '/github?installed=true&installationId=' + installationIdNum);
    }
    // Upsert the installation record
    let installation = await GitHubInstallation.findOne({ installationId: installationIdNum });
    if (!installation) {
      installation = await GitHubInstallation.create({
        installationId: installationIdNum,
        accountLogin: `installation-${installationIdNum}`,
        accountType: 'User',
        installedBy: req.user?._id,
        repositorySelection: 'selected',
      });
    } else if (req.user?._id && !installation.installedBy) {
      installation.installedBy = req.user._id;
      await installation.save();
    }

    // If state contains a projectId, redirect back to frontend with installation info
    const clientUrl = origin || process.env.CLIENT_URL || 'http://127.0.0.1:5192';
    let targetUrl = `${clientUrl}/github?installed=true&installationId=${installationIdNum}`;

    if (state && typeof state === 'string') {
      try {
        const parsedState = JSON.parse(decodeURIComponent(state));
        if (parsedState.projectId) {
          targetUrl += `&projectId=${parsedState.projectId}`;
        }
      } catch {
        if (state.startsWith('project:')) {
          targetUrl += `&projectId=${state.replace('project:', '')}`;
        }
      }
    }

    res.redirect(targetUrl);
  } catch (err) {
    console.error('Error in handleGitHubCallback:');
    res.status(500).json({ error: 'Failed to process GitHub installation callback' });
  }
}

export async function getGitHubStatus(req, res) {
  try {
    const outsideScope = productionEnv && req.params.projectId !== process.env.GITHUB_PROJECT_ID;
    if (!githubLive || outsideScope) {
      const project = await Project.findById(req.params.projectId).select('githubConnection').lean();
      if (!project) return res.status(404).json({ error: 'Project unavailable' });
      const conn = project.githubConnection;
      const connected = binding.safeParse(conn).success;
      return res.json({
        connected: !productionEnv && connected, fixture: !productionEnv, historical: productionEnv, verified: false,
        repository: connected ? conn.fullName : null,
        branch: connected ? conn.defaultBranch ?? null : null,
        outsideScope: githubLive && outsideScope, isConfigured: false, installUrl: null,
      });
    }

    const project = await Project.findById(req.params.projectId)
      .select('+githubContributorMappings')
      .populate('githubContributorMappings.user', 'name email avatar role');
    if (!project) return res.status(404).json({ error: 'Project not found.' });

    const conn = project.githubConnection;
    const connected = Boolean(conn && conn.fullName);
    return res.json({
      connected,
      fixture: false,
      verified: connected,
      repository: connected ? conn.fullName : null,
      owner: conn?.owner || null,
      name: conn?.name || null,
      branch: conn?.defaultBranch || null,
      htmlUrl: conn?.htmlUrl || null,
      connectedAt: conn?.connectedAt || null,
      lastSyncedAt: conn?.lastSyncedAt || null,
      installationId: conn?.installationId || null,
      contributorMappings: project.githubContributorMappings || [],
      isConfigured: isGitHubAppConfigured(),
      installUrl: getAppInstallUrl(JSON.stringify({ projectId: req.params.projectId })),
    });
  } catch {
    res.status(500).json({ error: 'Failed to retrieve GitHub status.' });
  }
}

/**
 * Lists repositories available under the GitHub App installation.
 */
export async function listAvailableRepositories(req, res) {
  try {
    const { projectId } = req.params;
    const project = await Project.findById(projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    let installationId = project.githubConnection?.installationId;
    if (productionEnv) installationId = Number(process.env.GITHUB_INSTALLATION_ID);

    if (!installationId && req.query.installationId) {
      installationId = parseInt(String(req.query.installationId), 10);
    }

    if (!installationId) {
      // Find recent installation registered by this user or system
      const recentInstall = await GitHubInstallation.findOne().sort({ updatedAt: -1 });
      if (recentInstall) {
        installationId = recentInstall.installationId;
      } else if (isGitHubAppConfigured()) {
        const installations = await listAppInstallations();
        const first = Array.isArray(installations) ? installations[0] : null;
        if (first?.id) {
          installationId = first.id;
          await GitHubInstallation.findOneAndUpdate(
            { installationId: first.id },
            {
              $set: {
                accountLogin: first.account?.login || `installation-${first.id}`,
                accountType: first.account?.type === 'Organization' ? 'Organization' : 'User',
                accountAvatarUrl: first.account?.avatar_url,
                repositorySelection: first.repository_selection === 'all' ? 'all' : 'selected',
              },
            },
            { upsert: true, returnDocument: 'after' }
          );
        }
      }
    }

    if (!installationId) {
      res.json({
        repositories: [],
        message: 'No GitHub App installation found. Please install the GitHub App first.',
        installUrl: getAppInstallUrl(JSON.stringify({ projectId })),
      });
      return;
    }

    const repositories = await listInstallationRepositories(installationId);
    res.json({
      installationId,
      repositories,
    });
  } catch (err) {
    console.error('Error in listAvailableRepositories:');
    res.status(500).json({ error: 'Failed to list GitHub repositories.' });
  }
}

export async function connectRepository(req, res) {
  const input = binding.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: githubLive ? 'Invalid repository connection details.' : 'Invalid fixture binding' });
  const { fullName, installationId, repositoryId } = input.data;
  const [owner, name] = fullName.split('/');

  try {
    let htmlUrl = typeof req.body.htmlUrl === 'string' && /^https:\/\/github\.com\//.test(req.body.htmlUrl)
      ? req.body.htmlUrl : `https://github.com/${fullName}`;
    let defaultBranch = typeof req.body.defaultBranch === 'string' && req.body.defaultBranch.trim()
      ? req.body.defaultBranch.trim().slice(0, 200) : 'main';

    if (productionEnv && repositoryId !== Number(process.env.GITHUB_REPOSITORY_ID)) return res.sendStatus(403);
    if (githubLive) {
      const repos = await listInstallationRepositories(installationId);
      const matched = repos.find(
        (repo) => repo.id === repositoryId && repo.fullName.toLowerCase() === fullName.toLowerCase()
      );
      if (!matched) {
        return res.status(403).json({
          error: `GitHub App installation ${installationId} does not have access to ${fullName}.`,
        });
      }
      htmlUrl = matched.htmlUrl;
      defaultBranch = matched.defaultBranch || defaultBranch;
    }

    const connection = {
      installationId,
      repositoryId,
      fullName: githubLive ? fullName : input.data.fullName,
      owner,
      name,
      ...(githubLive ? { htmlUrl } : {}),
      defaultBranch,
      connectedBy: req.user._id,
      connectedAt: new Date(),
    };

    const project = await Project.findByIdAndUpdate(req.params.projectId,
      { $set: { githubConnection: connection, githubContributorMappings: [] } }, { returnDocument: 'after' });
    if (!project) return res.status(404).json({ error: 'Project unavailable' });
    await Activity.create({
      project: project._id, user: req.user._id, action: 'connected_github',
      description: (githubLive ? 'Connected GitHub repository ' : 'Bound local repository fixture ') + fullName,
    });
    res.json({ success: true, connection: project.githubConnection });
  } catch (err) {
    res.status(500).json({ error: githubLive ? ('Failed to connect GitHub repository.') : 'Unable to bind fixture' });
  }
}

/**
 * Synchronizes repository commits and pull requests on demand.
 */
export async function syncRepository(req, res) {
  try {
    const { projectId } = req.params;
    const project = await Project.findById(projectId).select('+githubContributorMappings');
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    if (!project.githubConnection?.fullName) {
      res.status(400).json({ error: 'No GitHub repository connected to this project.' });
      return;
    }

    const result = await syncRepositoryActivities(project, async () => {
      const { installationId, repositoryId, fullName } = project.githubConnection;
      const [current, member, bound] = await Promise.all([
        sessionIsCurrent(req.sessionId, req.user._id),
        Membership.exists({ project: project._id, user: req.user._id, status: 'active' }),
        Project.exists({ _id: project._id, 'githubConnection.installationId': installationId,
          'githubConnection.repositoryId': repositoryId, 'githubConnection.fullName': fullName }),
      ]);
      if (!current || !member || !bound) throw new Error('GitHub sync access changed');
    });
    const limited = result.truncated.length > 0;
    res.json({
      success: !limited,
      message: (limited ? `Partial import. Page limit reached for ${result.truncated.join(', ')}. ` : '') +
        `Inserted ${result.syncedCommits} commits, ${result.syncedPRs} pull requests and ${result.syncedIssues} issues.`,
      ...result,
    });
  } catch (err) {
    console.error('Error in syncRepository:');
    res.status(500).json({ error: 'Failed to sync repository.' });
  }
}

/**
 * Disconnects the GitHub repository from the project.
 * Restricted to project owner or faculty reviewer.
 */
export async function disconnectRepository(req, res) {
  try {
    const { projectId } = req.params;
    const project = await Project.findById(projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    const previousRepo = project.githubConnection?.fullName;
    project.githubConnection = undefined;
    project.githubContributorMappings = [];
    await project.save();

    await Activity.create({
      project: project._id,
      user: req.user?._id,
      action: 'disconnected_github',
      description: `Disconnected GitHub repository ${previousRepo || ''}`,
    });

    res.json({
      success: true,
      message: 'GitHub repository disconnected successfully.',
    });
  } catch (err) {
    console.error('Error in disconnectRepository:');
    res.status(500).json({ error: 'Failed to disconnect repository.' });
  }
}

export async function listGitHubActivity(req, res) {
  const { type = 'all', limit = '50' } = req.query;
  const limitOk = typeof limit === 'string' && (githubLive || productionEnv
    ? /^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)
    : /^(?:[1-9]|[1-4][0-9]|50)$/.test(limit));
  if (!['all', 'commit', 'pull_request', 'issue'].includes(type) || !limitOk) {
    return res.status(400).json({ error: githubLive ? 'Invalid activity filters.' : 'Invalid fixture filters' });
  }
  try {
    const project = await Project.findById(req.params.projectId).select('githubConnection').lean();
    if (!project) return res.status(404).json({ error: 'Project unavailable' });
    const connection = project.githubConnection;

    if (!githubLive && !productionEnv) {
      const filter = { project: project._id, isDemoData: true };
      if (connection?.installationId && connection?.repositoryId) {
        filter.installationId = connection.installationId;
        filter.repositoryId = connection.repositoryId;
      } else {
        filter.installationId = { $exists: false };
        filter.repositoryId = { $exists: false };
      }
      if (type !== 'all') filter.activityType = type;
      const activities = await GitHubActivity.find(filter)
        .select('activityType title occurredAt repository refNumber githubUsername state isDemoData')
        .sort({ occurredAt: -1, _id: -1 }).limit(Number(limit)).lean();
      return res.json({ activities, meta: { fixture: true, connected: false } });
    }

    const filter = { project: project._id, isDemoData: false };
    if (type !== 'all') filter.activityType = type;
    const activities = await GitHubActivity.find(filter)
      .populate('contributor', 'name email avatar role')
      .populate('candidate', 'name email avatar role')
      .populate('relatedTask', 'taskIdStr title status')
      .populate('relatedEvidence', 'evidenceIdStr title status')
      .sort({ occurredAt: -1, _id: -1 })
      .limit(Number(limit))
      .lean();

    const connected = Boolean(connection?.fullName);
    return res.json({
      activities,
      meta: {
        fixture: false,
        connected,
        repository: connected ? connection.fullName : null,
        branch: connected ? connection.defaultBranch : null,
        htmlUrl: connected ? connection.htmlUrl : null,
        installationId: connected ? connection.installationId : null,
        lastSyncedAt: connected ? connection.lastSyncedAt || null : null,
        status: !githubLive ? 'Historical' : connected ? 'Connected' : 'Disconnected',
        notice: 'Commit counts alone do not measure contribution quality.',
      },
    });
  } catch {
    res.status(500).json({ error: 'Failed to fetch GitHub activity.' });
  }
}

/**
 * Links a GitHub activity record to a TeamProof task or evidence.
 */
export async function linkActivityToTaskOrEvidence(req, res) {
  try {
    const { projectId, activityId } = req.params;
    const { taskId, evidenceId } = req.body ?? {};
    const valid = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);
    if (!valid(activityId) || (taskId === undefined && evidenceId === undefined)
      || [taskId, evidenceId].some(id => id != null && !valid(id))) {
      return res.status(400).json({ error: 'Invalid activity reference' });
    }
    const project = await Project.findById(projectId).select('githubConnection').lean();
    const { installationId, repositoryId } = project?.githubConnection ?? {};
    if (!installationId || !repositoryId) return res.status(404).json({ error: 'Fixture unavailable' });
    const activity = await GitHubActivity.findOne({
      _id: activityId, project: projectId, installationId, repositoryId, isDemoData: true,
    });
    if (!activity) {
      res.status(404).json({ error: 'GitHub activity record not found.' });
      return;
    }

    if (taskId) {
      const task = await Task.findOne({ _id: taskId, project: projectId });
      if (!task) {
        res.status(400).json({ error: 'Invalid taskId for this project.' });
        return;
      }
      activity.relatedTask = task._id;
    } else if (taskId === null) {
      activity.relatedTask = undefined;
    }

    if (evidenceId) {
      const evidence = await Evidence.findOne({ _id: evidenceId, project: projectId });
      if (!evidence) {
        res.status(400).json({ error: 'Invalid evidenceId for this project.' });
        return;
      }
      activity.relatedEvidence = evidence._id;
    } else if (evidenceId === null) {
      activity.relatedEvidence = undefined;
    }

    await activity.save();

    res.json({
      success: true,
      activity: {
        _id: activity._id,
        relatedTask: activity.relatedTask ? { _id: activity.relatedTask } : null,
        relatedEvidence: activity.relatedEvidence ? { _id: activity.relatedEvidence } : null,
      },
    });
  } catch {
    res.status(500).json({ error: 'Failed to link activity.' });
  }
}

// Test-only mapping is a review hint, never a confirmed account association.
export async function mapContributor(req, res) {
  const { projectId } = req.params;
  const { githubUsername, userId } = req.body ?? {};
  if (!login.safeParse(githubUsername).success || typeof userId !== 'string' || !/^[a-f0-9]{24}$/.test(userId)) {
    return res.status(400).json({ error: 'Invalid candidate' });
  }
  try {
    const project = await Project.findById(projectId).select('+githubContributorMappings');
    const { installationId, repositoryId } = project?.githubConnection ?? {};
    if (!installationId || !repositoryId ||
      !await Membership.exists({ project: projectId, user: userId, status: 'active' })) {
      return res.status(400).json({ error: 'Invalid project candidate' });
    }
    const username = githubUsername.toLowerCase();
    const current = project.githubContributorMappings.find(row => row.githubUsername === username);
    if (current) current.user = userId;
    else project.githubContributorMappings.push({ githubUsername: username, user: userId });
    await project.save();

    if (!githubLive) {
      await GitHubActivity.updateMany({
        project: projectId, installationId, repositoryId, githubUsername: username, isDemoData: true,
      }, { $set: { candidate: userId } });
      return res.json({ success: true, verified: false });
    }

    await GitHubActivity.updateMany({
      project: projectId, githubUsername: username, isDemoData: false,
    }, { $set: { candidate: userId, contributor: userId } });
    const updatedProject = await Project.findById(projectId)
      .select('+githubContributorMappings')
      .populate('githubContributorMappings.user', 'name email avatar role');
    res.json({
      success: true,
      verified: false,
      contributorMappings: updatedProject?.githubContributorMappings || [],
    });
  } catch {
    res.status(500).json({ error: 'Failed to record candidate' });
  }
}

export async function handleGitHubWebhook(req, res) {
  if (githubLive && !githubWebhookEnabled) {
    return res.status(503).json({ error: 'GitHub webhook processing is disabled.' });
  }
  try {
    if (!verifyWebhookSignature(req.rawBody, req.header('x-hub-signature-256'))) {
      return res.status(401).json({ error: 'Invalid HMAC SHA-256 signature.' });
    }
    const event = req.header('x-github-event');
    const deliveryId = req.header('x-github-delivery');
    if (event === 'ping') return res.json({ message: 'GitHub webhook ping received successfully.', zen: req.body?.zen });
    if (!req.is('application/json')) return res.status(400).json({ error: githubLive ? 'Invalid webhook content type' : 'Invalid fixture event' });

    if (!githubLive) {
      const result = await ingestFixture(event, deliveryId, req.body, req.rawBody);
      return res.status(result.status).json(result.body);
    }

    return await processDelivery(req, res, event, deliveryId);
  } catch {
    return res.status(500).json({ error: 'Webhook processing failed.' });
  }
}

// Only called after signature verification by the HTTP handler.
export async function processDelivery(req, res, event, deliveryId) {
  try {
    const payload = req.body;
    const repoFullName = payload?.repository?.full_name;
    if (!repoFullName) {
      return res.status(400).json({ error: 'Missing repository.full_name in payload.' });
    }

    if (!['push', 'pull_request', 'issues'].includes(event)) return res.sendStatus(204);
    if (!deliveryId || deliveryId.length > 128) return res.sendStatus(400);
    const installationId = payload.installation?.id;
    const repositoryId = payload.repository.id;
    if (!Number.isSafeInteger(installationId) || !Number.isSafeInteger(repositoryId)) return res.sendStatus(400);
    if (productionEnv && (installationId !== Number(process.env.GITHUB_INSTALLATION_ID) ||
        repositoryId !== Number(process.env.GITHUB_REPOSITORY_ID))) return res.sendStatus(204);
    const digest = createHash('sha256').update(req.rawBody).digest('hex');
    const escaped = repoFullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const projects = await Project.find({
      ...(productionEnv ? { _id: process.env.GITHUB_PROJECT_ID } : {}),
      'githubConnection.installationId': installationId,
      'githubConnection.repositoryId': repositoryId,
      'githubConnection.fullName': { $regex: new RegExp(`^${escaped}$`, 'i') },
    }).select('+githubContributorMappings');

    if (projects.length === 0) {
      return res.json({ ignored: true, reason: `Repository ${repoFullName} is not connected to any TeamProof project.` });
    }

    let processedCount = 0;
    for (const project of projects) {
      const key = { project: project._id, installationId, repositoryId, deliveryId };
      const receipt = await GitHubReceipt.findOneAndUpdate(key, {
        $setOnInsert: { ...key, digest, event },
      }, { upsert: true, returnDocument: 'after' });
      if (receipt.digest !== digest || receipt.event !== event) return res.sendStatus(409);
      if (receipt.complete) continue;

      const scopeFields = {
        ...(typeof project.githubConnection?.installationId === 'number'
          ? { installationId: project.githubConnection.installationId } : {}),
        ...(typeof project.githubConnection?.repositoryId === 'number'
          ? { repositoryId: project.githubConnection.repositoryId } : {}),
      };

      if (event === 'push') {
        const commits = Array.isArray(payload.commits) ? payload.commits : [];
        const branch = payload.ref ? payload.ref.replace('refs/heads/', '') : 'main';
        for (const commit of commits) {
          const commitSha = commit.id;
          if (!commitSha) continue;
          const authorLogin = commit.author?.username || commit.committer?.username;
          const contributorId = await findMappedContributor(project, authorLogin);
          await GitHubActivity.findOneAndUpdate(
            { project: project._id, ...scopeFields, activityType: 'commit', externalId: commitSha },
            {
              $setOnInsert: {
                project: project._id, ...scopeFields, activityType: 'commit', externalId: commitSha,
                repository: project.githubConnection?.fullName || repoFullName,
                occurredAt: new Date(commit.timestamp || Date.now()), isDemoData: false,
              },
              $set: {
                title: (commit.message || 'No commit message').split('\n')[0],
                description: commit.message,
                refNumber: commitSha.substring(0, 7),
                externalUrl: commit.url,
                branch,
                deliveryId,
                githubUsername: authorLogin ? authorLogin.toLowerCase() : undefined,
                githubAuthorName: commit.author?.name,
                githubAuthorEmail: commit.author?.email,
                ...(contributorId ? { candidate: contributorId, contributor: contributorId } : {}),
              },
            },
            { upsert: true, returnDocument: 'after' }
          );
          processedCount++;
        }
      } else if (event === 'pull_request' && payload.pull_request) {
        const pr = payload.pull_request;
        const prNumber = String(pr.number);
        const authorLogin = pr.user?.login;
        const contributorId = await findMappedContributor(project, authorLogin);
        const state = pr.merged ? 'merged' : pr.state;
        await GitHubActivity.findOneAndUpdate(
          { project: project._id, ...scopeFields, activityType: 'pull_request', externalId: prNumber },
          {
            $setOnInsert: {
              project: project._id, ...scopeFields, activityType: 'pull_request', externalId: prNumber,
              repository: project.githubConnection?.fullName || repoFullName, isDemoData: false,
            },
            $set: {
              title: pr.title || `Pull Request #${prNumber}`,
              description: pr.body || '',
              refNumber: `#${prNumber}`,
              externalUrl: pr.html_url,
              branch: pr.head?.ref,
              state,
              deliveryId,
              occurredAt: new Date(pr.updated_at || pr.created_at || Date.now()),
              githubUsername: authorLogin ? authorLogin.toLowerCase() : undefined,
              githubAuthorAvatar: pr.user?.avatar_url,
              ...(contributorId ? { candidate: contributorId, contributor: contributorId } : {}),
            },
          },
          { upsert: true, returnDocument: 'after' }
        );
        processedCount++;
      } else if (event === 'issues' && payload.issue) {
        const issue = payload.issue;
        const issueNumber = String(issue.number);
        const authorLogin = issue.user?.login;
        const contributorId = await findMappedContributor(project, authorLogin);
        await GitHubActivity.findOneAndUpdate(
          { project: project._id, ...scopeFields, activityType: 'issue', externalId: issueNumber },
          {
            $setOnInsert: {
              project: project._id, ...scopeFields, activityType: 'issue', externalId: issueNumber,
              repository: project.githubConnection?.fullName || repoFullName, isDemoData: false,
            },
            $set: {
              title: issue.title || `Issue #${issueNumber}`,
              description: issue.body || '',
              refNumber: `#${issueNumber}`,
              externalUrl: issue.html_url,
              state: issue.state,
              deliveryId,
              occurredAt: new Date(issue.updated_at || issue.created_at || Date.now()),
              githubUsername: authorLogin ? authorLogin.toLowerCase() : undefined,
              githubAuthorAvatar: issue.user?.avatar_url,
              ...(contributorId ? { candidate: contributorId, contributor: contributorId } : {}),
            },
          },
          { upsert: true, returnDocument: 'after' }
        );
        processedCount++;
      }
      await GitHubReceipt.updateOne({ ...key, digest }, { $set: { complete: true } });
    }

    return res.json({ success: true, processedCount });
  } catch (error) {
    res.status(error.status === 503 ? 503 : 500).json({ error: 'Webhook processing failed.' });
  }
}
