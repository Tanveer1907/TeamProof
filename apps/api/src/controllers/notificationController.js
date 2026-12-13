import { Notification } from '../models/Notification.js';
import { Types } from 'mongoose';
import { Evidence } from '../models/Evidence.js';
import { Task } from '../models/Task.js';
import { Project } from '../models/Project.js';
import { Membership } from '../models/Membership.js';

async function liveProjects(user) {
  const ids = await Membership.distinct('project', { user, status: 'active' });
  return ids.length ? Project.distinct('_id', { _id: { $in: ids } }) : [];
}

// Legacy personal alerts have no project, task or evidence. A dangling resource
// link cannot be treated as personal merely because its project is missing.
function scope(recipient, projects) {
  return { recipient, $or: [
    { relatedProject: { $in: projects } },
    { relatedProject: null, relatedTask: null, relatedEvidence: null },
  ] };
}

// Do not trust a stored project tag when a linked task or evidence points
// elsewhere. Project only the matching ID out of each indexed lookup.
function linked(model, field) {
  return [
    { $lookup: {
      from: model.collection.name, localField: field, foreignField: '_id', as: 'checked',
      let: { project: '$relatedProject' },
      pipeline: [
        { $match: { $expr: { $eq: ['$project', '$$project'] } } },
        { $project: { _id: 1 } },
      ],
    } },
    { $match: { $or: [{ [field]: null }, { 'checked.0': { $exists: true } }] } },
    { $unset: 'checked' },
  ];
}

const validateLinks = [...linked(Task, 'relatedTask'), ...linked(Evidence, 'relatedEvidence')];

export async function listNotifications(req, res) {
  try {
    const userId = req.user._id;

    // Check deadlines for tasks assigned to this user to automatically create approaching/overdue alerts without duplication
    const projectIds = await liveProjects(userId);

    if (projectIds.length > 0) {
      const now = new Date();
      const inThreeDays = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);

      const assignedTasks = await Task.find({
        project: { $in: projectIds },
        assignee: userId,
        status: { $ne: 'Verified' },
        dueDate: { $exists: true, $ne: null },
      });

      for (const t of assignedTasks) {
        if (!t.dueDate) continue;

        if (t.dueDate < now) {
          // Check if already notified for overdue
          const existing = await Notification.findOne({
            recipient: userId,
            relatedTask: t._id,
            type: 'task_overdue',
          });
          if (!existing) {
            await Notification.create({
              recipient: userId,
              title: `Task Overdue: ${t.taskIdStr}`,
              description: `Task "${t.title}" was due on ${new Date(t.dueDate).toLocaleDateString()}. Please submit your progress evidence.`,
              type: 'task_overdue',
              relatedProject: t.project,
              relatedTask: t._id,
              linkUrl: `/tasks`,
            });
          }
        } else if (t.dueDate <= inThreeDays) {
          // Approaching deadline
          const existing = await Notification.findOne({
            recipient: userId,
            relatedTask: t._id,
            type: 'task_due_soon',
          });
          if (!existing) {
            await Notification.create({
              recipient: userId,
              title: `Deadline Approaching: ${t.taskIdStr}`,
              description: `Task "${t.title}" is due on ${new Date(t.dueDate).toLocaleDateString()}.`,
              type: 'task_due_soon',
              relatedProject: t.project,
              relatedTask: t._id,
              linkUrl: `/tasks`,
            });
          }
        }
      }
    }

    // Recheck after deadline work. One aggregation keeps page and total aligned.
    const allowed = await liveProjects(userId);
    const [result] = await Notification.aggregate([
      { $match: scope(userId, allowed) },
      { $sort: { createdAt: -1, _id: -1 } },
      ...validateLinks,
      { $facet: {
        notifications: [{ $limit: 50 }],
        unread: [{ $match: { read: false } }, { $count: 'count' }],
      } },
    ]);
    const current = new Set((await liveProjects(userId)).map(String));
    if (allowed.some(id => !current.has(String(id)))) {
      return res.status(409).json({ error: 'Membership changed. Refresh notifications.' });
    }
    const { notifications } = result;
    const unreadCount = result.unread[0]?.count ?? 0;

    res.json({ notifications, unreadCount });
  } catch (err) {
    console.error('listNotifications error:');
    res.status(500).json({ error: 'Failed to retrieve notifications' });
  }
}

export async function markAsRead(req, res) {
  try {
    const { notificationId } = req.params;
    const userId = req.user._id;

    if (!/^[a-f0-9]{24}$/i.test(notificationId)) return res.status(404).json({ error: 'Notification not found' });
    const [authorized] = await Notification.aggregate([
      { $match: { ...scope(userId, await liveProjects(userId)), _id: new Types.ObjectId(notificationId) } },
      ...validateLinks, { $project: { _id: 1 } },
    ]);
    if (!authorized) return res.status(404).json({ error: 'Notification not found' });
    const notif = await Notification.findOneAndUpdate(
      { _id: notificationId, ...scope(userId, await liveProjects(userId)) },
      { $set: { read: true } },
      { returnDocument: 'after' }
    );

    if (!notif) {
      res.status(404).json({ error: 'Notification not found' });
      return;
    }

    if (notif.relatedProject && !(await liveProjects(userId)).some(id => id.equals(notif.relatedProject))) {
      return res.status(404).json({ error: 'Notification not found' });
    }
    res.json({ notification: notif });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notification as read' });
  }
}

export async function markAllAsRead(req, res) {
  try {
    const userId = req.user._id;
    const cursor = Notification.aggregate([
      { $match: { ...scope(userId, await liveProjects(userId)), read: false } },
      ...validateLinks, { $project: { _id: 1 } },
    ]).cursor({ batchSize: 100 });
    const mark = async ids => Notification.updateMany({
      ...scope(userId, await liveProjects(userId)), _id: { $in: ids }, read: false,
    }, { $set: { read: true } });
    let ids = [];
    for await (const row of cursor) {
      ids.push(row._id);
      if (ids.length === 100) {
        await mark(ids);
        ids = [];
      }
    }
    if (ids.length) await mark(ids);
    res.json({ message: 'All notifications marked as read' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notifications as read' });
  }
}
