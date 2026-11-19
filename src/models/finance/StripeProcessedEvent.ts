import mongoose, { Document, Schema } from 'mongoose';

export interface IStripeProcessedEvent extends Document {
  eventId: string;
  type: string;
  createdAt: Date;
  status: 'processing' | 'processed';
}

const schema = new Schema<IStripeProcessedEvent>({
  eventId:   { type: String, required: true, unique: true },
  type:      { type: String, required: true },
  createdAt: { type: Date, default: Date.now, expires: '90d' }, // Automatically TTL after 90 days
  status:    { type: String, enum: ['processing', 'processed'], default: 'processing', required: true },
});

export const StripeProcessedEvent = mongoose.model<IStripeProcessedEvent>('StripeProcessedEvent', schema);
