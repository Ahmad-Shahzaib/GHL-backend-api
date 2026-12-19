import { Types } from 'mongoose';
import { Notification, User } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { hasView, resolvePermissions } from '../../utils/permissions';
import { emailLayout, escapeHtml, sendEmail } from './mailer';

/**
 * Deliver one event to people (M4.5): an in-app notification each, plus email for those who want it.
 * Recipients are named users, or everyone in the clinic who can view a module (e.g. "alerts").
 */
export interface NotifyInput {
  clinicId: string;
  kind: string;
  title: string;
  body: string;
  link?: string | null;
  severity?: 'critical' | 'warning' | 'info';
  userIds?: Array<string | Types.ObjectId>;
  /** Everyone active in the clinic with view access to this permission. Combined with userIds. */
  permission?: string;
  /** Send email too (respects each user's emailAlerts preference). */
  email?: boolean;
  actionLabel?: string;
}

export interface NotifyResult { notified: number; emailed: number }

type Recipient = { _id: Types.ObjectId; email: string; role: string; permissions?: string[]; notificationPrefs?: { emailAlerts?: boolean } };

export async function resolveRecipients(clinicId: string, userIds: Array<string | Types.ObjectId> = [], permission?: string): Promise<Recipient[]> {
  const cid = new Types.ObjectId(clinicId);
  return tenantContext.bypass(async () => {
    const or: Record<string, unknown>[] = [];
    const ids = userIds.filter(id => Types.ObjectId.isValid(String(id))).map(id => new Types.ObjectId(String(id)));
    if (ids.length) or.push({ _id: { $in: ids } });
    if (permission) or.push({});
    if (!or.length) return [];
    const users = await User.find({ clinicId: cid, isActive: true, $or: or }).select('email role permissions notificationPrefs').lean() as unknown as Recipient[];
    const wanted = new Set(ids.map(String));
    return users.filter(u => wanted.has(String(u._id)) || (permission ? hasView(resolvePermissions(u.role, u.permissions), permission) : false));
  });
}

export async function notify(input: NotifyInput): Promise<NotifyResult> {
  const recipients = await resolveRecipients(input.clinicId, input.userIds, input.permission);
  if (!recipients.length) return { notified: 0, emailed: 0 };
  const cid = new Types.ObjectId(input.clinicId);
  // The same unread message from the last day is not sent twice (repeated scans, double clicks, retries).
  const dupes = await tenantContext.bypass(() => Notification.find({ userId: { $in: recipients.map(r => r._id) }, kind: input.kind, title: input.title.slice(0, 200), readAt: null, createdAt: { $gte: new Date(Date.now() - 86_400_000) } }).select('userId').lean());
  const skip = new Set(dupes.map(d => String(d.userId)));
  recipients.splice(0, recipients.length, ...recipients.filter(r => !skip.has(String(r._id))));
  if (!recipients.length) return { notified: 0, emailed: 0 };
  const docs = await tenantContext.bypass(() => Notification.insertMany(recipients.map(r => ({
    clinicId: cid, userId: r._id, kind: input.kind, severity: input.severity || 'info', title: input.title.slice(0, 200), body: input.body.slice(0, 2000), link: input.link ?? null,
  }))));

  let emailed = 0;
  if (input.email) {
    const to = recipients.filter(r => r.notificationPrefs?.emailAlerts !== false && r.email);
    if (to.length) {
      const html = emailLayout({ title: input.title, bodyHtml: escapeHtml(input.body).replace(/\n/g, '<br>'), actionLabel: input.actionLabel || 'Open in Clinic Engine', actionPath: input.link });
      // One message per person: recipients never see each other's addresses.
      const results = await Promise.all(to.map(r => sendEmail({ to: r.email, subject: input.title, html })));
      const sentTo = to.filter((_, i) => results[i].delivered).map(r => String(r._id));
      emailed = sentTo.length;
      if (sentTo.length) {
        await tenantContext.bypass(() => Notification.updateMany({ _id: { $in: docs.filter(d => sentTo.includes(String(d.userId))).map(d => d._id) } }, { $set: { emailedAt: new Date() } }));
      }
    }
  }
  return { notified: docs.length, emailed };
}

/** Fire-and-forget wrapper for request handlers: a failed notification must never fail the user's action. */
export function notifyLater(input: NotifyInput): void {
  notify(input).catch(error => logger.warn('Notification failed', { kind: input.kind, error: error instanceof Error ? error.message : String(error) }));
}
