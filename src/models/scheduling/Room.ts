import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { ExternalRef, externalRefSchema, tenantOptions } from '../shared';
export interface IRoom extends Document { clinicId: Types.ObjectId; locationId?: Types.ObjectId|null; name: string; capacity: number; equipmentIds: Types.ObjectId[]; status: 'active'|'out_of_service'|'inactive'; externalRefs: ExternalRef[]; deletedAt: Date|null }
const schema = new Schema<IRoom>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, locationId: { type: Schema.Types.ObjectId, ref: 'Location', default: undefined, index: true },  name: { type: String, required: true, trim: true }, capacity: { type: Number, min: 1, validate: Number.isInteger, default: 1 }, equipmentIds: [{ type: Schema.Types.ObjectId, ref: 'Equipment' }], status: { type: String, enum: ['active','out_of_service','inactive'], default: 'active' }, externalRefs: { type: [externalRefSchema], default: [] }, deletedAt: { type: Date, default: null } }, tenantOptions);
schema.index({ clinicId: 1, name: 1 }, { unique: true }); schema.index({ clinicId: 1, status: 1 });
schema.plugin(tenantPlugin);
export const Room = mongoose.model<IRoom>('Room', schema);
