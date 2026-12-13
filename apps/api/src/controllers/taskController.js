import { Project } from '../models/Project.js';
import { Membership } from '../models/Membership.js';
import { Milestone } from '../models/Milestone.js';
import { Task } from '../models/Task.js';
import { Activity } from '../models/Activity.js';
import { Notification } from '../models/Notification.js';
import { createTaskSchema, updateTaskSchema } from '../validators/schemas.js';

async function validLinks(project, { assignee, milestone }) {
  if (assignee && (!/^[a-f0-9]{24}$/i.test(assignee)
    || !(await Membership.exists({ project, user: assignee, status: 'active' })))) return false;
  if (milestone && (!/^[a-f0-9]{24}$/i.test(milestone)
    || !(await Milestone.exists({ project, _id: milestone })))) return false;
  return true;
}

export async function listTasks(req, res) {
  try {
    const { projectId } = req.params;
    const { status, milestone } = req.query;

    const filter = { project: projectId };
    if ((status && !['To Do', 'In Progress', 'In Review', 'Verified'].includes(status)) ||
        (milestone && (typeof milestone !== 'string' || !/^[0-9a-f]{24}$/i.test(milestone)))) {
      return res.status(400).json({ error: 'Invalid task filter' });
    }
    if (status) filter.status = status;
    if (milestone) filter.milestone = milestone;

    const tasks = await Task.find(filter)
      .populate('assignee', 'name email avatar role')
      .populate({ path: 'milestone', select: 'title status dueDate', match: { project: req.params.projectId } })
      .sort({ createdAt: -1 });

    res.json({ tasks });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list tasks' });
  }
}

async function initializeCounter(projectId) {
  // Initialize once under the project guard, including legacy projects with
  // gaps. Reserving before insertion may leave a gap but never recycles a key.
  const initialized = await Project.exists({ _id: projectId, taskCounter: { $exists: true } });
  if (!initialized) {
    const [row] = await Task.aggregate([
      { $match: { project: projectId, taskIdStr: /^CC-[0-9]+$/ } },
      { $group: { _id: null, last: { $max: { $toLong: { $substrBytes: ['$taskIdStr', 3, -1] } } } } },
    ]);
    await Project.updateOne({ _id: projectId, taskCounter: { $exists: false } },
      { $set: { taskCounter: row?.last ?? 0 } }, { timestamps: false });
  }
}

export async function createTask(req, res) {
  try {
    const { projectId } = req.params;
    const parse = createTaskSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    if (parse.data.status === 'Verified' || !(await validLinks(projectId, parse.data))) {
      return res.status(400).json({ error: 'Invalid initial task status or project reference' });
    }

    await initializeCounter(req.projectAuthority._id);
    const { taskCounter } = await Project.findByIdAndUpdate(projectId, { $inc: { taskCounter: 1 } },
      { returnDocument: 'after', timestamps: false }).select('taskCounter').lean();
    const taskIdStr = `CC-${taskCounter}`;

    const { title, description, assignee, priority, status, dueDate, acceptanceCriteria, milestone } = parse.data;

    const task = await Task.create({
      project: projectId,
      milestone: milestone || undefined,
      taskIdStr,
      title,
      description,
      assignee: assignee || undefined,
      priority,
      status: status || 'To Do',
      dueDate: dueDate ? new Date(dueDate) : undefined,
      acceptanceCriteria,
      createdBy: req.user._id,
    });

    const populatedTask = await Task.findById(task._id).populate('assignee', 'name email avatar');

    await Activity.create({
      project: projectId,
      user: req.user._id,
      action: 'task_created',
      description: `${req.user.name} created task ${taskIdStr}: ${title}`,
      relatedTask: task._id,
    });

    if (assignee && assignee !== req.user._id.toString()) {
      await Notification.create({
        recipient: assignee,
        title: `Task Assigned: ${taskIdStr}`,
        description: `${req.user.name} assigned task "${title}" to you.`,
        type: 'task_assigned',
        relatedProject: projectId,
        relatedTask: task._id,
        linkUrl: `/tasks`,
      });
    }

    res.status(201).json({ task: populatedTask });
  } catch (err) {
    console.error('createTask error:');
    res.status(500).json({ error: 'Failed to create task' });
  }
}

export async function getTask(req, res) {
  try {
    const { taskId } = req.params;
    const task = await Task.findOne({ _id: taskId, project: req.params.projectId })
      .populate('assignee', 'name email avatar role')
      .populate({ path: 'milestone', select: 'title status dueDate', match: { project: req.params.projectId } });

    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    res.json({ task });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get task' });
  }
}

export async function updateTask(req, res) {
  try {
    const { taskId } = req.params;
    const parse = updateTaskSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: parse.error.issues[0].message });
      return;
    }

    const existing = await Task.findOne({ _id: taskId, project: req.params.projectId });
    if (!existing) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    if (!(await validLinks(req.params.projectId, parse.data))) {
      return res.status(400).json({ error: 'Invalid project reference' });
    }

    // SPEC RULE: A task must not become Verified merely because the assignee marks it complete.
    // The evidence verification workflow must govern that transition.
    if (parse.data.status === 'Verified' && existing.status !== 'Verified') {
      res.status(400).json({
        error: 'Tasks cannot be directly moved to Verified. Verification requires evidence submission and teammate/faculty verification.',
      });
      return;
    }

    const updated = await Task.findOneAndUpdate({ _id: taskId, project: req.params.projectId }, parse.data, { returnDocument: 'after' })
      .populate('assignee', 'name email avatar role')
      .populate({ path: 'milestone', select: 'title status dueDate', match: { project: req.params.projectId } });

    if (parse.data.status && parse.data.status !== existing.status) {
      await Activity.create({
        project: existing.project,
        user: req.user._id,
        action: 'task_status_changed',
        description: `${req.user.name} moved task ${existing.taskIdStr} to ${parse.data.status}`,
        relatedTask: existing._id,
      });
    }

    res.json({ task: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update task' });
  }
}

export async function deleteTask(req, res) {
  try {
    const { taskId } = req.params;
    const task = await Task.findOne({ _id: taskId, project: req.params.projectId });
    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    await initializeCounter(req.projectAuthority._id);
    await Task.findOneAndDelete({ _id: taskId, project: req.params.projectId });
    res.json({ message: 'Task deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete task' });
  }
}
