/**
 * Fill the demo clinic (owner demo@adgenix.com) with realistic test data: providers, rooms, treatments with costs, ~45 patients
 * at every lifecycle stage (with attribution, tags, consent), appointments over the last 10 months and the next 2 weeks,
 * invoices with payments / refunds / balances, packages, memberships, notes, and a second location.
 *
 *   npx ts-node --transpile-only src/scripts/seedDemoData.ts            add demo data (refuses to run twice)
 *   npx ts-node --transpile-only src/scripts/seedDemoData.ts --reset    remove the demo data this script created, then add it again
 *
 * Everything it creates is marked (patient tag "demo-seed", invoice notes "demo-seed") so --reset removes only that,
 * never records you entered yourself. It also adds 60 days of ad spend and pipeline cards for the marketing screens.
 *
 * Target clinic: OWNER_EMAIL (default demo@adgenix.com). Production needs ALLOW_PRODUCTION=yes, because it writes fake patients
 * and payments into that clinic (use --reset to remove them again).
 */
import crypto from 'crypto';
import mongoose, { Types } from 'mongoose';
import { config } from '../config';
import { Appointment, Clinic, Invoice, Membership, MembershipPlan, PackagePlan, Patient, PatientActivity, PatientPackage, Payment, Provider, Room } from '../models';
import { nextInvoiceNumber } from '../models/finance/Invoice';
import { Equipment } from '../models/Equipment';
import { AdSpend } from '../models/marketing';
import { Opportunity } from '../models/crm';
import { ensureDefaultPipeline } from '../services/leads/leadService';
import { Treatment } from '../models/Treatment';
import { Location } from '../models/tenancy';
import { User } from '../models/User';
import { statusFor, computeTotals, priceLine } from '../services/invoiceService';
import { recomputeLifecycle } from '../services/lifecycleService';
import { ensureDefaultLocation } from '../services/locationService';
import { addInterval } from '../services/membershipService';
import { assignRphTier, calcRph } from '../routes/treatments.routes';
import { toCents } from '../utils/money';

const TAG = 'demo-seed';
const DAY = 86_400_000;

// Deterministic random numbers so every run produces the same clinic.
function rng(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = rng(20260101);
const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)];
const chance = (p: number) => rand() < p;
const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

const FIRST = ['Ayesha', 'Sophia', 'Liam', 'Noah', 'Emma', 'Olivia', 'Mason', 'Isabella', 'Ethan', 'Amelia', 'Lucas', 'Mia', 'Zara', 'Omar', 'Hana', 'Priya', 'Carlos', 'Elena', 'Marcus', 'Nadia', 'Tariq', 'Chloe', 'Jasmine', 'Daniel', 'Fatima', 'Grace', 'Henry', 'Ivy', 'Jack', 'Kira', 'Leo', 'Maya', 'Nina', 'Oscar', 'Paula', 'Quinn', 'Rosa', 'Sam', 'Tessa', 'Uma', 'Victor', 'Wendy', 'Yara', 'Zane', 'Alina'];
const LAST = ['Khan', 'Patel', 'Nguyen', 'Garcia', 'Smith', 'Johnson', 'Lee', 'Brown', 'Davis', 'Miller', 'Wilson', 'Moore', 'Taylor', 'Anderson', 'Thomas', 'Jackson', 'White', 'Harris', 'Martin', 'Thompson', 'Ali', 'Hussain', 'Rossi', 'Kim', 'Chen', 'Lopez', 'Hill', 'Scott', 'Green', 'Adams', 'Baker', 'Carter', 'Evans', 'Foster', 'Gray', 'Hayes', 'Ibrahim', 'James', 'Knight', 'Lane', 'Morgan', 'Nelson', 'Owens', 'Price', 'Reed'];
const SOURCES: Array<{ leadSource: string; utm: { source: string; medium: string; campaign: string } | null }> = [
  { leadSource: 'meta_ads', utm: { source: 'facebook', medium: 'cpc', campaign: 'botox-spring' } },
  { leadSource: 'meta_ads', utm: { source: 'instagram', medium: 'cpc', campaign: 'filler-reels' } },
  { leadSource: 'google_ads', utm: { source: 'google', medium: 'cpc', campaign: 'med-spa-near-me' } },
  { leadSource: 'instagram', utm: { source: 'instagram', medium: 'social', campaign: 'organic' } },
  { leadSource: 'referral', utm: null },
  { leadSource: 'walk_in', utm: null },
  { leadSource: 'website', utm: { source: 'google', medium: 'organic', campaign: 'seo' } },
];

type Stage = 'lead' | 'consult' | 'patient' | 'repeat' | 'lapsed';

async function main(): Promise<void> {
  if (config.NODE_ENV === 'production' && process.env.ALLOW_PRODUCTION !== 'yes') throw new Error('Demo data is off in production. Add ALLOW_PRODUCTION=yes to fill a clinic with fake demo records on purpose.');
  const reset = process.argv.includes('--reset');
  await mongoose.connect(config.MONGODB_URI);

  const ownerEmail = (process.env.OWNER_EMAIL || 'demo@adgenix.com').trim().toLowerCase();
  const foundOwner = await User.findOne({ email: ownerEmail, role: 'owner' });
  if (!foundOwner?.clinicId) throw new Error(`Owner ${ownerEmail} not found (it must be a clinic owner). For the default demo owner run: npx ts-node --transpile-only src/scripts/seedDemoOwner.ts`);
  const owner = foundOwner;
  const clinicId = owner.clinicId as Types.ObjectId;
  const cid = String(clinicId);
  const clinic = await Clinic.findById(clinicId).lean();
  if (!clinic) throw new Error('Demo clinic not found');

  const existing = await Patient.find({ clinicId, tags: TAG }).select('_id').lean();
  if (existing.length && !reset) { console.log(`Demo data is already there (${existing.length} patients). Use --reset to rebuild it.`); await mongoose.disconnect(); return; }
  if (existing.length) await removeDemoData(clinicId, existing.map(p => p._id));

  // ── Locations ───────────────────────────────────────────────────────────────
  const mainLocId = new Types.ObjectId(await ensureDefaultLocation(cid));
  let branch = await Location.findOne({ clinicId, name: 'Downtown Branch', deletedAt: null });
  if (!branch) branch = await Location.create({ clinicId, name: 'Downtown Branch', city: 'Chicago', state: 'IL', timezone: clinic.timezone, currency: clinic.currency });
  const branchLocId = branch._id as Types.ObjectId;

  // ── Providers, rooms, equipment, treatments ────────────────────────────────
  const providerSpecs = [
    { displayName: 'Dr. Maya Chen', email: 'maya.chen@demo-clinic.test', commissionPct: 30, hourlyCostCents: 9500 },
    { displayName: 'Dr. Omar Ali', email: 'omar.ali@demo-clinic.test', commissionPct: 28, hourlyCostCents: 9000 },
    { displayName: 'Lina Park, RN', email: 'lina.park@demo-clinic.test', commissionPct: 20, hourlyCostCents: 5500 },
  ];
  const providers: Array<{ _id: Types.ObjectId }> = [];
  for (const p of providerSpecs) {
    const row = await Provider.findOneAndUpdate({ clinicId, displayName: p.displayName }, { $set: { ...p, status: 'active', deletedAt: null }, $setOnInsert: { clinicId } }, { upsert: true, returnDocument: 'after' });
    providers.push(row!);
  }
  const mkRoom = async (name: string, locationId: Types.ObjectId) => (await Room.findOneAndUpdate({ clinicId, name }, { $setOnInsert: { clinicId, name, capacity: 1, status: 'active', locationId } }, { upsert: true, returnDocument: 'after' }))!;
  const mainRooms = [await mkRoom('Injection Room', mainLocId), await mkRoom('Laser Suite', mainLocId), await mkRoom('Facial Room', mainLocId)];
  const branchRooms = [await mkRoom('Downtown Room A', branchLocId), await mkRoom('Downtown Room B', branchLocId)];

  for (const e of [{ name: 'Microneedling Pen', purchase: 4500, monthly: 0 }, { name: 'Laser X', purchase: 30000, monthly: 500 }]) {
    await Equipment.findOneAndUpdate({ clinicId, name: e.name }, { $setOnInsert: { clinicId, name: e.name, is_fully_paid: e.monthly === 0, monthly_cost: e.monthly, monthlyCostCents: toCents(e.monthly), purchaseCostCents: toCents(e.purchase) } }, { upsert: true });
  }

  const treatmentSpecs = [
    { name: 'Consultation', category: 'entry', price: 75, minutes: 30, cogs: 0, equipment: [] as string[] },
    { name: 'Botox', category: 'high_ticket', price: 350, minutes: 30, cogs: 105, equipment: [] },
    { name: 'Dermal Filler', category: 'high_ticket', price: 650, minutes: 45, cogs: 210, equipment: [] },
    { name: 'HydraFacial', category: 'mid_ticket', price: 180, minutes: 60, cogs: 35, equipment: ['Hydra Machine'] },
    { name: 'Laser Hair Removal', category: 'mid_ticket', price: 250, minutes: 45, cogs: 20, equipment: ['Laser X'] },
    { name: 'Chemical Peel', category: 'entry', price: 120, minutes: 40, cogs: 25, equipment: [] },
    { name: 'Microneedling', category: 'mid_ticket', price: 350, minutes: 60, cogs: 45, equipment: ['Microneedling Pen'] },
    { name: 'PRP Facial', category: 'high_ticket', price: 500, minutes: 75, cogs: 120, equipment: [] },
  ];
  const treatments: Array<{ _id: Types.ObjectId; name: string; priceCents: number; minutes: number }> = [];
  for (const t of treatmentSpecs) {
    const rph = calcRph(t.price, t.minutes, 10, 0);
    const row = await Treatment.findOneAndUpdate({ clinicId, name: t.name }, { $setOnInsert: { clinicId, locationId: cid, name: t.name, category: t.category, price: t.price, duration_minutes: t.minutes, buffer_minutes: 10, setup_minutes: 0, costOfGoodsCents: toCents(t.cogs), required_equipment: t.equipment, revenue_per_hour: rph, rph_tier: assignRphTier(rph), isActive: true } }, { upsert: true, returnDocument: 'after' });
    treatments.push({ _id: row!._id, name: t.name, priceCents: toCents(row!.price), minutes: row!.duration_minutes });
  }
  const consult = treatments[0];
  const services = treatments.slice(1);

  // ── Patients ────────────────────────────────────────────────────────────────
  const now = new Date();
  const stagePlan: Stage[] = [...Array(8).fill('lead'), ...Array(6).fill('consult'), ...Array(11).fill('patient'), ...Array(14).fill('repeat'), ...Array(6).fill('lapsed')];
  const patients: Array<{ _id: Types.ObjectId; stage: Stage; name: string }> = [];
  const usedNames = new Set<string>();
  for (let i = 0; i < stagePlan.length; i++) {
    let first: string, last: string;
    do { first = pick(FIRST); last = pick(LAST); } while (usedNames.has(`${first} ${last}`));
    usedNames.add(`${first} ${last}`);
    const src = pick(SOURCES);
    const created = new Date(now.getTime() - between(20, 320) * DAY);
    const row = await Patient.create({
      clinicId, firstName: first, lastName: last, email: `${first}.${last}${i}@example.com`.toLowerCase(), phone: `+1 (312) 555-${String(1000 + i * 7).slice(-4)}`,
      dob: new Date(Date.UTC(between(1962, 2002), between(0, 11), between(1, 28))), status: stagePlan[i] === 'lead' ? 'lead' : 'active', source: 'demo-seed',
      leadSource: src.leadSource, utm: src.utm ? { ...src.utm, content: null, term: null } : undefined,
      tags: [TAG, ...(chance(0.25) ? ['vip'] : []), ...(chance(0.3) ? ['botox-regular'] : []), ...(chance(0.15) ? ['referral-source'] : [])],
      consent: { marketing: chance(0.7), sms: chance(0.5), email: chance(0.8), updatedAt: created },
      notes: chance(0.2) ? pick(['Prefers morning appointments', 'Sensitive skin; patch test first', 'Allergic to latex', 'Interested in anti-aging package']) : null,
    });
    await Patient.collection.updateOne({ _id: row._id }, { $set: { createdAt: created, updatedAt: created } });
    patients.push({ _id: row._id, stage: stagePlan[i], name: `${first} ${last}` });
  }

  // Two obvious duplicate pairs to try the merge screen.
  const dupBase = patients.filter(p => p.stage === 'patient').slice(0, 2);
  for (const [n, base] of dupBase.entries()) {
    const orig = await Patient.findById(base._id).lean();
    const dup = await Patient.create({
      clinicId, firstName: orig!.firstName.slice(0, 3) + '.', lastName: orig!.lastName, email: n === 0 ? orig!.email!.toUpperCase() : null, phone: n === 1 ? orig!.phone!.replace(/[^\d]/g, '') : null,
      dob: n === 0 ? orig!.dob : null, status: 'active', source: 'demo-seed', leadSource: 'website', tags: [TAG, 'possible-duplicate'], notes: 'Created at the front desk without checking for an existing record',
    });
    patients.push({ _id: dup._id, stage: 'lead', name: `${dup.firstName} ${dup.lastName}` });
  }

  // ── Appointments ────────────────────────────────────────────────────────────
  type Appt = Record<string, unknown>;
  const appts: Appt[] = [];
  const apptByPatient = new Map<string, Array<{ id: Types.ObjectId; at: Date; treatment: (typeof treatments)[number]; status: string; locationId: Types.ObjectId }>>();
  const businessTime = (daysFromNow: number): Date => {
    // Business hours in the LOCAL time of the machine running the seed (the browser shows local time, so 9am–5pm looks right).
    const d = new Date(now.getTime() + daysFromNow * DAY);
    if (d.getDay() === 0) d.setDate(d.getDate() + 1);
    if (d.getDay() === 6) d.setDate(d.getDate() + 2);
    d.setHours(between(9, 16), pick([0, 15, 30, 45]), 0, 0);
    return d;
  };
  const addAppt = (patientId: Types.ObjectId, treatment: (typeof treatments)[number], at: Date, status: string, type: 'consult' | 'treatment', rescheduledFrom?: Types.ObjectId) => {
    const atBranch = chance(0.25);
    const room = atBranch ? pick(branchRooms) : pick(mainRooms);
    const _id = new Types.ObjectId();
    appts.push({
      _id, clinicId, locationId: atBranch ? branchLocId : mainLocId, patientId, providerId: pick(providers)._id, treatmentId: treatment._id, roomId: room._id,
      startsAt: at, endsAt: new Date(at.getTime() + treatment.minutes * 60_000), status, type, priceCents: treatment.priceCents, notes: null, cancellationReason: status === 'cancelled' ? pick(['Patient is unwell', 'Schedule conflict', 'Rebooking later']) : null,
      externalRefs: [], deletedAt: null, rescheduledFromId: rescheduledFrom ?? null, createdAt: new Date(+at - 7 * DAY), updatedAt: at,
    });
    const list = apptByPatient.get(String(patientId)) || [];
    list.push({ id: _id, at, treatment, status, locationId: atBranch ? branchLocId : mainLocId });
    apptByPatient.set(String(patientId), list);
    return _id;
  };

  for (const p of patients) {
    if (p.name.includes('.')) continue; // duplicates get no appointments of their own (merge demo is about the pair)
    const svc = () => pick(services);
    switch (p.stage) {
      case 'lead':
        if (chance(0.35)) addAppt(p._id, consult, businessTime(-between(8, 40)), 'no_show', 'consult'); // booked a consult and never came
        else if (chance(0.5)) addAppt(p._id, consult, businessTime(between(1, 12)), pick(['booked', 'confirmed']), 'consult');
        break;
      case 'consult': {
        // Came to the consult; only some went on to book a treatment (the rest are still "consult" stage).
        const done = chance(0.75);
        addAppt(p._id, consult, businessTime(done ? -between(8, 45) : between(1, 10)), done ? pick(['completed', 'showed']) : 'booked', 'consult');
        if (done && chance(0.3)) addAppt(p._id, svc(), businessTime(between(2, 14)), 'booked', 'treatment');
        break;
      }
      case 'patient': {
        addAppt(p._id, consult, businessTime(-between(35, 90)), 'completed', 'consult');
        addAppt(p._id, svc(), businessTime(-between(10, 30)), 'completed', 'treatment');
        if (chance(0.4)) addAppt(p._id, svc(), businessTime(between(3, 14)), 'booked', 'treatment');
        break;
      }
      case 'repeat': {
        addAppt(p._id, consult, businessTime(-between(150, 260)), 'completed', 'consult');
        const visits = between(3, 6);
        for (let v = 0; v < visits; v++) addAppt(p._id, svc(), businessTime(-Math.round(((visits - v) / visits) * between(120, 230)) - between(2, 9)), 'completed', 'treatment');
        if (chance(0.6)) addAppt(p._id, svc(), businessTime(between(1, 13)), pick(['booked', 'confirmed']), 'treatment');
        break;
      }
      case 'lapsed':
        addAppt(p._id, consult, businessTime(-between(280, 320)), 'completed', 'consult');
        addAppt(p._id, svc(), businessTime(-between(215, 260)), 'completed', 'treatment');
        break;
    }
    // Realistic noise: no-shows, cancellations, a rescheduled pair, patients who arrived but are still being treated.
    if (p.stage !== 'lead' && chance(0.22)) addAppt(p._id, svc(), businessTime(-between(5, 60)), pick(['no_show', 'cancelled']), 'treatment');
    if (p.stage === 'repeat' && chance(0.2)) {
      const first = addAppt(p._id, svc(), businessTime(-between(20, 90)), 'rescheduled', 'treatment');
      addAppt(p._id, svc(), businessTime(-between(10, 19)), 'completed', 'treatment', first);
    }
  }
  // Today: a few visits so the calendar has something to show right away.
  for (const p of patients.filter(x => x.stage === 'repeat' || x.stage === 'patient').slice(0, 5)) {
    const at = new Date(now); at.setHours(between(9, 16), pick([0, 30]), 0, 0);
    addAppt(p._id, pick(services), at, at < now ? 'showed' : pick(['booked', 'confirmed']), 'treatment');
  }
  await Appointment.insertMany(appts, { ordered: false }); // insertMany skips the per-save lifecycle hook; recomputed in one pass below

  // ── Invoices, payments, refunds ────────────────────────────────────────────
  const invoiceDocs: Record<string, unknown>[] = [];
  const paymentDocs: Record<string, unknown>[] = [];
  const completed = appts.filter(a => a.status === 'completed' && a.type === 'treatment');
  let invoiceCount = 0, refundCount = 0;
  for (const a of completed) {
    const t = treatments.find(x => String(x._id) === String(a.treatmentId))!;
    const tipPct = chance(0.4) ? pick([10, 15, 20]) : 0;
    const line = priceLine({ description: t.name, quantity: 1, unitPriceCents: t.priceCents, discountCents: chance(0.15) ? Math.round(t.priceCents * 0.1) : 0, taxRatePct: 0, tipCents: Math.round(t.priceCents * tipPct / 100) });
    const totals = computeTotals([line]);
    const issued = a.startsAt as Date;
    const recent = +now - +issued < 45 * DAY;
    const outcome = chance(recent ? 0.72 : 0.96) ? 'paid' : chance(0.5) ? 'partial' : 'open'; // recent visits are more likely still unpaid
    const paid = outcome === 'paid' ? totals.totalCents : outcome === 'partial' ? Math.round(totals.totalCents * 0.5) : 0;
    const _id = new Types.ObjectId();
    const method = pick(['card', 'card', 'card', 'cash', 'financing']);
    let refunded = 0;
    if (paid > 0) paymentDocs.push(pay(_id, a, paid, method, issued));
    if (outcome === 'paid' && chance(0.07)) { // a small number of refunds
      refunded = Math.round(totals.totalCents * pick([0.25, 0.5, 1]));
      const original = paymentDocs[paymentDocs.length - 1];
      paymentDocs.push({ ...pay(_id, a, -refunded, method, new Date(+issued + 2 * DAY)), kind: 'refund', refundOfPaymentId: original._id, reason: pick(['Patient unhappy with result', 'Treatment not completed', 'Billing error']) });
      refundCount++;
    }
    const inv = { _id, clinicId, locationId: a.locationId, number: await nextInvoiceNumber(cid), patientId: a.patientId, appointmentId: a._id, membershipId: null, currency: 'USD', lineItems: [{ _id: new Types.ObjectId(), treatmentId: t._id, providerId: a.providerId, description: t.name, ...line }], ...totals, paidCents: paid, refundedCents: refunded, balanceCents: Math.max(0, totals.totalCents - paid), issuedAt: issued, dueAt: new Date(+issued + 7 * DAY), notes: TAG, financing: { provider: method === 'financing' ? pick(['cherry', 'carecredit']) : null, status: method === 'financing' ? 'funded' : null, referenceId: null, amountCents: method === 'financing' ? paid : 0, fundedAt: method === 'financing' ? issued : null }, createdByUserId: owner._id, voidedAt: null, createdAt: issued, updatedAt: issued };
    (inv as any).status = statusFor({ status: 'open', totalCents: totals.totalCents, paidCents: paid, refundedCents: refunded });
    invoiceDocs.push(inv); invoiceCount++;
  }
  function pay(invoiceId: Types.ObjectId, a: Record<string, unknown>, amountCents: number, method: string, at: Date): Record<string, unknown> {
    return { _id: new Types.ObjectId(), clinicId, locationId: a.locationId, patientId: a.patientId, appointmentId: a.appointmentId ?? a._id, invoiceId, treatmentId: a.treatmentId, kind: 'payment', amountCents, currency: 'USD', paidAt: at, method, status: 'succeeded', processor: 'manual', processorPaymentId: `demo:${crypto.randomUUID()}`, refundOfPaymentId: null, reason: null, unmatched: false, createdByUserId: owner._id, createdAt: at, updatedAt: at };
  }

  // ── Packages and memberships ───────────────────────────────────────────────
  const laser = await PackagePlan.findOneAndUpdate({ clinicId, name: 'Laser Hair Removal × 6' }, { $setOnInsert: { clinicId, name: 'Laser Hair Removal × 6', sessions: 6, priceCents: toCents(1200), validDays: 365, active: true, treatmentId: treatments.find(t => t.name === 'Laser Hair Removal')!._id } }, { upsert: true, returnDocument: 'after' });
  const facial = await PackagePlan.findOneAndUpdate({ clinicId, name: 'HydraFacial × 4' }, { $setOnInsert: { clinicId, name: 'HydraFacial × 4', sessions: 4, priceCents: toCents(600), validDays: 180, active: true, treatmentId: treatments.find(t => t.name === 'HydraFacial')!._id } }, { upsert: true, returnDocument: 'after' });
  const repeaters = patients.filter(p => p.stage === 'repeat');
  const packageDocs = [[laser!, 4, 90], [laser!, 2, 40], [facial!, 3, 60], [facial!, 1, 20], [laser!, 6, 150]].map(([plan, used, ago], i) => {
    const pl = plan as typeof laser; const usedN = used as number; const at = new Date(+now - (ago as number) * DAY);
    return { clinicId, patientId: repeaters[i % repeaters.length]._id, planId: pl!._id, name: pl!.name, treatmentId: pl!.treatmentId, sessionsTotal: pl!.sessions, sessionsUsed: usedN, priceCents: pl!.priceCents, invoiceId: null, purchasedAt: at, expiresAt: new Date(+at + (pl!.validDays || 365) * DAY), status: usedN >= pl!.sessions ? 'exhausted' : 'active', redemptions: Array.from({ length: usedN }, (_, k) => ({ at: new Date(+at + (k + 1) * 14 * DAY), appointmentId: null, byUserId: owner._id, note: null })), createdAt: at, updatedAt: at };
  });
  const glow = await MembershipPlan.findOneAndUpdate({ clinicId, name: 'Glow Club' }, { $setOnInsert: { clinicId, name: 'Glow Club', priceCents: toCents(149), interval: 'month', description: 'One HydraFacial per month + 10% off injectables', active: true } }, { upsert: true, returnDocument: 'after' });
  const members = patients.filter(p => p.stage === 'repeat' || p.stage === 'patient').slice(2, 8);
  let memberInvoices = 0;
  for (const [i, m] of members.entries()) {
    const startedAt = new Date(+now - (60 + i * 12) * DAY);
    const status = i === 5 ? 'paused' : 'active';
    let next = startedAt;
    const mid = new Types.ObjectId();
    while (next <= now) {
      const total = glow!.priceCents;
      const paid = chance(i === 4 ? 0 : 0.9) || next > new Date(+now - 20 * DAY) ? total : 0; // member #4 is behind on payments
      const iid = new Types.ObjectId();
      invoiceDocs.push({ _id: iid, clinicId, locationId: mainLocId, number: await nextInvoiceNumber(cid), patientId: m._id, appointmentId: null, membershipId: mid, currency: 'USD', lineItems: [{ _id: new Types.ObjectId(), treatmentId: null, providerId: null, description: 'Glow Club membership (monthly)', quantity: 1, unitPriceCents: total, discountCents: 0, taxCents: 0, tipCents: 0, totalCents: total }], subtotalCents: total, discountCents: 0, taxCents: 0, tipCents: 0, totalCents: total, paidCents: paid, refundedCents: 0, balanceCents: total - paid, status: paid >= total ? 'paid' : 'open', issuedAt: next, dueAt: new Date(+next + 7 * DAY), notes: TAG, financing: { provider: null, status: null, referenceId: null, amountCents: 0, fundedAt: null }, createdByUserId: null, voidedAt: null, createdAt: next, updatedAt: next });
      if (paid) paymentDocs.push({ ...pay(iid, { patientId: m._id, locationId: mainLocId, appointmentId: null, treatmentId: null, _id: null } as any, total, 'card', next), appointmentId: null });
      memberInvoices++; next = addInterval(next, 'month');
    }
    await Membership.create({ _id: mid, clinicId, patientId: m._id, planId: glow!._id, name: glow!.name, priceCents: glow!.priceCents, interval: 'month', status: i === 4 ? 'past_due' : status, startedAt, nextBillingAt: next, lastBilledAt: new Date(+next - 30 * DAY) });
  }

  await Invoice.insertMany(invoiceDocs, { ordered: false });
  await Payment.insertMany(paymentDocs, { ordered: false });
  await PatientPackage.insertMany(packageDocs, { ordered: false });

  // ── Notes and conversations ────────────────────────────────────────────────
  const notes = ['Asked about filler pricing for lips', 'Wants to bring a friend for a double booking', 'Followed up after treatment: no concerns', 'Rescheduled by phone', 'Interested in the Glow Club membership', 'Sent aftercare instructions', 'Requested a consultation for laser'];
  const activities = patients.filter(p => !p.name.includes('.')).flatMap(p => (chance(0.55) ? [{ clinicId, patientId: p._id, kind: pick(['note', 'call', 'email', 'sms']), direction: pick(['inbound', 'outbound']), subject: null, body: pick(notes), authorUserId: owner._id, occurredAt: new Date(+now - between(1, 60) * DAY) }] : []));
  await PatientActivity.insertMany(activities.map(a => ({ ...a, direction: a.kind === 'note' ? null : a.direction })), { ordered: false });

  // ── Marketing: 60 days of ad spend and pipeline cards ──────────────────────
  const campaigns = [
    { platform: 'meta' as const, id: 'demo-c1', name: 'botox-spring', daily: 6500, ctr: 0.021, cpm: 1400 },
    { platform: 'meta' as const, id: 'demo-c2', name: 'filler-reels', daily: 4200, ctr: 0.017, cpm: 1100 },
    { platform: 'google' as const, id: 'demo-c3', name: 'med-spa-near-me', daily: 5000, ctr: 0.048, cpm: 3200 },
  ];
  const adRows = [];
  for (let d = 59; d >= 0; d--) {
    const day = new Date(+now - d * DAY).toISOString().slice(0, 10);
    for (const c of campaigns) {
      const spendCents = Math.round(c.daily * (0.7 + rand() * 0.6));
      const impressions = Math.round((spendCents / 100 / c.cpm) * 1000 * 100);
      const clicks = Math.round(impressions * c.ctr * (0.8 + rand() * 0.4));
      adRows.push({ clinicId, platform: c.platform, date: day, campaignId: c.id, campaignName: c.name, adSetId: null, adSetName: null, adId: null, adName: TAG, spendCents, impressions, clicks, platformLeads: Math.round(clicks * 0.06), currency: 'USD', source: 'manual' });
    }
  }
  await AdSpend.insertMany(adRows, { ordered: false });

  // Recent ad-sourced leads (last 28 days) so the campaign report has attributed leads and bookings.
  const adSources = [{ source: 'facebook', medium: 'cpc', campaign: 'botox-spring', ls: 'meta_ads' }, { source: 'instagram', medium: 'cpc', campaign: 'filler-reels', ls: 'meta_ads' }, { source: 'google', medium: 'cpc', campaign: 'med-spa-near-me', ls: 'google_ads' }];
  const recentAppts: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 18; i++) {
    const a = adSources[i % 3];
    const first = FIRST[(i * 5 + 3) % FIRST.length], last = LAST[(i * 7 + 11) % LAST.length];
    const created = new Date(+now - between(1, 27) * DAY);
    const row = await Patient.create({ clinicId, firstName: first, lastName: last, email: `${first}.${last}.ad${i}@example.com`.toLowerCase(), phone: `+1 (312) 555-${String(2000 + i * 11).slice(-4)}`, status: 'lead', source: 'demo-seed', leadSource: a.ls, utm: { source: a.source, medium: a.medium, campaign: a.campaign, content: null, term: null }, tags: [TAG], consent: { marketing: true, sms: true, email: true, updatedAt: created } });
    await Patient.collection.updateOne({ _id: row._id }, { $set: { createdAt: created, updatedAt: created } });
    patients.push({ _id: row._id, stage: i % 3 === 0 ? 'consult' : 'lead', name: `${first} ${last}` });
    if (i % 3 === 0) {
      const at = new Date(+created + between(1, 4) * DAY);
      recentAppts.push({ _id: new Types.ObjectId(), clinicId, locationId: mainLocId, patientId: row._id, providerId: pick(providers)._id, treatmentId: consult._id, roomId: pick(mainRooms)._id, startsAt: at, endsAt: new Date(+at + consult.minutes * 60_000), status: at < now ? 'completed' : 'scheduled', type: 'consult', priceCents: consult.priceCents, notes: null, cancellationReason: null, externalRefs: [], deletedAt: null, rescheduledFromId: null, createdAt: created, updatedAt: at });
    }
  }
  if (recentAppts.length) await Appointment.collection.insertMany(recentAppts as never[]);

  const pipeline = await ensureDefaultPipeline(cid);
  const stageOf = (name: string) => pipeline.stages.find(st => st.name === name)!;
  const owners = [owner._id];
  const oppDocs = patients.filter(p => !p.name.includes('.')).map((p, i) => {
    const openedAt = new Date(+now - between(1, 55) * DAY);
    const won = p.stage === 'patient' || p.stage === 'repeat' || p.stage === 'lapsed';
    const stage = won ? stageOf('Won') : p.stage === 'consult' ? stageOf('Consult booked') : i % 3 === 0 ? stageOf('Contacted') : stageOf('New lead');
    const lost = !won && p.stage === 'lead' && i % 4 === 0;
    const st = lost ? stageOf('Lost') : stage;
    return { clinicId, patientId: p._id, title: p.name, pipelineId: pipeline._id, stageId: st._id, status: won ? 'won' : lost ? 'lost' : 'open', estimatedValueCents: pick([35000, 65000, 18000, 50000, 25000]), openedAt, closedAt: won || lost ? new Date(+openedAt + between(1, 12) * DAY) : null, source: TAG, assignedUserId: owners[0], assignedAt: openedAt, firstContactAt: new Date(+openedAt + between(5, 600) * 60_000), lostReason: lost ? pick(['Price', 'Not ready yet', 'No response']) : null };
  });
  await Opportunity.insertMany(oppDocs, { ordered: false });

  const life = await recomputeLifecycle(cid);
  await mongoose.disconnect();
  console.log(`Demo data added to ${clinic.name}:`);
  console.log(`  patients ${patients.length} (incl. 2 duplicate pairs), providers ${providers.length}, rooms ${mainRooms.length + branchRooms.length} (2 at Downtown Branch), treatments ${treatments.length}`);
  console.log(`  appointments ${appts.length}, invoices ${invoiceCount + memberInvoices} (${refundCount} with refunds), payments ${paymentDocs.length}, packages ${packageDocs.length}, memberships ${members.length}, notes ${activities.length}`);
  console.log(`  lifecycle recalculated for ${life.checked} patients (${life.updated} updated)`);
  console.log(`  ad spend rows ${adRows.length}, pipeline cards ${oppDocs.length}`);
  console.log(`Sign in as the clinic owner (${ownerEmail}). Remove it again with: --reset (then it re-adds) or see removeDemoData.`);
}

/** Remove only what this script created. */
async function removeDemoData(clinicId: Types.ObjectId, patientIds: Types.ObjectId[]): Promise<void> {
  const byPatient = { clinicId, patientId: { $in: patientIds } };
  const memberships = await Membership.find(byPatient).select('_id').lean();
  await Promise.all([
    Appointment.collection.deleteMany(byPatient), Payment.collection.deleteMany(byPatient), Invoice.collection.deleteMany({ clinicId, $or: [{ patientId: { $in: patientIds } }, { notes: TAG }] }),
    PatientPackage.collection.deleteMany(byPatient), AdSpend.collection.deleteMany({ clinicId, adName: TAG }), Opportunity.collection.deleteMany({ clinicId, source: TAG }), PatientActivity.collection.deleteMany(byPatient), Membership.collection.deleteMany({ clinicId, _id: { $in: memberships.map(m => m._id) } }),
  ]);
  // The invoice counter is left alone so numbers are never reused.
  await Patient.collection.deleteMany({ clinicId, _id: { $in: patientIds } });
}

main().catch(async error => { console.error(error); await mongoose.disconnect(); process.exitCode = 1; });
