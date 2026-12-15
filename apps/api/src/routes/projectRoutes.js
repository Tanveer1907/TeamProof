import { Membership } from '../models/Membership.js';
import { Project } from '../models/Project.js';
import { sharingRouter } from './sharingRoutes.js';
import { evaluationRouter } from './evaluationRoutes.js';
import { artifactRouter } from './artifactRoutes.js';
import { getSourceSuggestion } from '../services/sourceSuggestion.js';
import { getSourceReview } from '../services/sourceReview.js';
import { receiveFile, uploadLimit } from '../services/attachment.js';
import { Router } from 'express';
import { requireAuth, requireProjectMember, memberCommand, ownerCommand } from '../middleware/auth.js';
import {
  listProjects,
  createProject,
  getProject,
  updateProject,
  getProjectMembers,
  addProjectMember,
} from '../controllers/projectController.js';
import { listTasks, createTask, getTask, updateTask, deleteTask } from '../controllers/taskController.js';
import { listMilestones, createMilestone } from '../controllers/milestoneController.js';
import {
  listEvidence,
  createEvidence,
  getEvidence,
  reviewEvidence,
  getPendingReviews,
} from '../controllers/evidenceController.js';
import { listActivities } from '../controllers/activityController.js';
import {
  listGitHubActivity,
  getGitHubStatus,
  listAvailableRepositories,
  connectRepository,
  disconnectRepository,
  syncRepository,
  mapContributor,
  linkActivityToTaskOrEvidence,
} from '../controllers/githubController.js';
import { getFacultyWorkspace } from '../controllers/facultyController.js';

export const projectRouter = Router();
projectRouter.use('/:projectId/passport-shares', sharingRouter);

// Project collection routes
projectRouter.get('/', requireAuth, listProjects);
projectRouter.post('/', requireAuth, createProject);

// Single project routes
projectRouter.get('/:projectId', requireAuth, requireProjectMember(), getProject);
projectRouter.patch('/:projectId', requireAuth, ownerCommand(updateProject));
projectRouter.get('/:projectId/members', requireAuth, requireProjectMember(), getProjectMembers);
projectRouter.post('/:projectId/members', requireAuth, ownerCommand(addProjectMember));

// Tasks
projectRouter.post('/:projectId/leave', requireAuth, memberCommand(async (req, res) => {
  const { projectId } = req.params;
  if (!req.is('application/json') || req.originalUrl.includes('?') ||
      Object.keys(req.body).length !== 1 || req.body.confirm !== 'LEAVE') return res.sendStatus(400);
  if (req.projectMembership.role === 'owner' || await Project.exists({
    _id: projectId, 'leadership.pending.membership': req.projectMembership._id,
  })) return res.status(409).json({ error: 'Resolve ownership or the pending transfer first.' });
  const result = await Membership.updateOne({
    _id: req.projectMembership._id, user: req.user._id, project: projectId, status: 'active',
  }, { $set: { status: 'left' } });
  res.sendStatus(result.modifiedCount === 1 ? 204 : 409);
}));

projectRouter.get('/:projectId/tasks', requireAuth, requireProjectMember(), listTasks);
projectRouter.post('/:projectId/tasks', requireAuth, memberCommand(createTask));
projectRouter.get('/:projectId/tasks/:taskId', requireAuth, requireProjectMember(), getTask);
projectRouter.patch('/:projectId/tasks/:taskId', requireAuth, memberCommand(updateTask));
projectRouter.delete('/:projectId/tasks/:taskId', requireAuth, ownerCommand(deleteTask));

// Milestones
projectRouter.get('/:projectId/milestones', requireAuth, requireProjectMember(), listMilestones);
projectRouter.post('/:projectId/milestones', requireAuth, ownerCommand(createMilestone));

// Evidence
projectRouter.get('/:projectId/evidence', requireAuth, requireProjectMember(), listEvidence);
projectRouter.post('/:projectId/evidence', requireAuth, requireProjectMember(), uploadLimit, receiveFile, memberCommand(createEvidence));
projectRouter.use('/:projectId/evidence/:evidenceId/journal', artifactRouter);
projectRouter.get('/:projectId/evidence/:evidenceId', requireAuth, requireProjectMember(), getEvidence);

// Reviews
projectRouter.post('/:projectId/evidence/:evidenceId/reviews', requireAuth, memberCommand(reviewEvidence));
projectRouter.get('/:projectId/reviews/pending', requireAuth, requireProjectMember(), getPendingReviews);

// Activity
projectRouter.get('/:projectId/activity', requireAuth, requireProjectMember(), listActivities);

// GitHub
projectRouter.get('/:projectId/source-review/:activityId/suggestion', requireAuth, requireProjectMember(['owner']), getSourceSuggestion);
projectRouter.get('/:projectId/source-review', requireAuth, requireProjectMember(), getSourceReview);
projectRouter.get('/:projectId/github/status', requireAuth, requireProjectMember(), getGitHubStatus);
projectRouter.get(
  '/:projectId/github/repositories',
  requireAuth,
  requireProjectMember(['owner', 'faculty_reviewer', 'member']),
  listAvailableRepositories
);
projectRouter.post(
  '/:projectId/github/connect',
  requireAuth,
  ownerCommand(connectRepository)
);
projectRouter.post(
  '/:projectId/github/disconnect',
  requireAuth,
  ownerCommand(disconnectRepository)
);
projectRouter.post(
  '/:projectId/github/sync',
  requireAuth,
  requireProjectMember(),
  syncRepository
);
projectRouter.get('/:projectId/github/activity', requireAuth, requireProjectMember(), listGitHubActivity);
projectRouter.post(
  '/:projectId/github/map-contributor',
  requireAuth,
  ownerCommand(mapContributor)
);
projectRouter.post(
  '/:projectId/github/activities/:activityId/link',
  requireAuth,
  ownerCommand(linkActivityToTaskOrEvidence)
);

projectRouter.use('/:projectId/evaluations', evaluationRouter);

// Faculty Workspace: Strictly restricted to 'faculty_reviewer' (with user.role === 'faculty'). Students and owners cannot access.
projectRouter.get(
  '/:projectId/faculty-workspace',
  requireAuth,
  requireProjectMember(['faculty_reviewer']),
  getFacultyWorkspace
);
