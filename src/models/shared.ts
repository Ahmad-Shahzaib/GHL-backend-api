import { Schema } from 'mongoose';

export interface ExternalRef { source: string; externalId: string }
export const externalRefSchema = new Schema<ExternalRef>({
  source: { type: String, required: true, trim: true },
  externalId: { type: String, required: true, trim: true },
}, { _id: false });
export const tenantOptions = { timestamps: true } as const;
export const money = { type: Number, required: true, min: 0, validate: Number.isInteger } as const;
