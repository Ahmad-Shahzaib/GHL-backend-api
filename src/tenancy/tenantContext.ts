import { AsyncLocalStorage } from 'node:async_hooks';
import { Types } from 'mongoose';

interface TenantStore { clinicId: string; userId: string; role: 'owner' | 'staff' | 'superadmin' }
const storage = new AsyncLocalStorage<TenantStore>();

export const tenantContext = {
  run<T>(store: TenantStore, callback: () => T): T { return storage.run(store, callback); },
  get(): TenantStore | undefined { return storage.getStore(); },
  requireClinicId(): Types.ObjectId {
    const clinicId = storage.getStore()?.clinicId;
    if (!clinicId || !Types.ObjectId.isValid(clinicId)) throw new Error('Tenant context is missing or invalid');
    return new Types.ObjectId(clinicId);
  },
};

