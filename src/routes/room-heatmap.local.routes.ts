import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { authenticate } from '../middleware/auth';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { Room, Appointment } from '../models';
import { getDateRange } from '../utils/dateRange';

const router = Router();
router.use(authenticate);

function getClinicId(req: Request): Types.ObjectId {
  if (!req.user?.clinicId) throw Errors.Unauthorized('Clinic context is required');
  return new Types.ObjectId(req.user.clinicId);
}

const OPERATING_HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

async function calculateHeatmapData(clinicId: Types.ObjectId, start: Date, end: Date) {
  const uniqueDays = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / 86400000));

  // 1. Fetch all rooms for this clinic (or generate default rooms if none exist)
  let rooms = await Room.find({ clinicId, status: 'active' }).lean();
  if (rooms.length === 0) {
    rooms = await Room.find({ clinicId }).lean();
  }

  // 2. Aggregate appointment usage by roomId and hour for this clinic
  const apptStats = await Appointment.aggregate([
    {
      $match: {
        clinicId,
        startsAt: { $gte: start, $lte: end },
        status: { $nin: ['cancelled', 'no_show'] },
      },
    },
    {
      $group: {
        _id: {
          roomId: '$roomId',
          hour: { $hour: { date: '$startsAt', timezone: 'UTC' } },
        },
        booked: { $sum: 1 },
        revenueCents: { $sum: { $ifNull: ['$priceCents', 0] } },
      },
    },
  ]);

  // Create lookup: `${roomId}_${hour}`
  const usageMap = new Map<string, { booked: number; revenueCents: number }>();
  for (const s of apptStats) {
    const key = `${String(s._id.roomId || 'unassigned')}_${s._id.hour}`;
    usageMap.set(key, { booked: s.booked, revenueCents: s.revenueCents });
  }

  // 3. Assemble per-room heatmap objects
  const roomNames = rooms.map(r => r.name);
  if (roomNames.length === 0) {
    // If no rooms defined in DB yet, list common rooms
    roomNames.push('Treatment Room 1', 'Treatment Room 2', 'Laser Suite');
  }

  const roomHeatmapList = roomNames.map(roomName => {
    const matchedRoom = rooms.find(r => r.name === roomName);
    const roomIdStr = matchedRoom ? String(matchedRoom._id) : 'unassigned';

    const hoursObj: Record<string, { booked: number; revenue: number }> = {};
    let totalBooked = 0;
    let totalRevenue = 0;

    for (const h of OPERATING_HOURS) {
      const usage = usageMap.get(`${roomIdStr}_${h}`) || { booked: 0, revenueCents: 0 };
      const rev = usage.revenueCents / 100;
      hoursObj[String(h)] = {
        booked: usage.booked,
        revenue: rev,
      };
      totalBooked += usage.booked;
      totalRevenue += rev;
    }

    const maxPossibleSlots = uniqueDays * OPERATING_HOURS.length;
    const utilPct = maxPossibleSlots > 0
      ? Math.min(100, Math.round((totalBooked / maxPossibleSlots) * 100))
      : 0;

    return {
      room: roomName,
      hours: hoursObj,
      totalBooked,
      totalRevenue,
      utilPct,
    };
  });

  return {
    rooms: roomNames,
    hours: OPERATING_HOURS,
    data: roomHeatmapList,
    uniqueDays,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
  };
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
