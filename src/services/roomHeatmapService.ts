import { Types } from 'mongoose';
import { Room, Appointment } from '../models';

const OPERATING_HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

export async function calculateHeatmapData(clinicId: Types.ObjectId, start: Date, end: Date, includePlaceholderRooms = true) {
  const uniqueDays = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / 86400000));

  // 1. Fetch all rooms for this clinic (or generate default rooms if none exist)
  let rooms = await Room.find({ clinicId, status: 'active', deletedAt: null }).lean();
  if (includePlaceholderRooms && rooms.length === 0) {
    rooms = await Room.find({ clinicId, deletedAt: null }).lean();
  }

  // 2. Aggregate appointment usage by roomId and hour for this clinic
  const apptStats = await Appointment.aggregate([
    {
      $match: {
        clinicId,
        startsAt: { $gte: start, $lte: end },
        status: { $nin: ['cancelled', 'canceled', 'no_show', 'rescheduled'] },
        deletedAt: null,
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
  if (includePlaceholderRooms && roomNames.length === 0) {
    // If no rooms defined in DB yet, list common rooms
    roomNames.push('Treatment Room 1', 'Treatment Room 2', 'Laser Suite');
  }

  const roomHeatmapList = roomNames.map((roomName, index) => {
    const matchedRoom = rooms[index];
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
