import { Router, Request, Response } from 'express';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { authenticate } from '../middleware/auth';
import { Clinic } from '../models/tenancy';
import { applyOnboardingSetup, validateOnboardingData } from '../services/onboardingService';
import { auditLog } from '../services/auditService';

const router = Router();

// All routes require auth
router.use(authenticate);

/**
 * GET /api/onboarding/progress
 * Returns current onboarding progress for the clinic
 */
router.get('/progress', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = req.user?.clinicId;
  if (!clinicId) throw Errors.Unauthorized('Clinic context required');

  const clinic = await Clinic.findById(clinicId).lean();
  if (!clinic) throw Errors.NotFound('Clinic not found');

  res.json({
    success: true,
    data: {
      onboardingCompleted: clinic.onboardingCompleted || false,
      onboardingStep: clinic.onboardingStep || 0,
      onboardingData: clinic.onboardingData || {},
      clinicName: clinic.name,
      clinicTimezone: clinic.timezone,
      clinicCurrency: clinic.currency,
    },
  });
}));

/**
 * POST /api/onboarding/progress
 * Save progress for a step
 * Body: { step: number, data: object }
 */
router.post('/progress', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = req.user?.clinicId;
  if (!clinicId) throw Errors.Unauthorized('Clinic context required');

  const { step, data } = req.body;
  if (typeof step !== 'number') throw Errors.BadRequest('step (number) is required');
  if (data && typeof data === 'object') validateOnboardingData(data);

  const clinic = await Clinic.findById(clinicId);
  if (!clinic) throw Errors.NotFound('Clinic not found');

  // Merge step data into onboardingData
  const existingData = clinic.onboardingData || {};
  clinic.onboardingData = { ...existingData, ...data };
  clinic.onboardingStep = Math.max(clinic.onboardingStep || 0, step);

  // If step data contains clinic profile fields, update them
  if (data?.name) clinic.name = data.name;
  if (data?.timezone) clinic.timezone = data.timezone;
  if (data?.currency) clinic.currency = data.currency;

  await clinic.save();

  res.json({ success: true, data: { saved: true, step: clinic.onboardingStep } });
}));

/**
 * POST /api/onboarding/complete
 * Mark onboarding as fully complete
 */
router.post('/complete', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = req.user?.clinicId;
  if (!clinicId) throw Errors.Unauthorized('Clinic context required');

  const clinic = await Clinic.findById(clinicId);
  if (!clinic) throw Errors.NotFound('Clinic not found');

  // Turn the wizard answers (providers, treatments, equipment, hours, goals) into real records.
  const data = (clinic.onboardingData || {}) as Record<string, any>;
  validateOnboardingData(data);
  const created = await applyOnboardingSetup(clinicId, data, { timezone: clinic.timezone, currency: clinic.currency });

  clinic.onboardingCompleted = true;
  clinic.onboardingStep = Math.max(clinic.onboardingStep || 0, 7);
  await clinic.save();
  await auditLog(req, 'onboarding.complete', 'Clinic', clinic._id, null, created);

  res.json({ success: true, data: { completed: true, created } });
}));

export default router;
