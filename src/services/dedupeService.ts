import crypto from 'crypto';
import { Types } from 'mongoose';
import { Appointment, Patient, Payment, Opportunity, PatientActivity, Invoice, PatientPackage, Membership } from '../models';
import { Errors } from '../middleware/errorHandler';
import { tenantContext } from '../tenancy';
import { recomputeLifecycle } from './lifecycleService';

// ── Normalisation (shared by every duplicate check; providers can reuse these) ───────────────
export const normalizeEmail = (v?: string | null) => (v || '').trim().toLowerCase() || null;
/** Digits only, last 10 (so +1 555… and 555… match). Numbers shorter than 7 digits are ignored. */
export const normalizePhone = (v?: string | null) => { const d = (v || '').replace(/\D/g, ''); return d.length >= 7 ? d.slice(-10) : null; };
const letters = (v?: string | null) => (v || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');
export const normalizeName = (first?: string | null, last?: string | null) => { const f = letters(first), l = letters(last); return f && l ? `${f}|${l}` : null; };
const dobKey = (d?: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export interface DuplicateGroup {
  id: string;
  confidence: 'high' | 'medium';
  reasons: Array<'email' | 'phone' | 'name+dob'>;
  patients: Array<{ id: string; firstName: string; lastName: string; email: string | null; phone: string | null; dob: Date | null; lifecycleStage: string; visitCount: number; createdAt: Date; sources: string[] }>;
}

type Row = { _id: Types.ObjectId; firstName: string; lastName: string; email: string | null; phone: string | null; dob: Date | null; lifecycleStage: string; visitCount: number; createdAt: Date; externalRefs?: { source: string }[] };

/** Group patients that share an email, a phone number, or the same name and date of birth. */
export function groupDuplicates(rows: Row[]): DuplicateGroup[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; let c = x; while (parent.get(c) !== r) { const n = parent.get(c)!; parent.set(c, r); c = n; } return r; };
  const union = (a: string, b: string) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const keys = new Map<string, { reason: 'email' | 'phone' | 'name+dob'; ids: string[] }>();
  const add = (reason: 'email' | 'phone' | 'name+dob', key: string | null, id: string) => {
    if (!key) return;
    const k = `${reason}:${key}`;
    const entry = keys.get(k) || { reason, ids: [] };
    entry.ids.push(id); keys.set(k, entry);
  };
  for (const r of rows) {
    const id = String(r._id); parent.set(id, id);
    add('email', normalizeEmail(r.email), id);
    add('phone', normalizePhone(r.phone), id);
    const name = normalizeName(r.firstName, r.lastName), dob = dobKey(r.dob);
    if (name && dob) add('name+dob', `${name}|${dob}`, id);
  }
  const reasonsByRoot = new Map<string, Set<'email' | 'phone' | 'name+dob'>>();
  for (const entry of keys.values()) if (entry.ids.length > 1) for (const id of entry.ids.slice(1)) union(entry.ids[0], id);
  for (const entry of keys.values()) if (entry.ids.length > 1) { const root = find(entry.ids[0]); (reasonsByRoot.get(root) || reasonsByRoot.set(root, new Set()).get(root)!).add(entry.reason); }

  const members = new Map<string, Row[]>();
  for (const r of rows) { const root = find(String(r._id)); (members.get(root) || members.set(root, []).get(root)!).push(r); }
  const groups: DuplicateGroup[] = [];
  for (const [root, list] of members) {
    if (list.length < 2) continue;
    const reasons = [...(reasonsByRoot.get(root) || [])];
    const ids = list.map(r => String(r._id)).sort();
    groups.push({
      id: crypto.createHash('sha1').update(ids.join(',')).digest('hex').slice(0, 16),
      confidence: reasons.includes('email') || reasons.includes('phone') ? 'high' : 'medium',
      reasons,
      patients: list.sort((a, b) => b.visitCount - a.visitCount || +a.createdAt - +b.createdAt).map(r => ({
        id: String(r._id), firstName: r.firstName, lastName: r.lastName, email: r.email, phone: r.phone, dob: r.dob, lifecycleStage: r.lifecycleStage,
        visitCount: r.visitCount || 0, createdAt: r.createdAt, sources: [...new Set((r.externalRefs || []).map(x => x.source))],
      })),
    });
  }
  return groups.sort((a, b) => (a.confidence === b.confidence ? b.patients.length - a.patients.length : a.confidence === 'high' ? -1 : 1));
}

export async function findDuplicateGroups(clinicId: string): Promise<DuplicateGroup[]> {
  const rows = await Patient.find({ clinicId, deletedAt: null }).select('firstName lastName email phone dob lifecycleStage visitCount createdAt externalRefs').lean();
  return groupDuplicates(rows as unknown as Row[]);
}

// ── Merge ────────────────────────────────────────────────────────────────────────────────

/** Everything that points at a patient and must follow the merge. */
const PATIENT_REFERENCES = [Appointment, Payment, Opportunity, PatientActivity, Invoice, PatientPackage, Membership] as const;

export interface MergeResult { primaryId: string; merged: number; moved: Record<string, number> }

/**
 * Merge `duplicateIds` into `primaryId`. Related records are re-pointed, blank fields on the primary are filled from the
 * duplicates, tags/external ids are united, and each duplicate is soft-deleted with `mergedIntoId`.
 * Consent is the most conservative value (a channel stays on only if every record had it on).
 */
export async function mergePatients(clinicId: string, primaryId: string, duplicateIds: string[]): Promise<MergeResult> {
  const ids = [...new Set(duplicateIds)];
  if (!ids.length) throw Errors.BadRequest('Choose at least one duplicate to merge');
  if (ids.length > 10) throw Errors.BadRequest('Merge at most 10 records at a time');
  if (ids.includes(primaryId)) throw Errors.BadRequest('The primary record cannot also be a duplicate');
  for (const id of [primaryId, ...ids]) if (!Types.ObjectId.isValid(id)) throw Errors.BadRequest('Invalid patient id');

  return tenantContext.bypass(async () => {
    const cid = new Types.ObjectId(clinicId);
    const primary = await Patient.findOne({ _id: primaryId, clinicId: cid, deletedAt: null });
    const dups = await Patient.find({ _id: { $in: ids }, clinicId: cid, deletedAt: null });
    if (!primary) throw Errors.NotFound('Primary patient not found');
    if (dups.length !== ids.length) throw Errors.NotFound('One or more duplicates were not found (they may already be merged)');

    const moved: Record<string, number> = {};
    for (const dup of dups) {
      for (const model of PATIENT_REFERENCES) {
        const result = await (model as any).updateMany({ clinicId: cid, patientId: dup._id }, { $set: { patientId: primary._id } });
        moved[model.modelName] = (moved[model.modelName] || 0) + (result.modifiedCount || 0);
      }
      for (const key of ['email', 'phone', 'dob', 'leadSource', 'source'] as const) if (!primary[key] && dup[key]) (primary as any)[key] = dup[key];
      for (const key of ['source', 'medium', 'campaign', 'content', 'term'] as const) if (!primary.utm?.[key] && dup.utm?.[key]) primary.set(`utm.${key}`, dup.utm[key]);
      primary.tags = [...new Set([...(primary.tags || []), ...(dup.tags || [])])];
      const refs = new Map((primary.externalRefs || []).map(r => [`${r.source}:${r.externalId}`, { source: r.source, externalId: r.externalId }]));
      for (const r of dup.externalRefs || []) refs.set(`${r.source}:${r.externalId}`, { source: r.source, externalId: r.externalId });
      primary.externalRefs = [...refs.values()];
      for (const ch of ['marketing', 'sms', 'email'] as const) primary.set(`consent.${ch}`, Boolean(primary.consent?.[ch]) && Boolean(dup.consent?.[ch]));
      if (dup.notes && dup.notes !== primary.notes) primary.notes = [primary.notes, dup.notes].filter(Boolean).join('\n---\n');
    }
    await primary.save();
    // Soft-delete duplicates only after everything was re-pointed, so a failure above leaves the data intact.
    await Patient.updateMany({ _id: { $in: ids }, clinicId: cid }, { $set: { deletedAt: new Date(), status: 'inactive', mergedIntoId: primary._id } });
    await recomputeLifecycle(clinicId, [primaryId]);
    return { primaryId, merged: dups.length, moved };
  });
}
