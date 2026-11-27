import { Types } from 'mongoose';
import { Clinic, Location } from '../models/tenancy';
import { tenantContext } from '../tenancy';
import { defaultHours } from '../models/tenancy/Location';

const cache = new Map<string, { id: string; at: number }>();
const TTL_MS = 60_000;

export function invalidateLocationCache(clinicId: string) { cache.delete(clinicId); }

/** Every clinic must have at least one location; create the default one on demand. */
export function ensureDefaultLocation(clinicId: string): Promise<string> {
  return tenantContext.bypass(() => ensureDefaultLocationUnscoped(clinicId));
}

async function ensureDefaultLocationUnscoped(clinicId: string): Promise<string> {
  const cached = cache.get(clinicId);
  if (cached && Date.now() - cached.at < TTL_MS) return cached.id;

  const cid = new Types.ObjectId(clinicId);
  let loc = await Location.findOne({ clinicId: cid, deletedAt: null, isDefault: true }).lean()
    ?? await Location.findOne({ clinicId: cid, deletedAt: null }).sort({ createdAt: 1 }).lean();
  if (!loc) {
    const clinic = await Clinic.findById(cid).lean();
    if (!clinic) throw new Error('Clinic not found');
    const created = await Location.create({
      clinicId: cid, name: clinic.name, address: clinic.address, city: clinic.city, state: clinic.state, postalCode: clinic.postalCode,
      phone: clinic.phone, timezone: clinic.timezone || 'UTC', currency: clinic.currency || 'USD', hours: defaultHours(), isDefault: true,
    });
    loc = created.toObject() as any;
  }
  const id = String(loc!._id);
  cache.set(clinicId, { id, at: Date.now() });
  return id;
}

export function locationBelongsToClinic(clinicId: string, locationId: string): Promise<boolean> {
  if (!Types.ObjectId.isValid(locationId)) return Promise.resolve(false);
  return tenantContext.bypass(async () => Boolean(await Location.exists({ _id: locationId, clinicId, deletedAt: null })));
}
