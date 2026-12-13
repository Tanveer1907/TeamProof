import { Router } from 'express';
import { getMyPassport, getMyProjects, getMyEvidence, getMyContributions, getMyRequests, getMyRetained } from '../controllers/passportController.js';
import { requireAuth } from '../middleware/auth.js';

export const passportRouter = Router();

passportRouter.get('/me', requireAuth, getMyPassport);
passportRouter.get('/me/projects', requireAuth, getMyProjects);
passportRouter.get('/me/evidence', requireAuth, getMyEvidence);

passportRouter.get('/me/contributions', requireAuth, getMyContributions);
passportRouter.get('/me/requests', requireAuth, getMyRequests);

passportRouter.get('/me/retained', requireAuth, getMyRetained);
