import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { requirePermission, requireRole } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Clinic, PatientAccessLog } from '../models';
import { auditLog } from '../services/auditService';
import { cancelClinicDeletion, erasePatient, exportPatient, logPatientAccess, requestClinicDeletion, RETENTION_POLICY, streamClinicExport } from '../services/compliance/compliance';
import { tenantContext } from '../tenancy';

/** Compliance (M5.4). Mounted after authenticate. Impersonating super admins cannot change anything here. */
const router = Router();
const owner = requireRole('owner', 'agency_admin', 'superadmin');

router.get('/status', asyncHandler(async (req: Request, res: Response) => {
  const clinic = await tenantContext.bypass(() => Clinic.findById(req.user!.clinicId).select('deletionScheduledFor').lean());
  res.json({ success: true, data: { deletionScheduledFor: clinic?.deletionScheduledFor || null, retention: RETENTION_POLICY } });
}));

/** Who opened which patient record. */
router.get('/access-log', owner, asyncHandler(async (req: Request, res: Response) => {
  const filter: Record<string, unknown> = { clinicId: new Types.ObjectId(req.user!.clinicId) };
  if (req.query.patientId && Types.ObjectId.isValid(String(req.query.patientId))) filter.patientId = new Types.ObjectId(String(req.query.patientId));
  if (req.query.userId && Types.ObjectId.isValid(String(req.query.userId))) filter.userId = new Types.ObjectId(String(req.query.userId));
  if (req.query.action) filter.action = String(req.query.action);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const rows = await PatientAccessLog.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  res.json({ success: true, data: rows.map(r => ({ id: String(r._id), at: r.createdAt, user: r.userEmail, patientId: r.patientId ? String(r.patientId) : null, action: r.action, count: r.count, ip: r.ip, impersonatedBy: r.impersonatedBy })) });
}));

/** A patient's own data (right of access), as JSON. */
router.get('/patients/:id/export', requirePermission('patients'), asyncHandler(async (req: Request, res: Response) => {
  const data = await exportPatient(req.user!.clinicId, String(req.params.id));
  await logPatientAccess(req, 'export', String(req.params.id));
  res.setHeader('Content-Disposition', `attachment; filename="patient-${req.params.id}.json"`);
  res.json({ success: true, data });
}));

/** Erase a patient's personal data (right to erasure). Owners only; type ERASE to confirm. */
router.post('/patients/:id/erase', owner, asyncHandler(async (req: Request, res: Response) => {
  if (req.body?.confirm !== 'ERASE') throw Errors.BadRequest('Type ERASE to confirm. This cannot be undone.');
  const result = await erasePatient(req.user!.clinicId, String(req.params.id));
  await logPatientAccess(req, 'erase', String(req.params.id));
  await auditLog(req, 'patient.erase', 'Patient', req.params.id, null, { erasedAt: result.erasedAt });
  res.json({ success: true, data: result });
}));

/** Everything the clinic holds, as NDJSON (one record per line). */
router.get('/export', owner, asyncHandler(async (req: Request, res: Response) => {
  if (req.user!.impersonatorId) throw Errors.Forbidden('A full data export cannot be taken while viewing as a clinic');
  await auditLog(req, 'account.export', 'Clinic', req.user!.clinicId, null, null);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="clinic-export-${new Date().toISOString().slice(0, 10)}.ndjson"`);
  await streamClinicExport(req.user!.clinicId, res);
  res.end();
}));

router.post('/delete-account', requireRole('owner'), asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await requestClinicDeletion(req, String(req.body?.confirmName || '')) });
}));

router.delete('/delete-account', requireRole('owner'), asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await cancelClinicDeletion(req) });
}));

export default router;
