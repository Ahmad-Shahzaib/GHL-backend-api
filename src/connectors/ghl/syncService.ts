import { Types } from 'mongoose';
import { ghlClient } from '../../services/ghlClient';
import { Appointment, Integration, Opportunity, Patient, Payment, Pipeline, Provider } from '../../models';
import { Treatment } from '../../models/Treatment';
import { tenantContext } from '../../tenancy';

export interface GhlSyncSummary { patients: number; providers: number; treatments: number; appointments: number; opportunities: number; payments: number; startedAt: Date; completedAt: Date }

class GhlSyncService {
  async syncClinic(clinicId: string): Promise<GhlSyncSummary> {
    return tenantContext.run({ clinicId, userId: 'system-ghl-sync', role: 'owner' }, async () => {
      const integration = await Integration.findOne({ provider: 'ghl', status: 'connected' }).select('+encryptedCredentials');
      if (!integration?.externalLocationId) throw new Error('GHL is not connected for this clinic');
      ghlClient.setTokenKey(integration.externalLocationId);
      const startedAt = new Date();
      try {
        const [contactResult, appointmentResult, opportunityResult, pipelineResult] = await Promise.all([
          ghlClient.getContacts({ locationId: integration.externalLocationId, limit: 100 }),
          ghlClient.getAppointments({ locationId: integration.externalLocationId, limit: 500 }),
          ghlClient.getOpportunities({ locationId: integration.externalLocationId, limit: 100 }),
          ghlClient.getPipelines(integration.externalLocationId),
        ]);
        const counts = { patients: 0, providers: 0, treatments: 0, appointments: 0, opportunities: 0, payments: 0 };
        const patientIds = new Map<string, Types.ObjectId>();
        for (const contact of contactResult.contacts || []) {
          const result = await Patient.findOneAndUpdate(
            { externalRefs: { $elemMatch: { source: 'ghl', externalId: contact.id } } },
            { $set: { firstName: contact.firstName || 'Unknown', lastName: contact.lastName || 'Patient', email: contact.email || null, phone: contact.phone || null, status: 'active' }, $setOnInsert: { clinicId, externalRefs: [{ source: 'ghl', externalId: contact.id }] } },
            { upsert: true, new: true },
          );
          patientIds.set(contact.id, result._id); counts.patients++;
        }
        for (const pipeline of pipelineResult?.pipelines || []) {
          await Pipeline.findOneAndUpdate({ name: pipeline.name }, { $set: { status: 'active', stages: (pipeline.stages || []).map((stage: any, index: number) => ({ name: stage.name, order: index, outcome: String(stage.name).toLowerCase().includes('won') ? 'won' : String(stage.name).toLowerCase().includes('lost') ? 'lost' : 'open' })) }, $setOnInsert: { clinicId, name: pipeline.name } }, { upsert: true });
        }
        for (const opportunity of opportunityResult.opportunities || []) {
          let patientId = opportunity.contactId ? patientIds.get(opportunity.contactId) : undefined;
          if (!patientId && opportunity.contactId) patientId = (await Patient.findOne({ externalRefs: { $elemMatch: { source: 'ghl', externalId: opportunity.contactId } } }).select('_id').lean())?._id;
          if (!patientId) continue;
          const valueCents = Math.round(Number(opportunity.monetaryValue || 0) * 100);
          const status = opportunity.status === 'won' ? 'won' : opportunity.status === 'lost' ? 'lost' : 'open';
          const saved = await Opportunity.findOneAndUpdate({ externalRefs: { $elemMatch: { source: 'ghl', externalId: opportunity.id } } }, { $set: { patientId, title: opportunity.name || 'GHL Opportunity', status, estimatedValueCents: valueCents, openedAt: new Date(opportunity.dateAdded || Date.now()), closedAt: status === 'open' ? null : new Date() }, $setOnInsert: { clinicId, externalRefs: [{ source: 'ghl', externalId: opportunity.id }] } }, { upsert: true, new: true });
          counts.opportunities++;
          if (status === 'won' && valueCents > 0) { await Payment.findOneAndUpdate({ processor: 'ghl', processorPaymentId: `opportunity:${saved._id}` }, { $setOnInsert: { clinicId, patientId, amountCents: valueCents, currency: 'USD', paidAt: saved.closedAt || new Date(), method: 'other', status: 'succeeded', processor: 'ghl', processorPaymentId: `opportunity:${saved._id}` } }, { upsert: true }); counts.payments++; }
        }
        const events = appointmentResult.events || appointmentResult.appointments || [];
        const cutoff = integration.lastSyncedAt ? integration.lastSyncedAt.getTime() - 24 * 60 * 60 * 1000 : 0;
        for (const event of events.filter((item: any) => new Date(item.startTime).getTime() >= cutoff)) {
          const patientId = event.contactId ? patientIds.get(event.contactId) || (await Patient.findOne({ externalRefs: { $elemMatch: { source: 'ghl', externalId: event.contactId } } }).select('_id').lean())?._id : undefined;
          if (!patientId || !event.startTime || !event.endTime) continue;
          const providerExternalId = event.assignedUserId || 'unassigned';
          const provider = await Provider.findOneAndUpdate({ externalRefs: { $elemMatch: { source: 'ghl', externalId: providerExternalId } } }, { $setOnInsert: { clinicId, displayName: event.assignedUserName || 'GHL Provider', status: 'active', externalRefs: [{ source: 'ghl', externalId: providerExternalId }] } }, { upsert: true, new: true }); counts.providers++;
          const treatmentExternalId = event.calendarId || event.title || 'imported';
          const treatment = await Treatment.findOneAndUpdate({ externalId: `ghl:${treatmentExternalId}` }, { $setOnInsert: { clinicId, locationId: integration.externalLocationId, externalId: `ghl:${treatmentExternalId}`, name: event.title || 'GHL Imported Service', category: 'imported', price: 0, priceCents: 0, duration_minutes: 60, durationMinutes: 60, isActive: true } }, { upsert: true, new: true }); counts.treatments++;
          await Appointment.findOneAndUpdate({ externalRefs: { $elemMatch: { source: 'ghl', externalId: event.id } } }, { $set: { patientId, providerId: provider._id, treatmentId: treatment._id, startsAt: new Date(event.startTime), endsAt: new Date(event.endTime), status: this.mapAppointmentStatus(event.status), priceCents: Math.round(Number(event.monetaryValue || 0) * 100) }, $setOnInsert: { clinicId, externalRefs: [{ source: 'ghl', externalId: event.id }] } }, { upsert: true }); counts.appointments++;
        }
        integration.lastSyncedAt = new Date(); integration.lastError = null; await integration.save();
        return { ...counts, startedAt, completedAt: new Date() };
      } catch (error) { integration.lastError = error instanceof Error ? error.message : 'Sync failed'; await integration.save(); throw error; }
    });
  }
  private mapAppointmentStatus(status: string): 'booked' | 'confirmed' | 'completed' | 'cancelled' | 'no_show' { const value = String(status || '').toLowerCase(); if (value.includes('cancel')) return 'cancelled'; if (value.includes('show')) return 'no_show'; if (value.includes('complete')) return 'completed'; if (value.includes('confirm')) return 'confirmed'; return 'booked'; }
}
export const ghlSyncService = new GhlSyncService();

