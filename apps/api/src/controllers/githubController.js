import { binding, ingestFixture, login } from '../services/githubFixtures.js';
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
  listInstallationRepositories,
  verifyWebhookSignature,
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
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
    let targetUrl = `${clientUrl}/workspace/github?installed=true&installationId=${installationIdNum}`;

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
    res.status(500).json({ error: err.message || 'Failed to process GitHub installation callback' });
  }
}

// The connection flag describes an isolated test binding only.
export async function getGitHubStatus(req, res) {
  try {
    const project = await Project.findById(req.params.projectId).select('githubConnection').lean();
    if (!project) return res.status(404).json({ error: 'Project unavailable' });
    const conn = project.githubConnection;
    const connected = binding.safeParse(conn).success;
    res.json({
      connected, fixture: true, verified: false,
      repository: connected ? conn.fullName : null,
      branch: connected ? conn.defaultBranch ?? null : null,
      isConfigured: false, installUrl: null,
    });
  } catch {
    res.status(500).json({ error: 'Failed to retrieve GitHub fixture status.' });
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

    if (!installationId && req.query.installationId) {
      installationId = parseInt(String(req.query.installationId), 10);
    }

    if (!installationId) {
      // Find recent installation registered by this user or system
      const recentInstall = await GitHubInstallation.findOne().sort({ updatedAt: -1 });
      if (recentInstall) {
        installationId = recentInstall.installationId;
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
    res.status(500).json({ error: err.message || 'Failed to list GitHub repositories.' });
  }
}

// Local fixture metadata only. Never invoke token creation or synchronization.
export async function connectRepository(req, res) {
  const input = binding.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: 'Invalid fixture binding' });
  const { fullName } = input.data;
  const [owner, name] = fullName.split('/');
  const connection = {
    ...input.data, owner, name, connectedBy: req.user._id, connectedAt: new Date(),
    defaultBranch: typeof req.body.defaultBranch === 'string' ? req.body.defaultBranch.slice(0, 200) : 'main',
  };
  try {
    const project = await Project.findByIdAndUpdate(req.params.projectId,
      { $set: { githubConnection: connection, githubContributorMappings: [] } }, { returnDocument: 'after' });
    if (!project) return res.status(404).json({ error: 'Project unavailable' });
    await Activity.create({
      project: project._id, user: req.user._id, action: 'connected_github',
      description: 'Bound local repository fixture ' + fullName,
    });
    res.json({ success: true, connection: project.githubConnection });
  } catch {
    res.status(500).json({ error: 'Unable to bind fixture' });
  }
}

/**
 * Synchronizes repository commits and pull requests on demand.
 */
export async function syncRepository(req, res) {
  try {
    const { projectId } = req.params;
    const project = await Project.findById(projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found.' });
      return;
    }

    if (!project.githubConnection?.fullName) {
      res.status(400).json({ error: 'No GitHub repository connected to this project.' });
      return;
    }

    const result = await syncRepositoryActivities(project);
    res.json({
      success: true,
      message: `Synchronized ${result.syncedCommits} commits and ${result.syncedPRs} pull requests.`,
      ...result,
    });
  } catch (err) {
    console.error('Error in syncRepository:');
    res.status(500).json({ error: err.message || 'Failed to sync repository.' });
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

// Return only fixture fields the read screen needs. Raw identity, URLs, source
// bodies and internal mapping candidates stay out of the response.
export async function listGitHubActivity(req, res) {
  const { type = 'all', limit = '50' } = req.query;
  if (!['all', 'commit', 'pull_request', 'issue'].includes(type)
    || typeof limit !== 'string' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) {
    return res.status(400).json({ error: 'Invalid fixture filters' });
  }
  try {
    const project = await Project.findById(req.params.projectId).select('githubConnection').lean();
    if (!project) return res.status(404).json({ error: 'Project unavailable' });
    const connection = project.githubConnection;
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
    res.json({ activities, meta: { fixture: true, connected: false } });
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
    await GitHubActivity.updateMany({
      project: projectId, installationId, repositoryId, githubUsername: username, isDemoData: true,
    }, { $set: { candidate: userId } });
    res.json({ success: true, verified: false });
  } catch {
    res.status(500).json({ error: 'Failed to record candidate' });
  }
}

export async function handleGitHubWebhook(req, res) {
  try {
    if (!verifyWebhookSignature(req.rawBody, req.header('x-hub-signature-256'))) {
      return res.status(401).json({ error: 'Invalid HMAC SHA-256 signature.' });
    }
    const event = req.header('x-github-event');
    if (event === 'ping') return res.json({ message: 'GitHub webhook ping received successfully.' });
    if (!req.is('application/json')) return res.status(400).json({ error: 'Invalid fixture event' });
    const result = await ingestFixture(event, req.header('x-github-delivery'), req.body, req.rawBody);
    res.status(result.status).json(result.body);
  } catch (error) {
    res.status(error.status === 503 ? 503 : 500).json({ error: 'Webhook processing failed.' });
  }
}
