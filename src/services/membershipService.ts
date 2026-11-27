import { Types } from 'mongoose';
import { Clinic, Invoice, Membership, PatientPackage } from '../models';
import { createInvoice } from './invoiceService';
import { tenantContext } from '../tenancy';
import { logger } from '../utils/logger';

/** Add one billing interval, keeping the day of month where possible (Jan 31 + 1 month = Feb 28/29, not Mar 3). */
export function addInterval(from: Date, interval: 'month' | 'year', count = 1): Date {
  const d = new Date(from);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  if (interval === 'month') d.setUTCMonth(d.getUTCMonth() + count); else d.setUTCFullYear(d.getUTCFullYear() + count);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

const MAX_CATCH_UP = 3; // never bulk-generate more than this many missed periods in one run
const PAST_DUE_AFTER_DAYS = 14;

export interface BillingRun { invoices: number; pastDue: number; packagesExpired: number }

/** Bill memberships that are due, mark overdue ones past_due, and expire old packages. Safe to run repeatedly. */
export async function runMembershipBilling(clinicId: string, now = new Date()): Promise<BillingRun> {
  return tenantContext.run({ clinicId, userId: 'system-membership-billing', role: 'owner' }, async () => {
    const result: BillingRun = { invoices: 0, pastDue: 0, packagesExpired: 0 };
    const cid = new Types.ObjectId(clinicId);

    const due = await Membership.find({ clinicId: cid, status: 'active', nextBillingAt: { $lte: now } });
    for (const m of due) {
      for (let i = 0; i < MAX_CATCH_UP && m.nextBillingAt <= now; i++) {
        const periodStart = m.nextBillingAt;
        // One invoice per period: skip if this period was already billed (e.g. a previous run crashed before saving).
        const exists = await Invoice.exists({ clinicId: cid, membershipId: m._id, issuedAt: { $gte: periodStart, $lt: addInterval(periodStart, m.interval) } });
        if (!exists) {
          const invoice = await createInvoice(clinicId, null, {
            patientId: String(m.patientId), membershipId: m._id,
            lineItems: [{ description: `${m.name} membership (${m.interval}ly)`, quantity: 1, unitPriceCents: m.priceCents }],
            dueAt: new Date(periodStart.getTime() + 7 * 86_400_000), // payable within a week
          });
          // Back-date issue time to the billing period so the duplicate check above stays exact.
          await Invoice.updateOne({ _id: invoice._id }, { $set: { issuedAt: periodStart } });
          result.invoices++;
        }
        m.lastBilledAt = new Date();
        m.nextBillingAt = addInterval(periodStart, m.interval);
        await m.save();
      }
    }

    // Past due: an unpaid membership invoice older than the grace period.
    const cutoff = new Date(now.getTime() - PAST_DUE_AFTER_DAYS * 86_400_000);
    const overdue = await Invoice.distinct('membershipId', { clinicId: cid, membershipId: { $ne: null }, status: { $in: ['open', 'partially_paid'] }, issuedAt: { $lt: cutoff } }, {});
    if (overdue.length) {
      const r = await Membership.updateMany({ clinicId: cid, _id: { $in: overdue }, status: 'active' }, { $set: { status: 'past_due' } });
      result.pastDue = r.modifiedCount;
    }
    // A past_due member who has paid up goes back to active.
    const stillOwing = new Set((await Invoice.distinct('membershipId', { clinicId: cid, membershipId: { $ne: null }, status: { $in: ['open', 'partially_paid'] }, issuedAt: { $lt: cutoff } }, {})).map(String));
    const recovered = (await Membership.find({ clinicId: cid, status: 'past_due' }).select('_id').lean()).filter(m => !stillOwing.has(String(m._id)));
    if (recovered.length) await Membership.updateMany({ _id: { $in: recovered.map(m => m._id) } }, { $set: { status: 'active' } });

    const expired = await PatientPackage.updateMany({ clinicId: cid, status: 'active', expiresAt: { $ne: null, $lte: now } }, { $set: { status: 'expired' } });
    result.packagesExpired = expired.modifiedCount;
    return result;
  });
}

class MembershipScheduler {
  private timer: NodeJS.Timeout | null = null;
  start(everyMinutes = 60): void {
    if (this.timer) return;
    const run = async () => {
      const clinics = await tenantContext.bypass(() => Clinic.find({ deletedAt: null }).select('_id').lean());
      for (const c of clinics) {
        try { const r = await runMembershipBilling(String(c._id)); if (r.invoices || r.pastDue || r.packagesExpired) logger.info('Membership billing', { clinicId: String(c._id), ...r }); }
        catch (error) { logger.error('Membership billing failed', { clinicId: String(c._id), error: error instanceof Error ? error.message : String(error) }); }
      }
    };
    setTimeout(() => void run(), 90_000).unref();
    this.timer = setInterval(() => void run(), everyMinutes * 60_000);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
export const membershipScheduler = new MembershipScheduler();
