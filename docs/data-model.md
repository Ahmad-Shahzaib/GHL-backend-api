# Standalone SaaS data model

Status: **proposed for review**

Scope: Step 1 — architecture and data model

Last updated: 2026-11-17

## Purpose

Adgenix is moving from a dashboard whose operational data is read from GoHighLevel (GHL) to a multi-tenant SaaS application whose system of record is MongoDB. GHL remains an optional integration and import source.

This document records the current GHL dependency surface and proposes the MongoDB collections that replace it. It is a design document only; schema implementation and data migration belong in later steps.

## Non-negotiable storage rules

- `clinics` is the tenant root. Every other tenant-owned document has a required `clinicId: ObjectId` referencing `clinics._id`.
- Every collection except `clinics` has an index beginning with `clinicId`. Queries and unique constraints must always be tenant-scoped.
- Authorization derives `clinicId` from the authenticated user/session. An API must not trust a client-supplied `clinicId` for access control.
- Store money as integer cents in fields ending in `Cents`; never store currency amounts as floating-point numbers.
- Store instants as BSON `Date` values in UTC. Convert to the clinic's IANA timezone only at API presentation/UI boundaries.
- Use MongoDB `_id` values for internal relations. Preserve external IDs in integration mapping fields, not as primary keys.
- Use soft deletion (`deletedAt`) for business records that may be referenced by historical appointments, payments, reports, or audits.
- All mutable documents have `createdAt` and `updatedAt` UTC timestamps.

## Current GHL API inventory

The backend entry point is `src/services/ghlClient.ts`; route handlers expose the data under `/api`. Composite methods are listed separately because a single dashboard request may perform several GHL calls.

| GHL API or capability | Backend caller / local endpoint | Screen or KPI fed today | Standalone replacement |
|---|---|---|---|
| `GET /contacts/`, `GET /contacts/:id` | `getContacts`, `getContact`; `/api/contacts/*`; dashboard recent contacts | Dashboard recent contacts, Total Contacts, Recent Contacts Detail, Data Audit patient/contact picker; contact count and contact trend | `patients` queries and patient CRUD |
| `GET /opportunities/search`, `GET /opportunities/:id` | `getOpportunities`, `getOpportunity`; `/api/opportunities/*` | Dashboard recent opportunities and pipeline value, Total Opportunities, Total Pipeline Value, Avg Opportunity Value, Pipeline Stages; conversion rate, pipeline gap, opportunity value and revenue fallbacks | `opportunities` plus `payments`; eventually replace pipeline-only revenue with actual payments |
| `GET /opportunities/pipelines` | `getPipelines`; used by dashboard/KPI aggregation | Pipeline summary, stage distribution, win rate, pipeline conversion and revenue projections | `pipelines` and `pipelineStages`, or a simplified status model on `opportunities` |
| `GET /users/`, `GET /users/search`, `GET /users/:id` | `getUsers`, `getUser`; `/api/users/*` and `/api/calendar/providers` | Data Audit providers, Provider Overrides, Reports provider ranking, appointment provider labels, User Management fallback | SaaS `users` for login/roles and `providers` for practitioners |
| GHL staff/team settings endpoint | `getLocationStaffTeam`; `/api/calendar/providers` first strategy | Provider lists on Data Audit, Provider Overrides and Reports | `providers` collection |
| `POST /users/` | `createUser`; `/api/users` | Data Audit/User Management provider or account creation | Create `users` and/or `providers` locally; optional outbound sync adapter |
| `GET /calendars/`, `GET /calendars/:id` | `getCalendars`, `getCalendar`; `/api/calendar/calendars` | Data Audit room list and calendar selector, Treatment Matrix room requirements, Room Heatmap room names | `rooms` and clinic scheduling configuration |
| `GET /calendars/:id/free-slots` | `getFreeSlots`; `/api/calendar/free-slots/:calendarId` | Data Audit appointment form availability | Local availability calculation from provider schedules, rooms and appointments |
| `GET /calendars/events`, appointment detail | `getAppointments`, `getAppointment`; `/api/calendar/appointments/*` | Data Audit appointments; Dashboard/KPI data; Room Heatmap; Workflow Engine; Alerts; Reports | `appointments` queries |
| `POST /calendars/events/appointments`, appointment delete | `createAppointment`, `deleteAppointment`; `/api/calendar/appointments/*` | Data Audit appointment create/delete | Local appointment CRUD; optional integration outbox for GHL sync |
| `GET/POST/DELETE /calendars/resources/rooms` and resource detail | `getResources`, `createResource`, `getResourceDetail`, `deleteResource`; `/api/calendar/resources/*` | Data Audit rooms and Treatment Matrix room selection | `rooms` collection |
| Location lookup and creation | `getLocation`, `createLocation`; auth, webhook and provisioning services | Registration/payment provisioning, GHL auto-login, clinic identity and location mapping | `clinics`; GHL linkage moves to `integrations` |
| OAuth authorize/token/refresh and location-token endpoints | `exchangeCodeForToken`, `refreshAccessToken`, `getLocationToken`; auth/webhook/token refresh services | Optional GHL connection, auto-login and all authenticated GHL reads | `integrations` with encrypted credentials; remove as a requirement for ordinary login |
| Location search and installed-location APIs | `pollingService`, `webhook.routes`, token refresh service | Background discovery/provisioning of GHL subaccounts | SaaS signup and Stripe webhook provisioning; optional GHL import/sync job |
| Workflow APIs used by `getWorkflows/getWorkflow/create/update/delete` | `/api/workflows/*` | Workflow Engine counts/list/status | `workflows` and `workflowRules` collections |
| Location custom field `workflow_optimization_rules` | `workflowRulesService`, `getWorkflowOptimizationRules`, `updateWorkflowOptimizationRules` | Workflow Engine optimization rules and summary | `workflowRules` |
| Location custom field `treatments` | `getTreatments`, `createTreatment`, `updateTreatment`, `deleteTreatment` | Treatment Matrix, Data Audit treatments, Dashboard/Alerts RPH alerts, Provider Overrides, Reports | `treatments` collection |
| Composite dashboard stats | `getDashboardStats` calls contacts, opportunities and pipelines | Dashboard cards: total contacts, total opportunities, total pipeline value, conversion, recent records and pipeline summary | Aggregations over `patients`, `opportunities`, `appointments` and `payments` |
| Composite KPI metrics | `getKpiMetrics` calls contacts, opportunities, pipelines and appointments | KPI Dashboard; Contact Conversion; Avg Opportunity Value; Pipeline Stages; dashboard health metrics | Tenant-scoped aggregation service over local collections; optionally persist snapshots in `reports` |
| Revenue by hour / daily revenue | `getRevenueByHour`, `getDailyRevenue` use appointments and opportunity monetary values | Dashboard charts, Daily Revenue and revenue detail | Aggregate `payments` by UTC instant converted to clinic timezone; join appointment/provider/treatment where needed |
| Room utilization heatmap | `getRoomUtilizationHeatmap` calls appointments, opportunities and calendars | Room Heatmap utilization, booked slots and estimated room revenue | Aggregate `appointments`, `rooms` and `payments` |
| Scheduling violations and schedule blocks | `analyzeSchedulingViolations`, `getScheduleBlocks` call appointments and opportunities | Workflow Engine and generated Dashboard/Alerts warnings | Scheduling analysis over `appointments`, `treatments`, `providers`, `rooms` and `payments` |
| Reports composite | `getReportsData` calls dashboard/KPI/revenue sources | Reports optimization score, projections, treatment/provider/equipment rankings | On-demand local aggregation plus optional immutable `reports` snapshots |
| Automated alert analysis | `triggerAutomatedAlerts` uses GHL-derived KPI/scheduling data | Alerts page and Dashboard alerts feed | `alerts` generated from local appointments/payments/treatments/equipment |

### GHL-independent data that already exists locally

The current backend already stores several dashboard domains in MongoDB: `alerts`, `equipment`, `clinickpigoals`, `providertreatmentoverrides`, `treatments`, `tokens`, and SaaS `users`. These models still require a tenant-isolation review: legacy records and routes use `locationId` inconsistently, and every tenant-owned document must move to required, indexed `clinicId`.

### Important current coupling to remove

- Opportunity monetary value is currently used as a proxy for revenue in multiple KPIs. The standalone system must use `payments.amountCents` as the source of truth.
- GHL calendars currently double as treatment rooms. Standalone `rooms` are first-class records; calendars become a scheduling view, not a room identity.
- GHL account users currently double as providers. Authentication users and practitioners are separate concepts and collections.
- Treatments and workflow rules are serialized into GHL custom fields. They become normal MongoDB documents.
- `locationId` is currently both an integration identifier and a tenant key. `clinicId` becomes the only tenant key; GHL location IDs live under `integrations`/external mappings.

## Proposed collections

Field lists below are intentionally short and describe the stable contract. Implementation schemas may add validation metadata and denormalized display fields where measured performance requires them.

### `clinics`

- `_id: ObjectId`
- `name: string`
- `slug: string` — unique
- `timezone: string` — required IANA name, for example `America/New_York`
- `currency: string` — required ISO 4217 code, for example `USD`
- `plan: 'trial' | 'basic' | 'pro' | 'agency'`
- `subscriptionStatus: 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid'`
- `trialEndsAt: Date | null`
- `stripeCustomerId: string | null`
- `stripeSubscriptionId: string | null`
- `createdAt: Date`, `updatedAt: Date`, `deletedAt: Date | null`

Indexes: unique `{ slug: 1 }`; sparse unique `{ stripeCustomerId: 1 }`; sparse unique `{ stripeSubscriptionId: 1 }`.

### `users`

- `clinicId: ObjectId`
- `email: string` — normalized lowercase
- `passwordHash: string`
- `fullName: string`
- `role: 'owner' | 'staff'`
- `status: 'invited' | 'active' | 'disabled'`
- `lastLoginAt: Date | null`
- password setup/reset token hashes and UTC expiries

Indexes: unique `{ clinicId: 1, email: 1 }`; `{ clinicId: 1, role: 1, status: 1 }`.

Platform administration should be represented by a separate platform role/claim rather than a clinic role, so `owner` and `staff` remain tenant-scoped.

### `providers`

- `clinicId: ObjectId`
- `userId: ObjectId | null` — optional login identity
- `displayName: string`
- `email: string | null`, `phone: string | null`
- `status: 'active' | 'inactive'`
- `qualifications: string[]`
- `availability` — weekly schedule in clinic-local wall time plus exceptions
- `externalRefs: { source: string, externalId: string }[]`

Indexes: `{ clinicId: 1, status: 1 }`; sparse unique `{ clinicId: 1, userId: 1 }`; `{ clinicId: 1, 'externalRefs.source': 1, 'externalRefs.externalId': 1 }`.

### `treatments`

- `clinicId: ObjectId`
- `name: string`, `description: string | null`, `category: string | null`
- `priceCents: number` — integer, minimum 0
- `durationMinutes: number` — positive integer
- `requiredEquipmentIds: ObjectId[]`
- `allowedRoomIds: ObjectId[]`
- `primeHourEligible: boolean`
- `status: 'active' | 'inactive'`
- `externalRefs[]`

Indexes: `{ clinicId: 1, status: 1, name: 1 }` and external-reference index. Revenue per hour is derived from `priceCents` and `durationMinutes`, not stored as a competing source of truth.

### `patients`

- `clinicId: ObjectId`
- `firstName: string`, `lastName: string`
- `email: string | null`, `phone: string | null`
- `status: 'lead' | 'active' | 'inactive'`
- `source: string | null`
- `notes: string | null`
- `externalRefs[]`

Indexes: `{ clinicId: 1, lastName: 1, firstName: 1 }`; `{ clinicId: 1, email: 1 }`; `{ clinicId: 1, phone: 1 }`; text/search strategy to be selected during implementation.

### `rooms`

- `clinicId: ObjectId`
- `name: string`
- `capacity: number`
- `equipmentIds: ObjectId[]`
- `status: 'active' | 'out_of_service' | 'inactive'`
- `externalRefs[]`

Indexes: unique `{ clinicId: 1, name: 1 }`; `{ clinicId: 1, status: 1 }`.

### `appointments`

- `clinicId: ObjectId`
- `patientId: ObjectId`
- `providerId: ObjectId`
- `treatmentId: ObjectId`
- `roomId: ObjectId | null`
- `startsAt: Date`, `endsAt: Date` — UTC
- `status: 'booked' | 'confirmed' | 'completed' | 'cancelled' | 'no_show'`
- `priceCents: number` — immutable booking-time snapshot
- `notes: string | null`
- `cancellationReason: string | null`
- `externalRefs[]`

Indexes: `{ clinicId: 1, startsAt: 1 }`; `{ clinicId: 1, providerId: 1, startsAt: 1 }`; `{ clinicId: 1, roomId: 1, startsAt: 1 }`; `{ clinicId: 1, patientId: 1, startsAt: -1 }`; `{ clinicId: 1, status: 1, startsAt: 1 }`.

Application validation prevents overlapping active appointments for the same provider or room. Use a transaction when booking consumes multiple resources.

### `payments`

- `clinicId: ObjectId`
- `patientId: ObjectId`
- `appointmentId: ObjectId | null`
- `treatmentId: ObjectId | null`
- `amountCents: number` — signed integer; refunds are negative records or separately typed transactions
- `currency: string`
- `paidAt: Date` — UTC
- `method: 'card' | 'cash' | 'bank_transfer' | 'financing' | 'other'`
- `status: 'pending' | 'succeeded' | 'failed' | 'refunded' | 'partially_refunded'`
- `processor: 'stripe' | 'manual' | 'ghl' | 'other'`
- `processorPaymentId: string | null`

Indexes: `{ clinicId: 1, paidAt: -1 }`; `{ clinicId: 1, appointmentId: 1 }`; `{ clinicId: 1, patientId: 1, paidAt: -1 }`; sparse unique `{ clinicId: 1, processor: 1, processorPaymentId: 1 }`.

### `equipment`

- `clinicId: ObjectId`
- `name: string`, `equipmentType: string | null`
- `purchaseCostCents: number | null`
- `monthlyCostCents: number`
- `isFullyPaid: boolean`
- `status: 'active' | 'out_of_service' | 'retired'`
- `roomIds: ObjectId[]`

Indexes: `{ clinicId: 1, status: 1, name: 1 }`.

### `opportunities`

- `clinicId: ObjectId`
- `patientId: ObjectId`
- `title: string`
- `pipelineId: ObjectId | null`, `stageId: ObjectId | null`
- `status: 'open' | 'won' | 'lost' | 'abandoned'`
- `estimatedValueCents: number`
- `openedAt: Date`, `closedAt: Date | null`
- `externalRefs[]`

Indexes: `{ clinicId: 1, status: 1, openedAt: -1 }`; `{ clinicId: 1, pipelineId: 1, stageId: 1 }`; `{ clinicId: 1, patientId: 1 }`.

### `pipelines` and `pipelineStages`

Both have required `clinicId`. A pipeline has a name/status; stages have `pipelineId`, name, order and terminal outcome. Indexes: `{ clinicId: 1, status: 1 }`, unique `{ clinicId: 1, pipelineId: 1, order: 1 }`.

### `workflows` and `workflowRules`

Both have required `clinicId`. `workflows` stores name, status, trigger and versioned action definitions. `workflowRules` stores scheduling/optimization policy such as prime hours, minimum revenue-per-hour cents and room/provider constraints.

Indexes: `{ clinicId: 1, status: 1 }`; unique `{ clinicId: 1, key: 1 }` for rules.

### `alerts`

- `clinicId: ObjectId`
- `type: string`, `severity: 'info' | 'warning' | 'critical'`
- `title: string`, `message: string`
- `sourceType: string | null`, `sourceId: ObjectId | null`
- `revenueImpactCents: number | null`
- `status: 'active' | 'resolved' | 'dismissed'`
- `detectedAt: Date`, `resolvedAt: Date | null`

Indexes: `{ clinicId: 1, status: 1, severity: 1, detectedAt: -1 }`; `{ clinicId: 1, sourceType: 1, sourceId: 1 }`.

### `reports`

- `clinicId: ObjectId`
- `type: string`
- `periodStart: Date`, `periodEnd: Date`
- `timezone: string` — snapshot of the timezone used for period boundaries
- `status: 'generating' | 'ready' | 'failed'`
- `metrics: object` — versioned computed snapshot; all monetary values use `*Cents`
- `schemaVersion: number`
- `generatedAt: Date`

Indexes: `{ clinicId: 1, type: 1, periodStart: -1, periodEnd: -1 }`; `{ clinicId: 1, generatedAt: -1 }`.

### `kpiGoals` and `providerTreatmentOverrides`

Both existing domains become explicitly tenant-owned with required `clinicId`. Goals store metric key, target integer/decimal, unit and active/order state. Overrides join `providerId` and `treatmentId` and store duration/revenue assumptions in integer units/cents.

Indexes: unique `{ clinicId: 1, metricKey: 1 }`; unique `{ clinicId: 1, providerId: 1, treatmentId: 1 }`.

### `subscriptions`

- `clinicId: ObjectId`
- Stripe customer/subscription IDs
- plan, status, trial start/end, current period start/end, cancellation timestamps
- `latestEventCreatedAt: Date` for webhook ordering

Indexes: unique `{ clinicId: 1 }`; unique Stripe ID indexes. Stripe webhook event IDs are recorded in a separate `webhookEvents` collection with required `clinicId` when resolved, for idempotency and audit.

### `integrations`

- `clinicId: ObjectId`
- `provider: 'ghl' | string`
- `status: 'disconnected' | 'connected' | 'error'`
- external account/location identifiers
- encrypted access/refresh credential payload and UTC expiry
- scopes, cursor/checkpoint, last sync timestamps and last error summary

Indexes: unique `{ clinicId: 1, provider: 1 }`; sparse unique `{ provider: 1, externalLocationId: 1 }`.

Secrets must be encrypted at rest using a managed application key and redacted from logs/API responses. The existing `tokens` collection should be migrated into this model and then retired.

### `integrationMappings`, `syncJobs` and `auditEvents`

- `integrationMappings`: `clinicId`, provider, entity type, internal ID and external ID; unique tenant/provider/entity mappings.
- `syncJobs`: `clinicId`, provider, direction, entity type, cursor, status, counters and UTC timestamps; supports optional imports without coupling dashboard reads to GHL.
- `auditEvents`: `clinicId`, actor user, action, entity type/ID, safe change metadata and UTC timestamp; no secrets or raw payment credentials.

Each collection has a leading `clinicId` index appropriate to its primary query.

## Relationship summary

```text
clinic
├── users
├── providers ─┬── appointments ─┬── patient
│              │                 ├── treatment
│              │                 ├── room
│              │                 └── payments
│              └── providerTreatmentOverrides
├── treatments ── equipment
├── opportunities ── pipeline/stage
├── workflows / workflowRules
├── alerts / reports / kpiGoals
├── subscription
└── integrations ── mappings / syncJobs
```

All child relationships are additionally constrained by the same `clinicId`; referenced IDs from another tenant must be rejected even when the object ID exists.

## Time and reporting boundaries

- APIs accept ISO-8601 instants with offsets and normalize them to UTC.
- A clinic-local reporting day is calculated with `clinics.timezone`, then converted to a half-open UTC range `[start, end)` for MongoDB queries.
- Persist the timezone used on generated report snapshots so historical reports do not change when a clinic later changes timezone.
- Recurring provider availability is stored as local wall-clock rules; concrete appointments and exceptions are UTC instants.

## Migration direction

1. Add `clinics` and establish `clinicId` on all local tenant data.
2. Split SaaS login users from providers; map existing GHL user/provider IDs through `integrationMappings`.
3. Import GHL contacts, calendars/rooms, users/providers, treatments, appointments, opportunities and payment-like data into local collections with idempotent mappings.
4. Change dashboard reads to local repository/services one domain at a time. Do not dual-read inside KPI formulas.
5. Make GHL connection optional. New clinics can complete signup, trial activation and onboarding without a GHL account.
6. Keep optional sync behind integration adapters/jobs and expose sync health separately from product health.

## Review decisions required

- Confirm whether opportunities/pipelines remain a first-class CRM feature or are reduced to patient lead status.
- Confirm whether rooms are required for every appointment or optional.
- Define the authoritative source and refund model for payments imported from GHL versus Stripe/manual clinic payments.
- Confirm provider availability requirements (weekly rules, breaks, leave, multi-room and multi-provider appointments).
- Choose retention and deletion rules for patients, appointments, payments, audit events and clinical/photo data.
- Decide whether report snapshots are required for compliance/history or whether most reports remain on-demand aggregations.

## Step 1 acceptance checklist

- [x] Every current GHL API dependency has been inventoried and mapped to the screen/KPI it feeds.
- [x] Replacement MongoDB collections and relationships are proposed.
- [x] Every tenant-owned collection requires an indexed `clinicId`.
- [x] Money is specified as integer cents.
- [x] Dates are specified as UTC with clinic-timezone conversion at boundaries.
- [ ] Architecture/data model approved by Ahmad.
