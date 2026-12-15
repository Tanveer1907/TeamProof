import { persistAttachment } from '../services/attachment.js';
import { Membership } from '../models/Membership.js';
import { Evidence } from '../models/Evidence.js';
import { EvidenceReview } from '../models/EvidenceReview.js';
import { Task } from '../models/Task.js';
import { Activity } from '../models/Activity.js';
import { Notification } from '../models/Notification.js';
import { createEvidenceSchema, createReviewSchema } from '../validators/schemas.js';

export async function listEvidence(req, res) {
  try {
    const { projectId } = req.params;
    const { filter, search } = req.query;

    if (search !== undefined && (typeof search !== 'string' || search.length > 120)) {
      return res.status(400).json({ error: 'Invalid search' });
    }
    const query = { project: projectId };
    if (filter === 'my') {
      query.contributor = req.user._id;
    } else if (filter === 'needs_review') {
      query.status = 'Submitted';
    }

    if (search && typeof search === 'string') {
      const literal = search.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
      query.$or = [
        { title: { $regex: literal, $options: 'i' } },
        { description: { $regex: literal, $options: 'i' } },
        { evidenceIdStr: { $regex: literal, $options: 'i' } },
      ];
    }

    const evidenceList = await Evidence.find(query)
      .populate('contributor', 'name email avatar role')
      .populate({ path: 'task', select: 'taskIdStr title status', match: { project: req.params.projectId } })
      .populate('requestedReviewer', 'name email avatar')
      .sort({ submittedAt: -1 });

    res.json({ evidence: evidenceList });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list evidence' });
  }
}

export async function createEvidence(req, res) {
  try {
    const { projectId } = req.params;
    const parse = createEvidenceSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    // Find highest existing EV number for this project to prevent collisions
    const existingEvs = await Evidence.find({ project: projectId }).select('evidenceIdStr');
    let maxNum = 0;
    for (const ev of existingEvs) {
      const match = ev.evidenceIdStr?.match(/\d+/);
      if (match) {
        const val = parseInt(match[0], 10);
        if (val > maxNum) maxNum = val;
      }
    }
    const evidenceIdStr = `EV-${String(maxNum + 1).padStart(2, '0')}`;

    const { taskId, title, description, category, externalUrl, requestedReviewerId } = parse.data;

    if (taskId && (!/^[a-f0-9]{24}$/i.test(taskId)
      || !(await Task.exists({ project: projectId, _id: taskId })))) {
      return res.status(400).json({ error: 'Invalid project task' });
    }
    if (requestedReviewerId && (!/^[a-f0-9]{24}$/i.test(requestedReviewerId)
      || !(await Membership.exists({ project: projectId, user: requestedReviewerId, status: 'active' })))) {
      return res.status(400).json({ error: 'Invalid project reviewer' });
    }

    let attachment = {};
    if (req.file) {
      const saved = await persistAttachment(req.file);
      attachment = typeof saved === 'string' ? { fileUrl: saved } : saved;
    }

    const evidence = await Evidence.create({
      project: projectId,
      task: taskId || undefined,
      contributor: req.user._id,
      evidenceIdStr,
      title,
      description,
      category,
      ...attachment,
      externalUrl: externalUrl || undefined,
      requestedReviewer: requestedReviewerId || undefined,
      status: 'Submitted',
      submittedAt: new Date(),
    });

    if (taskId) {
      await Task.findOneAndUpdate({ _id: taskId, project: projectId }, { status: 'In Review' });
    }

    await Activity.create({
      project: projectId,
      user: req.user._id,
      action: 'evidence_submitted',
      description: `${req.user.name} submitted evidence ${evidenceIdStr} for review.`,
      relatedEvidence: evidence._id,
      relatedTask: taskId || undefined,
    });

    if (requestedReviewerId && requestedReviewerId !== req.user._id.toString()) {
      await Notification.create({
        recipient: requestedReviewerId,
        title: `Review Requested: ${evidenceIdStr}`,
        description: `${req.user.name} requested your review on evidence "${title}".`,
        type: 'review_request',
        relatedProject: projectId,
        relatedEvidence: evidence._id,
        relatedTask: taskId || undefined,
        linkUrl: `/evidence`,
      });
    }

    const populated = await Evidence.findById(evidence._id)
      .populate('contributor', 'name email avatar role')
      .populate({ path: 'task', select: 'taskIdStr title status', match: { project: req.params.projectId } })
      .populate('requestedReviewer', 'name email avatar');

    res.status(201).json({ evidence: populated });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: 'Use a valid PNG, JPEG or static PDF.' });
    console.error('createEvidence error:');
    res.status(500).json({ error: 'Failed to submit evidence' });
  }
}

export async function getEvidence(req, res) {
  try {
    const { evidenceId } = req.params;
    const evidence = await Evidence.findOne({ _id: evidenceId, project: req.params.projectId })
      .populate('contributor', 'name email avatar role')
      .populate({ path: 'task', select: 'taskIdStr title status description', match: { project: req.params.projectId } })
      .populate('requestedReviewer', 'name email avatar');

    if (!evidence) {
      res.status(404).json({ error: 'Evidence record not found' });
      return;
    }

    const reviews = await EvidenceReview.find({ evidence: evidenceId })
      .populate('reviewer', 'name email avatar role')
      .sort({ createdAt: -1 });

    res.json({ evidence, reviews });
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve evidence' });
  }
}

export async function reviewEvidence(req, res) {
  try {
    const { evidenceId, projectId } = req.params;
    const parse = createReviewSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    const evidence = await Evidence.findOne({ _id: evidenceId, project: req.params.projectId });
    if (!evidence) {
      res.status(404).json({ error: 'Evidence record not found' });
      return;
    }

    // PERMISSION CHECK: Contributor cannot verify their own evidence
    if (evidence.contributor.toString() === req.user._id.toString()) {
      res.status(403).json({ error: 'Contributors cannot review or verify their own evidence submissions.' });
      return;
    }

    const { decision, comment, workspaceUpdatedAt } = parse.data;
    // A faculty screen submits the precise evidence version it displayed.
    // The member-command guard serializes this check and the status change.
    if (workspaceUpdatedAt !== undefined) {
      const role = req.projectMembership.role;
      if (role !== 'faculty_reviewer' || req.user.role !== 'faculty') {
        return res.status(403).json({ error: 'Project review access denied' });
      }
      if (evidence.updatedAt?.toISOString() !== workspaceUpdatedAt) {
        return res.status(409).json({ error: 'Evidence changed. Review the latest version.' });
      }
    }

    const review = await EvidenceReview.create({
      evidence: evidence._id,
      reviewer: req.user._id,
      decision,
      comment,
    });

    evidence.status = decision;
    // A new review can keep the same status. Advance the revision even for a
    // repeated decision or two accepted comments within one clock tick.
    evidence.updatedAt = new Date(Math.max(Date.now(), (evidence.updatedAt?.getTime() ?? 0) + 1));
    await evidence.save({ timestamps: false });

    // If verified and has linked task, update task to Verified
    if (decision === 'Verified' && evidence.task) {
      await Task.findOneAndUpdate({ _id: evidence.task, project: projectId }, { status: 'Verified' });
    } else if (decision === 'Needs Changes' && evidence.task) {
      await Task.findOneAndUpdate({ _id: evidence.task, project: projectId }, { status: 'In Progress' });
    }

    await Activity.create({
      project: projectId,
      user: req.user._id,
      action: decision === 'Verified' ? 'evidence_verified' : 'evidence_changes_requested',
      description: `${req.user.name} ${decision === 'Verified' ? 'verified' : 'requested changes on'} evidence ${evidence.evidenceIdStr}.`,
      relatedEvidence: evidence._id,
      relatedTask: evidence.task,
    });

    // Notify the contributor about the review verdict
    await Notification.create({
      recipient: evidence.contributor,
      title: decision === 'Verified' ? `Evidence Verified: ${evidence.evidenceIdStr}` : `Changes Requested: ${evidence.evidenceIdStr}`,
      description: `${req.user.name} marked your submission as ${decision}: "${comment}".`,
      type: decision === 'Verified' ? 'evidence_verified' : 'evidence_changes_requested',
      relatedProject: projectId,
      relatedEvidence: evidence._id,
      relatedTask: evidence.task,
      linkUrl: `/evidence`,
    });

    const populatedReview = await EvidenceReview.findById(review._id).populate('reviewer', 'name email avatar role');

    res.status(201).json({
      message: `Evidence marked as ${decision}`,
      review: populatedReview,
      evidenceStatus: evidence.status,
    });
  } catch (err) {
    console.error('reviewEvidence error:');
    res.status(500).json({ error: 'Failed to record review' });
  }
}

export async function getPendingReviews(req, res) {
  try {
    const { projectId } = req.params;
    const pending = await Evidence.find({
      project: projectId,
      status: 'Submitted',
      contributor: { $ne: req.user._id },
    })
      .populate('contributor', 'name email avatar role')
      .populate({ path: 'task', select: 'taskIdStr title', match: { project: req.params.projectId } })
      .sort({ submittedAt: -1 });

    res.json({ pending });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch pending reviews' });
  }
}
