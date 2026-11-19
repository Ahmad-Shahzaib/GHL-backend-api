import { Schema, Types } from 'mongoose';
import { tenantContext } from './tenantContext';

export function tenantPlugin(schema: Schema): void {
  if (!schema.path('clinicId')) {
    schema.add({ clinicId: { type: Schema.Types.ObjectId, ref: 'Clinic', required: true, index: true } });
  }

  schema.pre(/^(find|count|delete|update)/, function (this: any): void {
    const store = tenantContext.get();
    if (store) this.where({ clinicId: store.clinicId });
  });

  schema.pre('aggregate', function (): void {
    const store = tenantContext.get();
    if (store) this.pipeline().unshift({ $match: { clinicId: new Types.ObjectId(store.clinicId) } });
  });

  const applyTenantToDocument = function (this: any): void {
    const store = tenantContext.get();
    if (!store) return;
    const document = this as unknown as { clinicId?: { toString(): string } | string };
    if (document.clinicId && document.clinicId.toString() !== store.clinicId) throw new Error('Cross-tenant write blocked');
    if (!document.clinicId) document.clinicId = store.clinicId;
  };

  // Mongoose validates required fields before save middleware. Populate clinicId
  // during validation so Model.create() is tenant-safe as well as query writes.
  schema.pre('validate', applyTenantToDocument);
  schema.pre('save', applyTenantToDocument);
}

