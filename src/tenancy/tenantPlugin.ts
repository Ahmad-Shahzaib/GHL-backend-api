import { Schema, Types } from 'mongoose';
import { tenantContext } from './tenantContext';

export function tenantPlugin(schema: Schema): void {
  // Models that declare an ObjectId `locationId` are additionally scoped to the active location.
  const locationScoped = () => schema.path('locationId')?.instance === 'ObjectId';
  if (!schema.path('clinicId')) {
    schema.add({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true } });
  }

  schema.pre(/^(find|count|delete|update)/, function (this: any): void {
    const store = tenantContext.get();
    if (store) this.where({ clinicId: store.clinicId });
    if (store?.locationId && locationScoped()) this.where({ locationId: store.locationId });
  });

  schema.pre('aggregate', function (): void {
    const store = tenantContext.get();
    if (!store) return;
    const match: Record<string, unknown> = { clinicId: new Types.ObjectId(store.clinicId) };
    if (store.locationId && locationScoped()) match.locationId = new Types.ObjectId(store.locationId);
    this.pipeline().unshift({ $match: match });
  });

  const applyTenantToDocument = function (this: any): void {
    const store = tenantContext.get();
    if (!store) return;
    const document = this as unknown as { clinicId?: { toString(): string } | string; locationId?: unknown };
    if (document.clinicId && document.clinicId.toString() !== store.clinicId) throw new Error('Cross-tenant write blocked');
    if (!document.clinicId) document.clinicId = store.clinicId;
    if (locationScoped() && !document.locationId) {
      const fallback = store.locationId || store.defaultLocationId;
      if (fallback) document.locationId = fallback;
    }
  };

  // Mongoose validates required fields before save middleware. Populate clinicId
  // during validation so Model.create() is tenant-safe as well as query writes.
  schema.pre('validate', applyTenantToDocument);
  schema.pre('save', applyTenantToDocument);
}

