import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { calculateHeatmapData } from '../services/roomHeatmapService';
import { getDateRange } from '../utils/dateRange';

const router = Router();
router.use(authenticate);

function getClinicId(req: Request): Types.ObjectId {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context is required');
  return new Types.ObjectId(req.user.clinicId);
}

/**
 * GET /api/room-heatmap
 */
router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const result = await calculateHeatmapData(clinicId, range.start, range.end);
  res.json({ success: true, data: result });
}));

/**
 * GET /api/room-heatmap/stats
 */
router.get('/stats', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const heatmap = await calculateHeatmapData(clinicId, range.start, range.end);

  const totalRooms = heatmap.data.length;
  const avgUtilization = totalRooms > 0
    ? Math.round(heatmap.data.reduce((sum, r) => sum + r.utilPct, 0) / totalRooms)
    : 0;
  const totalRevenue = heatmap.data.reduce((sum, r) => sum + r.totalRevenue, 0);

  const topPerformingRooms = heatmap.data
    .filter(r => r.utilPct >= 50)
    .map(r => ({ room: r.room, utilPct: r.utilPct, totalRevenue: r.totalRevenue }));

  const underperformingRooms = heatmap.data
    .filter(r => r.utilPct < 50)
    .map(r => ({ room: r.room, utilPct: r.utilPct, totalRevenue: r.totalRevenue }));

  res.json({
    success: true,
    data: {
      totalRooms,
      avgUtilization,
      uniqueDays: heatmap.uniqueDays,
      totalRevenue,
      topPerformingRooms,
      underperformingRooms,
    },
  });
}));

/**
 * GET /api/room-heatmap/by-room/:roomName
 */
router.get('/by-room/:roomName', asyncHandler(async (req: Request, res: Response) => {
  const clinicId = getClinicId(req);
  const range = getDateRange(req);
  const heatmap = await calculateHeatmapData(clinicId, range.start, range.end);

  const room = heatmap.data.find(
    r => r.room.toLowerCase() === decodeURIComponent(req.params.roomName).toLowerCase()
  );
  if (!room) throw Errors.NotFound(`Room '${req.params.roomName}' not found`);

  res.json({ success: true, data: room });
}));

export default router;
