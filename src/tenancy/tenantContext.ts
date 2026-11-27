import { AsyncLocalStorage } from 'node:async_hooks';
import { Types } from 'mongoose';

export interface TenantStore { clinicId: string; userId: string; role: string; /** Active location filter (undefined = all locations). */ locationId?: string; /** Location used for new records when no filter is active. */ defaultLocationId?: string }
const storage = new AsyncLocalStorage<TenantStore>();

export const tenantContext = {
  run<T>(store: TenantStore, callback: () => T): T { return storage.run(store, callback); },
  /** Run outside any tenant scope (system work that names its clinic explicitly). */
  bypass<T>(callback: () => T): T { return storage.exit(callback); },
  get(): TenantStore | undefined { return storage.getStore(); },
  requireClinicId(): Types.ObjectId {
    const clinicId = storage.getStore()?.clinicId;
    if (!clinicId || !Types.ObjectId.isValid(clinicId)) throw new Error('Tenant context is missing or invalid');
    return new Types.ObjectId(clinicId);
  },
};

