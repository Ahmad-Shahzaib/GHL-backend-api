import mongoose, { Schema, Document, Types } from 'mongoose';
import { tenantPlugin } from '../tenancy';

const DEFAULT_SITE_NAME = 'Genix Intelligent Dashboard';

export interface IUser extends Document {
  clinicId?: Types.ObjectId | null;
  agencyId?: Types.ObjectId | null;
  email: string;
  fullName: string;
  companyName: string;
  phone: string;
  desiredLocationName: string;
  address?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  locationId: string | null;
  companyId: string;
  plan: 'basic' | 'pro' | 'agency' | 'full-intelligence' | 'testing' | 'superadmin';
  status: 'pending' | 'active';
  isActive: boolean;
  role: 'owner' | 'agency_admin' | 'manager' | 'front_desk' | 'provider' | 'viewer' | 'staff' | 'superadmin';
  notificationPrefs?: { emailAlerts: boolean; digest: 'off' | 'weekly' | 'monthly'; lastDigestAt: Date | null };
  permissions?: string[];
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  passwordHash: string | null;
  passwordSetToken: string | null;
  passwordSetTokenExpiry: Date | null;
  passwordResetToken: string | null;
  passwordResetTokenExpiry: Date | null;
  magicLinkToken?: string | null;
  magicLinkExpiry?: Date | null;
  totpEnabled?: boolean;
  totpSecretEnc?: string | null;
  totpLastStep?: number | null;
  recoveryCodes?: string[];
  lastLogin?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const UserSchema = new Schema<IUser>(
  {
    clinicId:             { type: Schema.Types.ObjectId, ref: 'Clinic', required: false, default: null, index: true },
    agencyId:             { type: Schema.Types.ObjectId, ref: 'Agency', default: null, index: true },
    email:               { type: String, required: true, lowercase: true, trim: true },
    fullName:            { type: String, required: false, default: '', trim: true },
    companyName:         { type: String, required: false, default: '', trim: true },
    phone:               { type: String, required: false, default: '', trim: true },
    desiredLocationName: { type: String, required: false, default: DEFAULT_SITE_NAME, trim: true },
    address:             { type: String, default: null },
    city:                { type: String, default: null },
    state:               { type: String, default: null },
    postalCode:          { type: String, default: null },
    country:             { type: String, default: null },
    locationId:          { type: String, default: null },
    companyId:           { type: String, default: 'K9bORvG0pKtvt7QO4R9B' },
    plan:                { type: String, enum: ['basic', 'pro', 'agency', 'full-intelligence', 'testing', 'superadmin'], required: false, default: 'basic' },
    status:              { type: String, enum: ['pending', 'active'], default: 'pending' },
    isActive:            { type: Boolean, default: false },
    stripeCustomerId:    { type: String, default: undefined },
    stripeSubscriptionId:{ type: String, default: undefined },
    passwordHash:        { type: String, default: null },
    passwordSetToken:    { type: String, default: null },
    passwordSetTokenExpiry:  { type: Date, default: null },
    passwordResetToken:      { type: String, default: null },
    passwordResetTokenExpiry:{ type: Date, default: null },
    magicLinkToken:          { type: String, default: null, select: false },
    magicLinkExpiry:         { type: Date, default: null },
    totpEnabled:             { type: Boolean, default: false },
    totpSecretEnc:           { type: String, default: null, select: false },
    totpLastStep:            { type: Number, default: null },
    recoveryCodes:           { type: [String], default: [], select: false },
    lastLogin:               { type: Date, default: null },
    role:                   { type: String, enum: ['owner', 'agency_admin', 'manager', 'front_desk', 'provider', 'viewer', 'staff', 'superadmin'], default: 'staff' },
    permissions:            { type: [String], default: undefined },
    notificationPrefs:      {
      emailAlerts: { type: Boolean, default: true },
      digest:      { type: String, enum: ['off', 'weekly', 'monthly'], default: 'weekly' },
      lastDigestAt:{ type: Date, default: null },
    },
  },
  { timestamps: true }
);

UserSchema.index({ clinicId: 1, email: 1 }, { unique: true, sparse: true });
UserSchema.index({ email: 1 });

UserSchema.plugin(tenantPlugin);
export const User = mongoose.model<IUser>('User', UserSchema);
