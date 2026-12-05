import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { ExternalRef, externalRefSchema, tenantOptions } from '../shared';

export const LIFECYCLE_STAGES = ['lead', 'consult', 'patient', 'repeat', 'lapsed'] as const;
export type LifecycleStage = (typeof LIFECYCLE_STAGES)[number];

export interface Utm { source: string | null; medium: string | null; campaign: string | null; content: string | null; term: string | null }
export interface Consent { marketing: boolean; sms: boolean; email: boolean; updatedAt: Date | null }

export interface IPatient extends Document {
  clinicId: Types.ObjectId;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  /** Digits-only form of `phone` (last 10) used for matching; maintained automatically. */
  phoneKey: string | null;
  dob: Date | null;
  status: 'lead' | 'active' | 'inactive';
  /** Legacy free-text source; `leadSource` is the structured field used for attribution. */
  source: string | null;
  leadSource: string | null;
  utm: Utm;
  /** Ad click identifiers captured with the lead, for attribution and the Meta Conversions API. */
  clickIds: { fbclid: string | null; fbc: string | null; fbp: string | null; gclid: string | null };
  /** Ad the lead came from, when known (Meta Lead Ads, or utm_* ids). */
  adRef: { platform: string | null; campaignId: string | null; adSetId: string | null; adId: string | null };
  tags: string[];
  consent: Consent;
  /** Computed from appointments by the lifecycle service; do not set by hand. */
  lifecycleStage: LifecycleStage;
  lifecycleUpdatedAt: Date | null;
  visitCount: number;
  firstVisitAt: Date | null;
  lastVisitAt: Date | null;
  notes: string | null;
  /** Set when this record was merged into another patient. */
  mergedIntoId: Types.ObjectId | null;
  externalRefs: ExternalRef[];
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const text = { type: String, default: null, trim: true };

const schema = new Schema<IPatient>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  firstName: { type: String, required: true, trim: true },
  lastName: { type: String, required: true, trim: true },
  email: { type: String, default: null, lowercase: true, trim: true },
  phone: { type: String, default: null },
  phoneKey: { type: String, default: null },
  dob: { type: Date, default: null },
  status: { type: String, enum: ['lead', 'active', 'inactive'], default: 'active' },
  source: { type: String, default: null },
  leadSource: { ...text },
  utm: {
    source: { ...text }, medium: { ...text }, campaign: { ...text }, content: { ...text }, term: { ...text },
  },
  clickIds: { fbclid: { ...text }, fbc: { ...text }, fbp: { ...text }, gclid: { ...text } },
  adRef: { platform: { ...text }, campaignId: { ...text }, adSetId: { ...text }, adId: { ...text } },
  tags: { type: [String], default: [] },
  consent: {
    marketing: { type: Boolean, default: false },
    sms: { type: Boolean, default: false },
    email: { type: Boolean, default: false },
    updatedAt: { type: Date, default: null },
  },
  lifecycleStage: { type: String, enum: LIFECYCLE_STAGES, default: 'lead' },
  lifecycleUpdatedAt: { type: Date, default: null },
  visitCount: { type: Number, default: 0 },
  firstVisitAt: { type: Date, default: null },
  lastVisitAt: { type: Date, default: null },
  notes: { type: String, default: null },
  mergedIntoId: { type: Schema.Types.ObjectId, ref: 'Patient', default: null },
  externalRefs: { type: [externalRefSchema], default: [] },
  deletedAt: { type: Date, default: null },
}, tenantOptions);

schema.index({ clinicId: 1, lastName: 1, firstName: 1 });
schema.index({ clinicId: 1, email: 1 });
schema.index({ clinicId: 1, phone: 1 });
schema.index({ clinicId: 1, phoneKey: 1 });
schema.pre('save', function () {
  if (this.isModified('phone')) { const d = (this.phone || '').replace(/\D/g, ''); this.phoneKey = d.length >= 7 ? d.slice(-10) : null; }
});
schema.index({ clinicId: 1, lifecycleStage: 1 });
schema.index({ clinicId: 1, tags: 1 });
schema.index({ clinicId: 1, leadSource: 1 });
// Patient table sorts (newest, last visit, most visits).
schema.index({ clinicId: 1, createdAt: -1 });
schema.index({ clinicId: 1, lastVisitAt: -1 });
schema.index({ clinicId: 1, 'externalRefs.source': 1, 'externalRefs.externalId': 1 });
schema.plugin(tenantPlugin);
export const Patient = mongoose.model<IPatient>('Patient', schema);
