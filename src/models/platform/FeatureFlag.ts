import mongoose, { Document, Schema, Types } from 'mongoose';

/** Platform-wide feature switch (M5.2). Not tenant-scoped: managed by super admins only. */
export interface IFeatureFlag extends Document { key: string; enabled: boolean; enabledClinicIds: Types.ObjectId[]; disabledClinicIds: Types.ObjectId[]; updatedBy: Types.ObjectId | null }
const schema = new Schema<IFeatureFlag>({
  key: { type: String, required: true, unique: true },
  enabled: { type: Boolean, required: true },
  enabledClinicIds: [{ type: Schema.Types.ObjectId, ref: 'Clinic' }],
  disabledClinicIds: [{ type: Schema.Types.ObjectId, ref: 'Clinic' }],
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });
export const FeatureFlag = mongoose.model<IFeatureFlag>('FeatureFlag', schema);
