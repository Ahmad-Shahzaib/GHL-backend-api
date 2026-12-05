export const importTypes = ['patients', 'providers', 'treatments', 'appointments', 'payments', 'ad_spend'] as const;
export type ImportType = typeof importTypes[number];
export const templates: Record<ImportType, string[]> = {
  patients: ['external_id','first_name','last_name','email','phone','status','source','dob','lead_source','utm_source','utm_medium','utm_campaign','utm_content','utm_term','tags','consent_marketing','consent_sms','consent_email'],
  providers: ['external_id','display_name','email','phone','status','qualifications'],
  treatments: ['external_id','name','category','price','duration_minutes','status'],
  appointments: ['external_id','patient_external_id','provider_external_id','treatment_external_id','start_at','end_at','status','price','type'],
  payments: ['external_id','patient_external_id','appointment_external_id','treatment_external_id','amount','paid_at','method','status','currency'],
  ad_spend: ['date','platform','campaign_name','spend','campaign_id','ad_set_name','ad_name','impressions','clicks','leads','currency'],
};
export function isImportType(value: string): value is ImportType { return importTypes.includes(value as ImportType); }
export function csvTemplate(type: ImportType): string { return `${templates[type].join(',')}\n`; }


/** Columns that may be left empty (or missing from the file entirely). */
export const optionalColumns = ['campaign_id','ad_set_name','ad_name','impressions','clicks','leads','currency','email','phone','source','qualifications','category','appointment_external_id','treatment_external_id','dob','lead_source','utm_source','utm_medium','utm_campaign','utm_content','utm_term','tags','consent_marketing','consent_sms','consent_email','type'];
