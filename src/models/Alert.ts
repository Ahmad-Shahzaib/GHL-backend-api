import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../tenancy';

export interface IAlert extends Document {
  clinicId:           Types.ObjectId;
  locationId:         string;
  alert_type:         string;
  severity:           'critical' | 'warning' | 'info';
  title:              string;
  description:        string;
  affected_resource:  string;
  recommended_action: string;
  date:               string;
  revenue_impact:     number;
  is_resolved:        boolean;
  resolved_at?:       Date | null;
  triggered_by:       string;
  metadata:           Record<string, any>;
  rule_key?:          string | null;
  dedupe_key?:        string | null;
  assignee_user_id?:  Types.ObjectId | null;
  entity_type?:       string | null;
  entity_id?:         string | null;
  link?:              string | null;
  resolved_by?:       'user' | 'auto' | null;
  createdAt:          Date;
  updatedAt:          Date;
}

const AlertSchema = new Schema<IAlert>(
  {
    clinicId:           { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    locationId:         { type: String, required: true, index: true },
    alert_type:         { type: String, required: true },
    severity:           { type: String, enum: ['critical', 'warning', 'info'], required: true },
    title:              { type: String, required: true },
    description:        { type: String, default: '' },
    affected_resource:  { type: String, default: '' },
    recommended_action: { type: String, default: '' },
    date:               { type: String, default: () => new Date().toISOString().split('T')[0] },
    revenue_impact:     { type: Number, default: 0 },
    is_resolved:        { type: Boolean, default: false, index: true },
    resolved_at:        { type: Date, default: null },
    triggered_by:       { type: String, default: 'manual' },
    metadata:           { type: Schema.Types.Mixed, default: {} },
    // Rule-generated violations (M4.3)
    rule_key:           { type: String, default: null },
    dedupe_key:         { type: String, default: null },
    assignee_user_id:   { type: Schema.Types.ObjectId, ref: 'User', default: null },
    entity_type:        { type: String, default: null },
    entity_id:          { type: String, default: null },
    link:               { type: String, default: null },
    resolved_by:        { type: String, enum: ['user', 'auto', null], default: null },
  },
  { timestamps: true }
);

AlertSchema.index({ clinicId: 1, createdAt: -1 });
AlertSchema.index({ clinicId: 1, is_resolved: 1, createdAt: -1 });
AlertSchema.index({ clinicId: 1, severity: 1, createdAt: -1 });
AlertSchema.index({ clinicId: 1, alert_type: 1, createdAt: -1 });
// One open violation per rule and record; once resolved it may fire again later.
AlertSchema.index({ clinicId: 1, dedupe_key: 1 }, { unique: true, partialFilterExpression: { is_resolved: false, dedupe_key: { $type: 'string' } } });
AlertSchema.index({ clinicId: 1, rule_key: 1, is_resolved: 1 });
AlertSchema.plugin(tenantPlugin);
export const Alert = mongoose.model<IAlert>('Alert', AlertSchema);
