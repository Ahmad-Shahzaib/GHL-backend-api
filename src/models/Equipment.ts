import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../tenancy';

export interface IEquipment extends Document {
  clinicId: Types.ObjectId;
  externalId?: string;
  monthlyCostCents?: number;
  purchaseCostCents?: number;
  locationId?:    Types.ObjectId | null;
  name:           string;
  is_fully_paid:  boolean;
  monthly_cost:   number;
  createdAt:      Date;
  updatedAt:      Date;
}

const EquipmentSchema = new Schema<IEquipment>(
  {
    clinicId:         { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true },
    externalId:       { type: String, trim: true },
    monthlyCostCents: { type: Number, min: 0, validate: Number.isInteger },
    purchaseCostCents: { type: Number, min: 0, validate: Number.isInteger, default: 0 },
    locationId:    { type: Schema.Types.ObjectId, ref: 'Location', default: undefined, index: true },
    name:          { type: String, required: true },
    is_fully_paid: { type: Boolean, default: false },
    monthly_cost:  { type: Number, default: 0 },
  },
  { timestamps: true }
);

EquipmentSchema.plugin(tenantPlugin);
EquipmentSchema.index(
  { clinicId: 1, externalId: 1 },
  { unique: true, partialFilterExpression: { externalId: { $type: 'string' } } }
);
EquipmentSchema.index({ clinicId: 1, name: 1 });
EquipmentSchema.index({ clinicId: 1, createdAt: 1 });
export const Equipment = mongoose.model<IEquipment>('Equipment', EquipmentSchema);
