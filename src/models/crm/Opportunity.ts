import mongoose, { Document, Schema, Types } from 'mongoose';
import { tenantPlugin } from '../../tenancy';
import { ExternalRef, externalRefSchema, money, tenantOptions } from '../shared';
export interface IOpportunity extends Document { clinicId: Types.ObjectId; patientId: Types.ObjectId; title: string; pipelineId: Types.ObjectId|null; stageId: Types.ObjectId|null; status: 'open'|'won'|'lost'|'abandoned'; estimatedValueCents: number; openedAt: Date; closedAt: Date|null; externalRefs: ExternalRef[] }
const schema = new Schema<IOpportunity>({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true }, patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true }, title: { type: String, required: true, trim: true }, pipelineId: { type: Schema.Types.ObjectId, ref: 'Pipeline', default: null }, stageId: { type: Schema.Types.ObjectId, default: null }, status: { type: String, enum: ['open','won','lost','abandoned'], default: 'open' }, estimatedValueCents: money, openedAt: { type: Date, required: true }, closedAt: { type: Date, default: null }, externalRefs: { type: [externalRefSchema], default: [] } }, tenantOptions);
schema.index({ clinicId: 1, status: 1, openedAt: -1 }); schema.index({ clinicId: 1, pipelineId: 1, stageId: 1 }); schema.index({ clinicId: 1, patientId: 1 });
schema.plugin(tenantPlugin);
export const Opportunity = mongoose.model<IOpportunity>('Opportunity', schema);
