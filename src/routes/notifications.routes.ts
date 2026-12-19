import { Router } from 'express';
import { Types } from 'mongoose';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Notification, User } from '../models';
import { tenantContext } from '../tenancy';

/** The signed-in user's own notifications and preferences (M4.5). Nobody can read another user's. */
const router = Router();
const me = (req: { user?: { id?: string } }) => new Types.ObjectId(String(req.user!.id));

router.get('/', asyncHandler(async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
  const filter: Record<string, unknown> = { userId: me(req) };
  if (req.query.unread === 'true') filter.readAt = null;
  const [items, unread] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
    Notification.countDocuments({ userId: me(req), readAt: null }),
  ]);
  res.json({ success: true, data: { unread, items: items.map(n => ({ id: String(n._id), kind: n.kind, severity: n.severity, title: n.title, body: n.body, link: n.link, readAt: n.readAt, createdAt: n.createdAt })) } });
}));

router.get('/unread-count', asyncHandler(async (req, res) => {
  res.json({ success: true, data: { unread: await Notification.countDocuments({ userId: me(req), readAt: null }) } });
}));

router.post('/read-all', asyncHandler(async (req, res) => {
  const r = await Notification.updateMany({ userId: me(req), readAt: null }, { $set: { readAt: new Date() } });
  res.json({ success: true, data: { updated: r.modifiedCount } });
}));

router.get('/preferences', asyncHandler(async (req, res) => {
  const user = await tenantContext.bypass(() => User.findById(me(req)).select('notificationPrefs').lean());
  res.json({ success: true, data: { emailAlerts: user?.notificationPrefs?.emailAlerts ?? true, digest: user?.notificationPrefs?.digest ?? 'weekly' } });
}));

router.put('/preferences', asyncHandler(async (req, res) => {
  const set: Record<string, unknown> = {};
  if (req.body.emailAlerts !== undefined) set['notificationPrefs.emailAlerts'] = Boolean(req.body.emailAlerts);
  if (req.body.digest !== undefined) {
    if (!['off', 'weekly', 'monthly'].includes(req.body.digest)) throw Errors.BadRequest('digest must be off, weekly or monthly');
    set['notificationPrefs.digest'] = req.body.digest;
  }
  if (!Object.keys(set).length) throw Errors.BadRequest('Nothing to update');
  const user = await tenantContext.bypass(() => User.findByIdAndUpdate(me(req), { $set: set }, { returnDocument: 'after' }).select('notificationPrefs').lean());
  res.json({ success: true, data: { emailAlerts: user?.notificationPrefs?.emailAlerts ?? true, digest: user?.notificationPrefs?.digest ?? 'weekly' } });
}));

router.delete('/read', asyncHandler(async (req, res) => {
  const r = await Notification.deleteMany({ userId: me(req), readAt: { $ne: null } });
  res.json({ success: true, data: { deleted: r.deletedCount } });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) throw Errors.NotFound('Notification not found');
  const r = await Notification.deleteOne({ _id: req.params.id, userId: me(req) });
  if (!r.deletedCount) throw Errors.NotFound('Notification not found');
  res.json({ success: true, data: { deleted: 1 } });
}));

router.post('/:id/read', asyncHandler(async (req, res) => {
  if (!Types.ObjectId.isValid(String(req.params.id))) throw Errors.NotFound('Notification not found');
  const n = await Notification.findOneAndUpdate({ _id: req.params.id, userId: me(req) }, { $set: { readAt: new Date() } }, { returnDocument: 'after' }).lean();
  if (!n) throw Errors.NotFound('Notification not found');
  res.json({ success: true, data: { id: String(n._id), readAt: n.readAt } });
}));

export default router;
