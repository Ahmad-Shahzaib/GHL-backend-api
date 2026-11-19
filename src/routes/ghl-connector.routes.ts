import { Router, Request, Response } from 'express';
import { ghlSyncService } from '../connectors/ghl';
import { asyncHandler } from '../middleware/errorHandler';
import { Integration } from '../models';
const router = Router();
router.get('/status', asyncHandler(async (_req: Request, res: Response) => { const integration = await Integration.findOne({ provider: 'ghl' }).select('status externalLocationId lastSyncedAt lastError').lean(); res.json({ success: true, data: integration || { status: 'disconnected', lastSyncedAt: null } }); }));
router.post('/sync', asyncHandler(async (req: Request, res: Response) => { const summary = await ghlSyncService.syncClinic(req.user!.clinicId); res.json({ success: true, data: summary }); }));
export default router;
