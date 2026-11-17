import mongoose, { Document, Schema, Types } from 'mongoose';

type ExternalRef = { source: string; externalId: string };

const externalRefSchema = new Schema<ExternalRef>({
  source: { type: String, required: true, trim: true },
  externalId: { type: String, required: true, trim: true },
}, { _id: false });

const workflowActionSchema = new Schema<Record<string, unknown>>({}, { _id: false, strict: false });

const tenantOptions = { timestamps: true } as const;
const money = { type: Number, required: true, min: 0, validate: Number.isInteger } as const;
const optionalMoney = { type: Number, default: null, min: 0, validate: (value: number | null) => value === null || Number.isInteger(value) } as const;

export interface IClinic extends Document {
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  plan: 'trial' | 'basic' | 'pro' | 'agency';
  subscriptionStatus: 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid';
  trialEndsAt: Date | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  deletedAt: Date | null;
}

const ClinicSchema = new Schema<IClinic>({
  name: { type: String, required: true, trim: true },
  slug: { type: String, required: true, lowercase: true, trim: true },
  timezone: { type: String, required: true, trim: true },
  currency: { type: String, required: true, uppercase: true, trim: true, minlength: 3, maxlength: 3 },
  plan: { type: String, enum: ['trial', 'basic', 'pro', 'agency'], default: 'trial' },
  subscriptionStatus: { type: String, enum: ['trialing', 'active', 'past_due', 'canceled', 'unpaid'], default: 'trialing' },
  trialEndsAt: { type: Date, default: null },
  stripeCustomerId: { type: String, default: null },
  stripeSubscriptionId: { type: String, default: null },
  deletedAt: { type: Date, default: null },
}, tenantOptions);
ClinicSchema.index({ slug: 1 }, { unique: true });
ClinicSchema.index({ stripeCustomerId: 1 }, { unique: true, sparse: true });
ClinicSchema.index({ stripeSubscriptionId: 1 }, { unique: true, sparse: true });

export interface IProvider extends Document {
  clinicId: Types.ObjectId;
  userId: Types.ObjectId | null;
  displayName: string;
  email: string | null;
  phone: string | null;
  status: 'active' | 'inactive';
  qualifications: string[];
  availability: Record<string, unknown>;
  externalRefs: ExternalRef[];
  deletedAt: Date | null;
}

const ProviderSchema = new Schema<IProvider>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  displayName: { type: String, required: true, trim: true },
  email: { type: String, default: null, lowercase: true, trim: true },
  phone: { type: String, default: null, trim: true },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  qualifications: { type: [String], default: [] },
  availability: { type: Schema.Types.Mixed, default: {} },
  externalRefs: { type: [externalRefSchema], default: [] },
  deletedAt: { type: Date, default: null },
}, tenantOptions);
ProviderSchema.index({ clinicId: 1, status: 1 });
ProviderSchema.index({ clinicId: 1, userId: 1 }, { unique: true, sparse: true });
ProviderSchema.index({ clinicId: 1, 'externalRefs.source': 1, 'externalRefs.externalId': 1 });

export interface IPatient extends Document {
  clinicId: Types.ObjectId;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  status: 'lead' | 'active' | 'inactive';
  source: string | null;
  notes: string | null;
  externalRefs: ExternalRef[];
  deletedAt: Date | null;
}

const PatientSchema = new Schema<IPatient>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  firstName: { type: String, required: true, trim: true },
  lastName: { type: String, required: true, trim: true },
  email: { type: String, default: null, lowercase: true, trim: true },
  phone: { type: String, default: null, trim: true },
  status: { type: String, enum: ['lead', 'active', 'inactive'], default: 'active' },
  source: { type: String, default: null, trim: true },
  notes: { type: String, default: null },
  externalRefs: { type: [externalRefSchema], default: [] },
  deletedAt: { type: Date, default: null },
}, tenantOptions);
PatientSchema.index({ clinicId: 1, lastName: 1, firstName: 1 });
PatientSchema.index({ clinicId: 1, email: 1 });
PatientSchema.index({ clinicId: 1, phone: 1 });
PatientSchema.index({ clinicId: 1, 'externalRefs.source': 1, 'externalRefs.externalId': 1 });

export interface IRoom extends Document {
  clinicId: Types.ObjectId;
  name: string;
  capacity: number;
  equipmentIds: Types.ObjectId[];
  status: 'active' | 'out_of_service' | 'inactive';
  externalRefs: ExternalRef[];
  deletedAt: Date | null;
}

const RoomSchema = new Schema<IRoom>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  name: { type: String, required: true, trim: true },
  capacity: { type: Number, min: 1, validate: Number.isInteger, default: 1 },
  equipmentIds: [{ type: Schema.Types.ObjectId, ref: 'Equipment' }],
  status: { type: String, enum: ['active', 'out_of_service', 'inactive'], default: 'active' },
  externalRefs: { type: [externalRefSchema], default: [] },
  deletedAt: { type: Date, default: null },
}, tenantOptions);
RoomSchema.index({ clinicId: 1, name: 1 }, { unique: true });
RoomSchema.index({ clinicId: 1, status: 1 });

export interface IAppointment extends Document {
  clinicId: Types.ObjectId;
  patientId: Types.ObjectId;
  providerId: Types.ObjectId;
  treatmentId: Types.ObjectId;
  roomId: Types.ObjectId | null;
  startsAt: Date;
  endsAt: Date;
  status: 'booked' | 'confirmed' | 'completed' | 'cancelled' | 'no_show';
  priceCents: number;
  notes: string | null;
  cancellationReason: string | null;
  externalRefs: ExternalRef[];
  deletedAt: Date | null;
}

const AppointmentSchema = new Schema<IAppointment>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true },
  providerId: { type: Schema.Types.ObjectId, ref: 'Provider', required: true },
  treatmentId: { type: Schema.Types.ObjectId, ref: 'Treatment', required: true },
  roomId: { type: Schema.Types.ObjectId, ref: 'Room', default: null },
  startsAt: { type: Date, required: true },
  endsAt: { type: Date, required: true },
  status: { type: String, enum: ['booked', 'confirmed', 'completed', 'cancelled', 'no_show'], default: 'booked' },
  priceCents: money,
  notes: { type: String, default: null },
  cancellationReason: { type: String, default: null },
  externalRefs: { type: [externalRefSchema], default: [] },
  deletedAt: { type: Date, default: null },
}, tenantOptions);
AppointmentSchema.path('endsAt').validate(function (this: IAppointment, value: Date): boolean { return value > this.startsAt; }, 'endsAt must be after startsAt');
AppointmentSchema.index({ clinicId: 1, startsAt: 1 });
AppointmentSchema.index({ clinicId: 1, providerId: 1, startsAt: 1 });
AppointmentSchema.index({ clinicId: 1, roomId: 1, startsAt: 1 });
AppointmentSchema.index({ clinicId: 1, patientId: 1, startsAt: -1 });
AppointmentSchema.index({ clinicId: 1, status: 1, startsAt: 1 });

export interface IPayment extends Document {
  clinicId: Types.ObjectId;
  patientId: Types.ObjectId;
  appointmentId: Types.ObjectId | null;
  treatmentId: Types.ObjectId | null;
  amountCents: number;
  currency: string;
  paidAt: Date;
  method: 'card' | 'cash' | 'bank_transfer' | 'financing' | 'other';
  status: 'pending' | 'succeeded' | 'failed' | 'refunded' | 'partially_refunded';
  processor: 'stripe' | 'manual' | 'ghl' | 'other';
  processorPaymentId: string | null;
}

const PaymentSchema = new Schema<IPayment>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true },
  appointmentId: { type: Schema.Types.ObjectId, ref: 'Appointment', default: null },
  treatmentId: { type: Schema.Types.ObjectId, ref: 'Treatment', default: null },
  amountCents: { type: Number, required: true, validate: Number.isInteger },
  currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
  paidAt: { type: Date, required: true },
  method: { type: String, enum: ['card', 'cash', 'bank_transfer', 'financing', 'other'], required: true },
  status: { type: String, enum: ['pending', 'succeeded', 'failed', 'refunded', 'partially_refunded'], required: true },
  processor: { type: String, enum: ['stripe', 'manual', 'ghl', 'other'], required: true },
  processorPaymentId: { type: String, default: null },
}, tenantOptions);
PaymentSchema.index({ clinicId: 1, paidAt: -1 });
PaymentSchema.index({ clinicId: 1, appointmentId: 1 });
PaymentSchema.index({ clinicId: 1, patientId: 1, paidAt: -1 });
PaymentSchema.index({ clinicId: 1, processor: 1, processorPaymentId: 1 }, { unique: true, sparse: true });

export interface IOpportunity extends Document {
  clinicId: Types.ObjectId;
  patientId: Types.ObjectId;
  title: string;
  pipelineId: Types.ObjectId | null;
  stageId: Types.ObjectId | null;
  status: 'open' | 'won' | 'lost' | 'abandoned';
  estimatedValueCents: number;
  openedAt: Date;
  closedAt: Date | null;
  externalRefs: ExternalRef[];
}

const OpportunitySchema = new Schema<IOpportunity>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  patientId: { type: Schema.Types.ObjectId, ref: 'Patient', required: true },
  title: { type: String, required: true, trim: true },
  pipelineId: { type: Schema.Types.ObjectId, ref: 'Pipeline', default: null },
  stageId: { type: Schema.Types.ObjectId, default: null },
  status: { type: String, enum: ['open', 'won', 'lost', 'abandoned'], default: 'open' },
  estimatedValueCents: money,
  openedAt: { type: Date, required: true },
  closedAt: { type: Date, default: null },
  externalRefs: { type: [externalRefSchema], default: [] },
}, tenantOptions);
OpportunitySchema.index({ clinicId: 1, status: 1, openedAt: -1 });
OpportunitySchema.index({ clinicId: 1, pipelineId: 1, stageId: 1 });
OpportunitySchema.index({ clinicId: 1, patientId: 1 });

export interface IPipeline extends Document {
  clinicId: Types.ObjectId;
  name: string;
  status: 'active' | 'inactive';
  stages: { _id: Types.ObjectId; name: string; order: number; outcome: 'open' | 'won' | 'lost' }[];
}

const PipelineSchema = new Schema<IPipeline>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  name: { type: String, required: true, trim: true },
  status: { type: String, enum: ['active', 'inactive'], default: 'active' },
  stages: [{ name: { type: String, required: true }, order: { type: Number, required: true, min: 0, validate: Number.isInteger }, outcome: { type: String, enum: ['open', 'won', 'lost'], default: 'open' } }],
}, tenantOptions);
PipelineSchema.index({ clinicId: 1, status: 1 });
PipelineSchema.index({ clinicId: 1, name: 1 }, { unique: true });

export interface IWorkflow extends Document {
  clinicId: Types.ObjectId;
  name: string;
  status: 'draft' | 'published' | 'archived';
  trigger: Record<string, unknown>;
  actions: Record<string, unknown>[];
  version: number;
}

const WorkflowSchema = new Schema<IWorkflow>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  name: { type: String, required: true, trim: true },
  status: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
  trigger: { type: Schema.Types.Mixed, required: true },
  actions: { type: [workflowActionSchema], default: [] },
  version: { type: Number, min: 1, validate: Number.isInteger, default: 1 },
}, tenantOptions);
WorkflowSchema.index({ clinicId: 1, status: 1 });

export interface IReport extends Document {
  clinicId: Types.ObjectId;
  type: string;
  periodStart: Date;
  periodEnd: Date;
  timezone: string;
  status: 'generating' | 'ready' | 'failed';
  metrics: Record<string, unknown>;
  schemaVersion: number;
  generatedAt: Date;
}

const ReportSchema = new Schema<IReport>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  type: { type: String, required: true, trim: true },
  periodStart: { type: Date, required: true },
  periodEnd: { type: Date, required: true },
  timezone: { type: String, required: true },
  status: { type: String, enum: ['generating', 'ready', 'failed'], default: 'generating' },
  metrics: { type: Schema.Types.Mixed, default: {} },
  schemaVersion: { type: Number, min: 1, validate: Number.isInteger, default: 1 },
  generatedAt: { type: Date, required: true },
}, tenantOptions);
ReportSchema.index({ clinicId: 1, type: 1, periodStart: -1, periodEnd: -1 });
ReportSchema.index({ clinicId: 1, generatedAt: -1 });

export interface ISubscription extends Document {
  clinicId: Types.ObjectId;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  plan: string;
  status: string;
  trialStartsAt: Date | null;
  trialEndsAt: Date | null;
  currentPeriodStartsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  canceledAt: Date | null;
  latestEventCreatedAt: Date | null;
}

const SubscriptionSchema = new Schema<ISubscription>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  stripeCustomerId: { type: String, required: true },
  stripeSubscriptionId: { type: String, required: true },
  plan: { type: String, required: true },
  status: { type: String, required: true },
  trialStartsAt: { type: Date, default: null },
  trialEndsAt: { type: Date, default: null },
  currentPeriodStartsAt: { type: Date, default: null },
  currentPeriodEndsAt: { type: Date, default: null },
  canceledAt: { type: Date, default: null },
  latestEventCreatedAt: { type: Date, default: null },
}, tenantOptions);
SubscriptionSchema.index({ clinicId: 1 }, { unique: true });
SubscriptionSchema.index({ stripeCustomerId: 1 }, { unique: true });
SubscriptionSchema.index({ stripeSubscriptionId: 1 }, { unique: true });

export interface IIntegration extends Document {
  clinicId: Types.ObjectId;
  provider: string;
  status: 'disconnected' | 'connected' | 'error';
  externalAccountId: string | null;
  externalLocationId: string | null;
  encryptedCredentials: string | null;
  credentialsExpireAt: Date | null;
  scopes: string[];
  cursor: string | null;
  lastSyncedAt: Date | null;
  lastError: string | null;
}

const IntegrationSchema = new Schema<IIntegration>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  provider: { type: String, required: true, lowercase: true, trim: true },
  status: { type: String, enum: ['disconnected', 'connected', 'error'], default: 'disconnected' },
  externalAccountId: { type: String, default: null },
  externalLocationId: { type: String, default: null },
  encryptedCredentials: { type: String, default: null, select: false },
  credentialsExpireAt: { type: Date, default: null },
  scopes: { type: [String], default: [] },
  cursor: { type: String, default: null },
  lastSyncedAt: { type: Date, default: null },
  lastError: { type: String, default: null },
}, tenantOptions);
IntegrationSchema.index({ clinicId: 1, provider: 1 }, { unique: true });
IntegrationSchema.index({ provider: 1, externalLocationId: 1 }, { unique: true, sparse: true });

export interface IIntegrationMapping extends Document {
  clinicId: Types.ObjectId;
  provider: string;
  entityType: string;
  internalId: Types.ObjectId;
  externalId: string;
}

const IntegrationMappingSchema = new Schema<IIntegrationMapping>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  provider: { type: String, required: true },
  entityType: { type: String, required: true },
  internalId: { type: Schema.Types.ObjectId, required: true },
  externalId: { type: String, required: true },
}, tenantOptions);
IntegrationMappingSchema.index({ clinicId: 1, provider: 1, entityType: 1, externalId: 1 }, { unique: true });
IntegrationMappingSchema.index({ clinicId: 1, provider: 1, entityType: 1, internalId: 1 }, { unique: true });

export interface IAuditEvent extends Document {
  clinicId: Types.ObjectId;
  actorUserId: Types.ObjectId | null;
  action: string;
  entityType: string;
  entityId: Types.ObjectId | null;
  metadata: Record<string, unknown>;
}

const AuditEventSchema = new Schema<IAuditEvent>({
  clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true },
  actorUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  action: { type: String, required: true },
  entityType: { type: String, required: true },
  entityId: { type: Schema.Types.ObjectId, default: null },
  metadata: { type: Schema.Types.Mixed, default: {} },
}, tenantOptions);
AuditEventSchema.index({ clinicId: 1, createdAt: -1 });
AuditEventSchema.index({ clinicId: 1, entityType: 1, entityId: 1 });

export const Clinic = mongoose.model<IClinic>('Clinic', ClinicSchema);
export const Provider = mongoose.model<IProvider>('Provider', ProviderSchema);
export const Patient = mongoose.model<IPatient>('Patient', PatientSchema);
export const Room = mongoose.model<IRoom>('Room', RoomSchema);
export const Appointment = mongoose.model<IAppointment>('Appointment', AppointmentSchema);
export const Payment = mongoose.model<IPayment>('Payment', PaymentSchema);
export const Opportunity = mongoose.model<IOpportunity>('Opportunity', OpportunitySchema);
export const Pipeline = mongoose.model<IPipeline>('Pipeline', PipelineSchema);
export const Workflow = mongoose.model<IWorkflow>('Workflow', WorkflowSchema);
export const Report = mongoose.model<IReport>('Report', ReportSchema);
export const Subscription = mongoose.model<ISubscription>('Subscription', SubscriptionSchema);
export const Integration = mongoose.model<IIntegration>('Integration', IntegrationSchema);
export const IntegrationMapping = mongoose.model<IIntegrationMapping>('IntegrationMapping', IntegrationMappingSchema);
export const AuditEvent = mongoose.model<IAuditEvent>('AuditEvent', AuditEventSchema);

export const standaloneMoneyValidators = { money, optionalMoney };
