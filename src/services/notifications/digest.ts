import { Types } from 'mongoose';
import { Clinic, User } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { hasView, resolvePermissions } from '../../utils/permissions';
import { getKpiOverview, KpiResult } from '../kpi/engine';
import { emailLayout, escapeHtml, sendEmail } from './mailer';

/**
 * Scheduled KPI digest emails (M3.2 "scheduled reports", delivered via M4.5).
 * Weekly digests go out on Mondays, monthly on the 1st, from 07:00 in the clinic's time zone.
 */
const DAY = 86400000;

/** Local calendar parts of `now` in a time zone. */
export function localParts(now: Date, timeZone: string): { weekday: number; day: number; hour: number } {
  let tz = timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = 'UTC'; }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', day: 'numeric', hour: 'numeric', hourCycle: 'h23' }).formatToParts(now).map(p => [p.type, p.value]));
  return { weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday), day: Number(parts.day), hour: Number(parts.hour) };
}

/** Pure: is a digest due for this user right now? */
export function digestDue(kind: 'weekly' | 'monthly', now: Date, timeZone: string, lastSentAt: Date | null): boolean {
  const p = localParts(now, timeZone);
  if (p.hour < 7) return false;
  if (kind === 'weekly' && p.weekday !== 1) return false;
  if (kind === 'monthly' && p.day !== 1) return false;
  // Not twice in the same day window (the scheduler runs hourly).
  return !lastSentAt || now.getTime() - lastSentAt.getTime() > 20 * 3600000;
}

const fmt = (m: KpiResult) => {
  if (m.value === null) return '—';
  if (m.unit === 'cents') return `$${(m.value / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  if (m.unit === 'cents_per_hour') return `$${(m.value / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}/hr`;
  if (m.unit === 'percent') return `${m.value}%`;
  return m.value.toLocaleString('en-US');
};

export function digestHtml(clinicName: string, kind: 'weekly' | 'monthly', metrics: KpiResult[], score: number | null): { subject: string; html: string } {
  const keys = ['revenue', 'revenue_per_hour', 'appointments_attended', 'new_patients', 'schedule_efficiency', 'no_show_rate', 'room_utilization', 'outstanding_balance'];
  const rows = keys.map(k => metrics.find(m => m.key === k)).filter((m): m is KpiResult => Boolean(m)).map(m => {
    const change = m.momPct === null ? '' : `${m.momPct > 0 ? '▲' : m.momPct < 0 ? '▼' : ''} ${Math.abs(m.momPct)}%`;
    const color = m.trendIsGood === null ? '#71717a' : m.trendIsGood ? '#15803d' : '#b91c1c';
    return `<tr><td style="padding:7px 0;border-bottom:1px solid #f4f4f5">${escapeHtml(m.name)}</td><td style="padding:7px 0;border-bottom:1px solid #f4f4f5;text-align:right;font-weight:600">${escapeHtml(fmt(m))}</td><td style="padding:7px 0 7px 12px;border-bottom:1px solid #f4f4f5;text-align:right;color:${color};white-space:nowrap">${escapeHtml(change)}</td></tr>`;
  }).join('');
  const off = metrics.filter(m => m.status === 'off').map(m => escapeHtml(m.name));
  const period = kind === 'weekly' ? 'last 7 days' : 'last month';
  const body = `<p>${escapeHtml(clinicName)}, ${period}, compared with the period before.</p>
<table role="presentation" width="100%" style="border-collapse:collapse;font-size:14px">${rows}</table>
<p style="margin-top:16px">${score === null ? '' : `<strong>${score}%</strong> of KPIs with a target are on target. `}${off.length ? `Needs attention: ${off.join(', ')}.` : ''}</p>`;
  return { subject: `${clinicName}: your ${kind} KPI summary`, html: emailLayout({ title: `Your ${kind} summary`, bodyHtml: body, actionLabel: 'Open Reports & KPIs', actionPath: '/dashboard/reports', footer: 'Change or turn off this summary in Notification settings.' }) };
}

/** Send any digests that are due. Returns how many were sent. */
export async function runDigests(now = new Date()): Promise<number> {
  const clinics = await tenantContext.bypass(() => Clinic.find({ deletedAt: null }).select('name timezone').lean());
  let sent = 0;
  for (const clinic of clinics) {
    const users = await tenantContext.bypass(() => User.find({ clinicId: clinic._id, isActive: true, 'notificationPrefs.digest': { $in: ['weekly', 'monthly'] } }).select('email role permissions notificationPrefs').lean());
    for (const kind of ['weekly', 'monthly'] as const) {
      const due = users.filter(u => u.notificationPrefs?.digest === kind && hasView(resolvePermissions(u.role, u.permissions), 'reports') && digestDue(kind, now, clinic.timezone || 'UTC', u.notificationPrefs?.lastDigestAt ?? null));
      if (!due.length) continue;
      const range = kind === 'weekly' ? { start: new Date(now.getTime() - 7 * DAY), end: now } : (() => { const s = new Date(now); s.setUTCMonth(s.getUTCMonth() - 1); return { start: s, end: now }; })();
      const store = { clinicId: String(clinic._id), userId: 'system', role: 'owner' };
      const overview = await tenantContext.run(store, () => getKpiOverview(String(clinic._id), range));
      const { subject, html } = digestHtml(clinic.name, kind, overview.metrics, overview.score);
      for (const u of due) {
        const r = await sendEmail({ to: u.email, subject, html });
        if (r.delivered || r.provider === 'log') {
          await tenantContext.bypass(() => User.updateOne({ _id: u._id as Types.ObjectId }, { $set: { 'notificationPrefs.lastDigestAt': now } }));
          if (r.delivered) sent += 1;
        }
      }
    }
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;
export const digestScheduler = {
  start(): void {
    if (timer) return;
    const tick = () => runDigests().then(n => { if (n) logger.info(`Sent ${n} KPI digest email(s)`); }).catch(e => logger.warn('Digest run failed', { error: e instanceof Error ? e.message : String(e) }));
    timer = setInterval(tick, 3600000);
    timer.unref?.();
  },
  stop(): void { if (timer) clearInterval(timer); timer = null; },
};
