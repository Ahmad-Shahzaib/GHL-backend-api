import { centsRange, dateRange, listMeta, objectIdParam, oneOf, parseList, searchFilter } from '../utils/listQuery';
import { toCents, readMoneyInput } from '../utils/money';
import { getConsultConversion } from '../services/conversionService';
import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Appointment, Patient, Provider, ProviderAvailability, Room, Treatment } from '../models';
import { getDateRange } from '../utils/dateRange';

const router = Router();
router.use(authenticate);

function getClinicFilter(req: Request) {
  return req.user?.clinicId ? { clinicId: new Types.ObjectId(req.user.clinicId) } : {};
}

function normalizeRoomDoc(room: any) {
  const id = room._id?.toString() || room.id;
  return {
    id,
    _id: id,
    name: room.name || '',
    capacity: room.capacity || 1,
    capacity_type: room.capacity_type || 'standard',
    resourceType: 'rooms',
    equipment: (room.equipmentIds || []).map((e: any) => e.toString()),
    restrictions: room.restrictions || '',
    status: room.status || 'active',
    is_active: room.status === 'active',
    isActive: room.status === 'active',
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

// ── Appointments ─────────────────────────────────────────────────────────────

const APPOINTMENT_STATUSES = ['booked', 'confirmed', 'showed', 'completed', 'cancelled', 'no_show', 'rescheduled'];
const APPOINTMENT_TYPES = ['consult', 'treatment'];

/** Consult → treatment conversion for a date range. */
router.get('/conversion', asyncHandler(async (req: Request, res: Response) => {
  const range = getDateRange(req, 90);
  res.json({ success: true, data: await getConsultConversion(req.user!.clinicId, range), dateRange: { startDate: range.start.toISOString(), endDate: range.end.toISOString() } });
}));

router.get(
  '/appointments',
  asyncHandler(async (req: Request, res: Response) => {
    const filter: any = getClinicFilter(req);

    if (req.query.startTime || req.query.endTime || req.query.startDate || req.query.endDate) {
      const range = getDateRange(req);
      filter.startsAt = {
        $gte: req.query.startTime ? new Date(String(req.query.startTime)) : range.start,
        $lte: req.query.endTime ? new Date(String(req.query.endTime)) : range.end,
      };
    }

    // Table filters (all optional). The calendar keeps calling with a date range only.
    const status = oneOf(req.query.status, ['booked', 'confirmed', 'showed', 'completed', 'cancelled', 'no_show', 'rescheduled'], 'status');
    if (status) filter.status = { $in: status };
    const type = oneOf(req.query.type, ['consult', 'treatment'], 'type'); if (type) filter.type = { $in: type };
    for (const [param, field] of [['providerId', 'providerId'], ['treatmentId', 'treatmentId'], ['roomId', 'roomId'], ['patientId', 'patientId']] as const) {
      const id = objectIdParam(req.query[param], param); if (id) filter[field] = id;
    }
    const price = centsRange(req.query.minPrice, req.query.maxPrice); if (price) filter.priceCents = price;
    if (!filter.startsAt && (req.query.from || req.query.to)) filter.startsAt = dateRange(req.query.from, req.query.to);
    const search = searchFilter(req.query.q, ['firstName', 'lastName', 'email', 'phone']);
    if (search) {
      const ids = (await Patient.find({ deletedAt: null, ...search }).select('_id').limit(500).lean()).map(p => p._id);
      filter.patientId = filter.patientId || { $in: ids };
    }
    const paged = req.query.page !== undefined;
    const list = parseList(req, { sortable: { startsAt: 'startsAt', price: 'priceCents', createdAt: 'createdAt' }, defaultSort: '-startsAt', defaultLimit: paged ? 25 : 200, maxLimit: 500 });
    const [rows, total] = await Promise.all([
      Appointment.find(filter)
        .select('-externalRefs')
        .populate('patientId', 'firstName lastName email phone')
        .populate('providerId', 'displayName email')
        .populate('treatmentId', 'name price durationMinutes category')
        .populate('roomId', 'name')
        .sort(list.sort)
        .skip(paged ? list.skip : 0)
        .limit(list.limit)
        .lean(),
      paged ? Appointment.countDocuments(filter) : Promise.resolve(0),
    ]);

    const mapped = rows.map((r: any) => {
      const patient = typeof r.patientId === 'object' && r.patientId ? r.patientId : null;
      const provider = typeof r.providerId === 'object' && r.providerId ? r.providerId : null;
      const treatment = typeof r.treatmentId === 'object' && r.treatmentId ? r.treatmentId : null;
      const room = typeof r.roomId === 'object' && r.roomId ? r.roomId : null;

      const patientName = patient
        ? ([patient.firstName, patient.lastName].filter(Boolean).join(' ') || patient.name || patient.email || 'Patient')
        : (r.patient_name || 'Patient');
      const providerName = provider
        ? (provider.displayName || provider.name || [provider.firstName, provider.lastName].filter(Boolean).join(' ') || provider.email || 'Provider')
        : (r.provider_name || 'Provider');
      const treatmentName = treatment ? (treatment.name || 'Treatment') : (r.treatment_name || 'Treatment');
      const roomName = room ? (room.name || 'Standard Room') : (r.room_name || 'Standard Room');
      const revenue = (r.priceCents ? r.priceCents / 100 : 0) || r.revenue || (treatment?.price ? Number(treatment.price) : 0) || 0;
      const durationMins = r.duration_minutes || (r.startsAt && r.endsAt ? Math.round((new Date(r.endsAt).getTime() - new Date(r.startsAt).getTime()) / 60000) : 60);

      return {
        ...r,
        id: r._id.toString(),
        patient_name: patientName,
        contactName: patientName,
        provider_name: providerName,
        treatment_name: treatmentName,
        room_name: roomName,
        revenue,
        duration_minutes: durationMins,
      };
    });

    // One copy of the rows (the response used to repeat them under three keys).
    res.json({ success: true, data: mapped, meta: paged ? listMeta(total, list) : { total: mapped.length } });
  })
);

router.get(
  '/appointments/:id',
  asyncHandler(async (req: Request, res: Response) => {
    let row: any = null;
    if (Types.ObjectId.isValid(req.params.id)) {
      row = await Appointment.findById(req.params.id)
        .populate('patientId')
        .populate('providerId')
        .populate('treatmentId')
        .populate('roomId')
        .lean();
    }
    if (!row) {
      row = await Appointment.findOne({ externalId: req.params.id })
        .populate('patientId')
        .populate('providerId')
        .populate('treatmentId')
        .populate('roomId')
        .lean();
    }
    if (!row) throw Errors.NotFound('Appointment not found');
    res.json({ success: true, data: { ...row, id: row._id.toString() } });
  })
);

router.post(
  '/appointments',
  asyncHandler(async (req: Request, res: Response) => {
    const clinicId = req.user!.clinicId;
    let { providerId, patientId, treatmentId, roomId, startsAt, endsAt, priceCents, revenue, notes, status } = req.body;
    const type = req.body.type === undefined ? 'treatment' : String(req.body.type);
    if (!APPOINTMENT_TYPES.includes(type)) throw Errors.BadRequest('type must be consult or treatment');
    if (status !== undefined && (!APPOINTMENT_STATUSES.includes(status) || status === 'rescheduled')) throw Errors.BadRequest('Invalid appointment status');

    // Resolve or fallback providerId
    if (!providerId || !Types.ObjectId.isValid(providerId)) {
      const defaultProvider = await Provider.findOne({ clinicId });
      if (defaultProvider) {
        providerId = defaultProvider._id;
      } else {
        throw Errors.BadRequest('A valid providerId is required');
      }
    }

    // Resolve or fallback patientId
    if (!patientId || !Types.ObjectId.isValid(patientId)) {
      const patientName = req.body.patient_name || req.body.patientName || 'Walk-in Patient';
      const parts = patientName.trim().split(/\s+/);
      const firstName = parts[0] || 'Walk-in';
      const lastName = parts.slice(1).join(' ') || 'Patient';
      const newPatient = await Patient.create({
        clinicId,
        firstName,
        lastName,
        email: req.body.email || req.body.patientEmail || null,
        phone: req.body.phone || req.body.patientPhone || null,
        status: 'active',
      });
      patientId = newPatient._id;
    }

    // Resolve or fallback treatmentId
    if (!treatmentId || !Types.ObjectId.isValid(treatmentId)) {
      const defaultTreatment = await Treatment.findOne({ clinicId });
      if (defaultTreatment) {
        treatmentId = defaultTreatment._id;
        if (!priceCents && !revenue) revenue = defaultTreatment.price;
      } else {
        const createdTreatment = await Treatment.create({
          clinicId,
          name: req.body.treatment_name || 'Standard Consultation',
          price: Number(revenue) || 150,
          duration_minutes: Number(req.body.duration_minutes) || 60,
          category: 'mid_ticket',
        });
        treatmentId = createdTreatment._id;
      }
    }

    if (!startsAt) {
      startsAt = new Date().toISOString();
    }
    const start = new Date(startsAt);
    const durationMinutes = Number(req.body.duration_minutes) || 60;
    const end = endsAt ? new Date(endsAt) : new Date(start.getTime() + durationMinutes * 60000);

    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
      throw Errors.BadRequest('A valid appointment date range is required');
    }

    const calculatedPriceCents = priceCents ? Number(priceCents) : revenue ? toCents(revenue) : 15000;
    if (!Number.isSafeInteger(calculatedPriceCents) || calculatedPriceCents < 0) throw Errors.BadRequest('Price must be zero or more');

    const row = await Appointment.create({
      clinicId,
      providerId,
      patientId,
      treatmentId,
      roomId: roomId && Types.ObjectId.isValid(roomId) ? roomId : null,
      startsAt: start,
      endsAt: end,
      priceCents: calculatedPriceCents,
      notes: notes || null,
      status: status || 'booked',
      type: type as 'consult' | 'treatment',
    });

    const populated = await Appointment.findById(row._id)
      .populate('patientId', 'firstName lastName name email phone')
      .populate('providerId', 'displayName name firstName lastName email')
      .populate('treatmentId', 'name price duration_minutes durationMinutes category')
      .populate('roomId', 'name')
      .lean();

    const data = { ...(populated || row.toObject()), id: row._id.toString() };
    res.status(201).json({ success: true, data });
  })
);

/** Edit status, type, notes, provider, room or price. Time changes go through /reschedule so history is kept. */
router.put('/appointments/:id', asyncHandler(async (req: Request, res: Response) => {
  const update: Record<string, unknown> = {};
  if (req.body.status !== undefined) {
    if (!APPOINTMENT_STATUSES.includes(req.body.status) || req.body.status === 'rescheduled') throw Errors.BadRequest('Invalid appointment status (use /reschedule to move an appointment)');
    update.status = req.body.status;
  }
  if (req.body.type !== undefined) {
    if (!APPOINTMENT_TYPES.includes(req.body.type)) throw Errors.BadRequest('type must be consult or treatment');
    update.type = req.body.type;
  }
  if (req.body.notes !== undefined) update.notes = req.body.notes || null;
  if (req.body.cancellationReason !== undefined) update.cancellationReason = req.body.cancellationReason || null;
  for (const key of ['providerId', 'roomId', 'treatmentId'] as const) {
    if (req.body[key] === undefined) continue;
    if (req.body[key] !== null && !Types.ObjectId.isValid(req.body[key])) throw Errors.BadRequest(`Invalid ${key}`);
    if (key !== 'roomId' && req.body[key] === null) throw Errors.BadRequest(`${key} cannot be empty`);
    update[key] = req.body[key];
  }
  const price = readMoneyInput(req.body, { cents: 'priceCents', dollars: 'price' }, 'price');
  if (price !== undefined) { if (price < 0) throw Errors.BadRequest('Price must be zero or more'); update.priceCents = price; }
  if (!Object.keys(update).length) throw Errors.BadRequest('Nothing to update');
  const row = await Appointment.findOneAndUpdate({ _id: req.params.id, deletedAt: null }, { $set: update }, { new: true, runValidators: true }).lean();
  if (!row) throw Errors.NotFound('Appointment not found');
  res.json({ success: true, data: { ...row, id: String(row._id) } });
}));

/** Move an appointment: the original is kept as "rescheduled" (so no-show and conversion stats stay honest) and a new one is booked. */
router.post('/appointments/:id/reschedule', asyncHandler(async (req: Request, res: Response) => {
  const original = await Appointment.findOne({ _id: req.params.id, deletedAt: null });
  if (!original) throw Errors.NotFound('Appointment not found');
  if (!['booked', 'confirmed'].includes(original.status)) throw Errors.BadRequest(`A ${original.status} appointment cannot be rescheduled`);
  const startsAt = new Date(req.body.startsAt);
  if (isNaN(+startsAt)) throw Errors.BadRequest('A valid new start time is required');
  const length = +original.endsAt - +original.startsAt;
  const endsAt = req.body.endsAt ? new Date(req.body.endsAt) : new Date(+startsAt + length);
  if (isNaN(+endsAt) || endsAt <= startsAt) throw Errors.BadRequest('A valid new time range is required');
  for (const key of ['providerId', 'roomId']) if (req.body[key] && !Types.ObjectId.isValid(req.body[key])) throw Errors.BadRequest(`Invalid ${key}`);

  const replacement = await Appointment.create({
    clinicId: original.clinicId, locationId: original.locationId, patientId: original.patientId, treatmentId: original.treatmentId,
    providerId: req.body.providerId || original.providerId, roomId: req.body.roomId === undefined ? original.roomId : req.body.roomId || null,
    startsAt, endsAt, priceCents: original.priceCents, notes: original.notes, type: original.type, status: 'booked', rescheduledFromId: original._id,
  });
  original.status = 'rescheduled';
  await original.save();
  res.status(201).json({ success: true, data: { ...replacement.toObject(), id: String(replacement._id), rescheduledFromId: String(original._id) } });
}));

router.delete(
  '/appointments/:id',
  asyncHandler(async (req: Request, res: Response) => {
    await Appointment.findByIdAndDelete(req.params.id);
    res.json({ success: true, data: null });
  })
);

// ── Resources (Rooms) ────────────────────────────────────────────────────────

router.get(
  '/resources',
  asyncHandler(async (req: Request, res: Response) => {
    const filter = getClinicFilter(req);
    const rooms = await Room.find(filter).lean();
    const normalized = rooms.map(normalizeRoomDoc);
    res.json({
      success: true,
      data: normalized,
      resources: normalized,
      meta: { total: normalized.length },
    });
  })
);

router.post(
  '/resources',
  asyncHandler(async (req: Request, res: Response) => {
    const { name, capacity, equipmentIds, capacity_type } = req.body;
    if (!name || !String(name).trim()) {
      throw Errors.BadRequest('Resource name is required');
    }

    const clinicId = req.user?.clinicId;
    if (!clinicId) throw Errors.Unauthorized('Clinic context is required');

    const room = await Room.create({
      clinicId,
      name: String(name).trim(),
      capacity: Number(capacity) || 1,
      equipmentIds: Array.isArray(equipmentIds) ? equipmentIds : [],
      status: 'active',
    });

    const normalized = normalizeRoomDoc({
      ...room.toObject(),
      capacity_type: capacity_type || 'standard',
    });

    res.status(201).json({
      success: true,
      data: normalized,
      resource: normalized,
      id: normalized.id,
    });
  })
);

router.get(
  '/resources/:id',
  asyncHandler(async (req: Request, res: Response) => {
    let room: any = null;
    if (Types.ObjectId.isValid(req.params.id)) {
      room = await Room.findById(req.params.id).lean();
    }
    if (!room) {
      room = await Room.findOne({ 'externalRefs.externalId': req.params.id }).lean();
    }
    if (!room) throw Errors.NotFound('Resource not found');
    res.json({ success: true, data: normalizeRoomDoc(room) });
  })
);

router.put(
  '/resources/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const updates: any = {};
    if (req.body.name) updates.name = String(req.body.name).trim();
    if (req.body.capacity !== undefined) updates.capacity = Number(req.body.capacity) || 1;
    if (req.body.status) updates.status = req.body.status;

    const room = await Room.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true }).lean();
    if (!room) throw Errors.NotFound('Resource not found');
    res.json({ success: true, data: normalizeRoomDoc(room) });
  })
);

router.delete(
  '/resources/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const deleted = await Room.findByIdAndDelete(req.params.id);
    if (!deleted) throw Errors.NotFound('Resource not found');
    res.json({ success: true, data: { id: req.params.id, deleted: true } });
  })
);

// ── Providers & Calendars ───────────────────────────────────────────────────

router.get(
  '/providers',
  asyncHandler(async (req: Request, res: Response) => {
    const filter: any = { status: 'active', ...getClinicFilter(req) };
    const providers = await Provider.find(filter).lean();
    const mapped = providers.map((p: any) => ({
      ...p,
      id: p._id.toString(),
      name: p.displayName || p.name || 'Provider',
    }));
    res.json({ success: true, data: mapped, providers: mapped });
  })
);

/** commissionPct (0-100) and hourly cost; accepts hourlyCostCents or hourlyCost in dollars. Only returns fields that were sent. */
function readProviderCosts(body: any): { commissionPct?: number; hourlyCostCents?: number } {
  const out: { commissionPct?: number; hourlyCostCents?: number } = {};
  if (body.commissionPct !== undefined && body.commissionPct !== '') {
    const pct = Number(body.commissionPct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw Errors.BadRequest('Commission must be between 0 and 100');
    out.commissionPct = pct;
  }
  if (body.hourlyCostCents !== undefined || body.hourlyCost !== undefined) {
    const cents = body.hourlyCostCents !== undefined ? Number(body.hourlyCostCents) : toCents(body.hourlyCost);
    if (!Number.isInteger(cents) || cents < 0) throw Errors.BadRequest('Hourly cost must be zero or more');
    out.hourlyCostCents = cents;
  }
  return out;
}

router.post('/providers', asyncHandler(async (req: Request, res: Response) => {
  const displayName = String(req.body.displayName || req.body.name || '').trim();
  if (!displayName) throw Errors.BadRequest('Provider name is required');
  const costs = readProviderCosts(req.body);
  const provider = await Provider.create({ clinicId: req.user!.clinicId, displayName, ...costs, email: req.body.email || null, phone: req.body.phone || null, qualifications: req.body.qualifications || [], status: 'active' });
  res.status(201).json({ success: true, data: { ...provider.toObject(), id: provider._id.toString() } });
}));

router.put('/providers/:id', asyncHandler(async (req: Request, res: Response) => {
  const update: Record<string, unknown> = {};
  for (const key of ['displayName', 'email', 'phone', 'qualifications', 'status']) if (req.body[key] !== undefined) update[key] = req.body[key];
  Object.assign(update, readProviderCosts(req.body));
  const provider = await Provider.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true }).lean();
  if (!provider) throw Errors.NotFound('Provider not found');
  res.json({ success: true, data: { ...provider, id: provider._id.toString() } });
}));

router.delete('/providers/:id', asyncHandler(async (req: Request, res: Response) => {
  const provider = await Provider.findByIdAndUpdate(req.params.id, { $set: { status: 'inactive', deletedAt: new Date() } }, { new: true }).lean();
  if (!provider) throw Errors.NotFound('Provider not found');
  res.json({ success: true, data: { id: req.params.id, deleted: true } });
}));

router.get(
  '/calendars',
  asyncHandler(async (req: Request, res: Response) => {
    const filter = getClinicFilter(req);
    const rooms = await Room.find(filter).lean();
    res.json({
      success: true,
      data: {
        calendars: rooms.map((room: any) => ({
          id: room._id.toString(),
          name: room.name,
        })),
      },
    });
  })
);

router.get(
  '/availability/:providerId',
  asyncHandler(async (req: Request, res: Response) => {
    const availability = await ProviderAvailability.findOne({ providerId: req.params.providerId }).lean();
    res.json({ success: true, data: availability || { providerId: req.params.providerId, timezone: 'UTC', slotIntervalMinutes: 15, windows: [], blockedDates: [] } });
  })
);

router.put(
  '/availability/:providerId',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = await Provider.findById(req.params.providerId).lean();
    if (!provider) throw Errors.NotFound('Provider not found');
    const windows = Array.isArray(req.body.windows) ? req.body.windows : [];
    const availability = await ProviderAvailability.findOneAndUpdate(
      { providerId: req.params.providerId },
      {
        $set: {
          timezone: String(req.body.timezone || 'UTC'),
          slotIntervalMinutes: Number(req.body.slotIntervalMinutes) || 15,
          windows,
          blockedDates: Array.isArray(req.body.blockedDates) ? req.body.blockedDates.map((value: string) => new Date(value)) : [],
        },
        $setOnInsert: { clinicId: req.user!.clinicId, providerId: req.params.providerId },
      },
      { upsert: true, new: true, runValidators: true }
    ).lean();
    res.json({ success: true, data: availability });
  })
);

router.get(
  '/free-slots/:providerId',
  asyncHandler(async (req: Request, res: Response) => {
    const date = String(req.query.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Errors.BadRequest('date must use YYYY-MM-DD');
    const durationFromQuery = Number(req.query.durationMinutes);
    let durationMinutes = Number.isInteger(durationFromQuery) && durationFromQuery > 0 ? durationFromQuery : 60;
    if (req.query.treatmentId) {
      const treatment = await Treatment.findById(String(req.query.treatmentId)).lean();
      if (!treatment) throw Errors.NotFound('Treatment not found');
      durationMinutes = treatment.durationMinutes || treatment.duration_minutes || 60;
    }
    const offsetMinutes = Number(req.query.timezoneOffsetMinutes) || 0;
    const availability = await ProviderAvailability.findOne({ providerId: req.params.providerId }).lean();
    if (!availability) {
      res.json({ success: true, data: { slots: [], message: 'No availability has been configured for this provider.' } });
      return;
    }

    const [year, month, day] = date.split('-').map(Number);
    const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const blocked = availability.blockedDates.some((value) => value.toISOString().slice(0, 10) === date);
    if (blocked) {
      res.json({ success: true, data: { slots: [], message: 'Provider is unavailable on the selected date.' } });
      return;
    }

    const toUtc = (minute: number) => new Date(Date.UTC(year, month - 1, day, Math.floor(minute / 60), minute % 60) + offsetMinutes * 60_000);
    const dayWindows = availability.windows.filter((window) => window.dayOfWeek === dayOfWeek);
    if (dayWindows.length === 0) {
      res.json({ success: true, data: { slots: [], message: 'No available slots found for the selected date and provider.' } });
      return;
    }
    const dayStart = toUtc(0);
    const dayEnd = toUtc(1440);
    const appointments = await Appointment.find({
      providerId: req.params.providerId,
      status: { $nin: ['cancelled', 'no_show', 'rescheduled'] },
      startsAt: { $lt: dayEnd },
      endsAt: { $gt: dayStart },
    }).select('startsAt endsAt').lean();
    const interval = availability.slotIntervalMinutes || 15;
    const slots: Array<{ start: string; end: string }> = [];
    for (const window of dayWindows) {
      for (let minute = window.startMinute; minute + durationMinutes <= window.endMinute; minute += interval) {
        const start = toUtc(minute);
        const end = toUtc(minute + durationMinutes);
        const overlaps = appointments.some((appointment) => appointment.startsAt < end && appointment.endsAt > start);
        if (!overlaps && start > new Date()) slots.push({ start: start.toISOString(), end: end.toISOString() });
      }
    }
    res.json({ success: true, data: { slots, message: slots.length ? null : 'No available slots found for the selected date and provider.' } });
  })
);

export default router;
