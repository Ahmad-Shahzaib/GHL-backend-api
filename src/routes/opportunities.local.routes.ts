import { toCents } from '../utils/money';
import { Router } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Opportunity, Patient } from '../models';

const router = Router();

router.get('/', authenticate, asyncHandler(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(Number(req.query.limit) || 20, 500);
  const filter: any = {};

  if (req.user?.clinicId) {
    filter.clinicId = new Types.ObjectId(req.user.clinicId);
  }
  if (req.query.pipelineId) filter.pipelineId = req.query.pipelineId;
  if (req.query.stageId) filter.stageId = req.query.stageId;
  if (req.query.status) filter.status = req.query.status;

  const [rows, total] = await Promise.all([
    Opportunity.find(filter)
      .populate('patientId', 'firstName lastName email phone')
      .sort({ openedAt: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Opportunity.countDocuments(filter),
  ]);

  const totalPages = Math.max(1, Math.ceil(total / limit));

  const data = rows.map((row: any) => {
    const patientName = row.patientId
      ? `${row.patientId.firstName || ''} ${row.patientId.lastName || ''}`.trim()
      : '';
    const name = row.title || patientName || 'Opportunity Deal';
    const pipelineId = row.pipelineId
      ? String(row.pipelineId)
      : (row.externalRefs?.[0]?.externalId || 'Hd3bkgZQ');

    return {
      ...row,
      id: String(row._id),
      name,
      pipelineId,
      monetaryValue: (row.estimatedValueCents || 0) / 100,
      status: row.status || 'open',
      assignedTo: row.assignedTo || 'Unassigned',
      dateAdded: row.openedAt || row.createdAt,
    };
  });

  res.json({
    success: true,
    data,
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  });
}));

router.post('/', authenticate, asyncHandler(async (req, res) => {
  const clinicId = req.user?.clinicId;
  if (!clinicId) throw Errors.Unauthorized('Clinic context required');

  const { title, patientId, estimatedValueCents, monetaryValue, status, pipelineId, stageId } = req.body;

  let pId = patientId;
  if (!pId) {
    const existingPatient = await Patient.findOne({ clinicId }).lean();
    if (existingPatient) {
      pId = existingPatient._id;
    } else {
      const newP = await Patient.create({
        clinicId,
        firstName: title || 'Valued',
        lastName: 'Patient',
        email: `patient_${Date.now()}@example.com`,
      });
      pId = newP._id;
    }
  }

  const valueInCents = estimatedValueCents != null
    ? Number(estimatedValueCents)
    : monetaryValue != null
      ? toCents(monetaryValue)
      : 0;

  const opportunity = await Opportunity.create({
    clinicId,
    patientId: pId,
    title: title || 'New Consultation Opportunity',
    pipelineId: pipelineId || null,
    stageId: stageId || null,
    status: status || 'open',
    estimatedValueCents: valueInCents,
    openedAt: new Date(),
  });

  res.status(201).json({ success: true, data: opportunity });
}));

router.get('/:id', authenticate, asyncHandler(async (req, res) => {
  const row = await Opportunity.findById(req.params.id)
    .populate('patientId', 'firstName lastName email phone')
    .lean();
  if (!row) throw Errors.NotFound('Opportunity not found');
  res.json({ success: true, data: row });
}));

export default router;
