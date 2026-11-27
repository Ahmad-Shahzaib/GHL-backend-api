import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../tenancy';

export interface ITreatment extends Document {
  clinicId: Types.ObjectId;
  externalId?: string;
  priceCents?: number;
  durationMinutes?: number;
  locationId:             string;
  name:                   string;
  category:               string;
  price:                  number;
  duration_minutes:       number;
  buffer_minutes:         number;
  setup_minutes:          number;
  required_equipment:     string[];
  costOfGoodsCents:       number;
  unitsUsed:              number;
  prime_hour_eligible:    boolean;
  revenue_per_hour:       number;
  rph_tier:               number;
  room_type:              string;
  provider_qualification: string;
  isActive:               boolean;
  createdAt:              Date;
  updatedAt:              Date;
}

const TreatmentSchema = new Schema<ITreatment>({
  clinicId:              { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
  externalId:            { type: String, trim: true },
  priceCents:            { type: Number, min: 0, validate: Number.isInteger },
  durationMinutes:       { type: Number, min: 1, validate: Number.isInteger },
  locationId:             { type: String, required: true, index: true },
  name:                   { type: String, required: true },
  category:               { type: String, required: true, default: 'mid_ticket' },
  price:                  { type: Number, required: true, default: 0 },
  duration_minutes:       { type: Number, required: true, default: 60 },
  buffer_minutes:         { type: Number, default: 10 },
  setup_minutes:          { type: Number, default: 0 },
  required_equipment:     { type: [String], default: [] },
  costOfGoodsCents:       { type: Number, min: 0, validate: Number.isInteger, default: 0 },
  unitsUsed:              { type: Number, min: 0, default: 0 },
  prime_hour_eligible:    { type: Boolean, default: true },
  revenue_per_hour:       { type: Number, default: 0 },
  rph_tier:               { type: Number, default: 4 },
  room_type:              { type: String, default: '' },
  provider_qualification: { type: String, default: '' },
  isActive:               { type: Boolean, default: true },
}, { timestamps: true });

TreatmentSchema.plugin(tenantPlugin);
TreatmentSchema.index(
  { clinicId: 1, externalId: 1 },
  { unique: true, partialFilterExpression: { externalId: { $type: 'string' } } }
);
TreatmentSchema.index({ clinicId: 1, isActive: 1, name: 1 });
TreatmentSchema.index({ clinicId: 1, rph_tier: 1 });
TreatmentSchema.index({ clinicId: 1, category: 1 });
export const Treatment = mongoose.model<ITreatment>('Treatment', TreatmentSchema);
