import { Types } from 'mongoose';
import { config } from '../../config';
import { Clinic, Insight } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { getDataHealth } from '../kpi/dataQuality';
import { getKpiOverview, KpiOverview } from '../kpi/engine';
import { leadStats } from '../leads/leadService';
import { digestDue } from '../notifications/digest';
import { notify } from '../notifications/notify';
import { describeKpi, logAiError } from './askAi';
import Anthropic from '@anthropic-ai/sdk';

/**
 * Weekly auto-insights (M4.4): every Monday each clinic gets 3–5 short written observations about the last 7 days.
 * Facts are always computed here; when an AI key is set, Claude only rewrites them into plain language.
 */
export type InsightItem = { title: string; body: string; tone: 'good' | 'bad' | 'neutral' };
const DAY = 86400000;

/** Pure: pick the most useful facts from a KPI overview. */
export function ruleInsights(o: KpiOverview, extras: { dataScore?: number | null; waitingLeads?: number; medianMinutes?: number | null } = {}): InsightItem[] {
  const items: InsightItem[] = [];
  const movers = o.metrics.filter(m => m.momPct !== null && Math.abs(m.momPct) >= 10 && m.trendIsGood !== null && m.value !== null)
    .sort((a, b) => Math.abs(b.momPct!) - Math.abs(a.momPct!));
  for (const m of movers.slice(0, 3)) {
    items.push({ title: `${m.name} ${m.momPct! > 0 ? 'up' : 'down'} ${Math.abs(m.momPct!)}%`, body: `${describeKpi(m)} compared with the week before.`, tone: m.trendIsGood ? 'good' : 'bad' });
  }
  const off = o.metrics.filter(m => m.status === 'off' && !movers.slice(0, 3).includes(m));
  if (off.length) items.push({ title: `${off.length} KPI${off.length === 1 ? '' : 's'} off target`, body: off.slice(0, 4).map(m => describeKpi(m)).join('; '), tone: 'bad' });
  if (extras.waitingLeads) items.push({ title: `${extras.waitingLeads} lead${extras.waitingLeads === 1 ? '' : 's'} never contacted`, body: `Leads contacted within minutes book far more often.${extras.medianMinutes !== null && extras.medianMinutes !== undefined ? ` Median time to first contact this week: ${extras.medianMinutes} minutes.` : ''}`, tone: 'bad' });
  if (extras.dataScore !== null && extras.dataScore !== undefined && extras.dataScore < 80) items.push({ title: `Data health ${extras.dataScore}/100`, body: 'Some records are incomplete, so a few numbers may be understated. Fix them on the Data Quality page.', tone: 'neutral' });
  if (!items.length) items.push({ title: 'A steady week', body: o.metrics.filter(m => ['revenue', 'appointments_attended', 'new_patients'].includes(m.key)).map(m => describeKpi(m)).join('; '), tone: 'neutral' });
  return items.slice(0, 5);
}

type Client = { create: (p: Anthropic.Beta.MessageCreateParamsNonStreaming) => Promise<Anthropic.Beta.BetaMessage> };
function client(): Client | null {
  if (!config.ANTHROPIC_API_KEY) return null;
  return new Anthropic({ apiKey: config.ANTHROPIC_API_KEY }).beta.messages as unknown as Client;
}
let override: Client | null = null;
export function setInsightsClient(c: Client | null): void { override = c; }

/** Ask Claude to rewrite computed facts as clear insights. Returns null on any problem (the rule text is used). */
async function polish(clinicName: string, facts: InsightItem[], o: KpiOverview): Promise<InsightItem[] | null> {
  const c = override || client();
  if (!c) return null;
  try {
    const response = await c.create({
      model: config.AI_MODEL,
      max_tokens: 4000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title', 'body', 'tone'], properties: { title: { type: 'string' }, body: { type: 'string' }, tone: { type: 'string', enum: ['good', 'bad', 'neutral'] } } } } } } } },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: 'You write the weekly insights card for an aesthetics clinic owner. Rewrite the computed facts as 3 to 5 insights: a short title (under 60 characters) and one or two plain sentences each, with a concrete suggestion where it helps. Use only the numbers given; never invent figures. Money in the KPI data is in cents.',
      messages: [{ role: 'user', content: `Clinic: ${clinicName}\nFacts:\n${JSON.stringify(facts)}\nKPIs:\n${JSON.stringify(o.metrics.map(m => ({ name: m.name, unit: m.unit, value: m.value, previous: m.previous, changePct: m.momPct, target: m.target, status: m.status })))}` }],
    });
    if (response.stop_reason !== 'end_turn') return null;
    const text = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('');
    const parsed = JSON.parse(text) as { items?: InsightItem[] };
    const items = (parsed.items || []).filter(i => i && typeof i.title === 'string' && typeof i.body === 'string').slice(0, 5)
      .map(i => ({ title: i.title.slice(0, 160), body: i.body.slice(0, 1200), tone: (['good', 'bad', 'neutral'].includes(i.tone) ? i.tone : 'neutral') as InsightItem['tone'] }));
    return items.length ? items : null;
  } catch (error) {
    logAiError(error);
    return null;
  }
}

/** Build and store this week's insights for one clinic. Call inside its tenant context. */
export async function generateInsights(clinicId: string, now = new Date()) {
  const range = { start: new Date(now.getTime() - 7 * DAY), end: now };
  const [o, health, leads, clinic] = await Promise.all([
    getKpiOverview(clinicId, range),
    getDataHealth(clinicId).catch(() => null),
    leadStats(clinicId, range, now).catch(() => null),
    tenantContext.bypass(() => Clinic.findById(clinicId).select('name').lean()),
  ]);
  const facts = ruleInsights(o, { dataScore: health?.score ?? null, waitingLeads: leads?.waiting, medianMinutes: leads?.medianMinutesToContact ?? null });
  const polished = await polish(clinic?.name || 'Your clinic', facts, o);
  return Insight.create({ clinicId: new Types.ObjectId(clinicId), periodStart: range.start, periodEnd: range.end, items: polished || facts, source: polished ? 'ai' : 'rules' });
}

/** Scheduler: Monday morning in each clinic's time zone, once per week. */
export async function runWeeklyInsights(now = new Date()): Promise<number> {
  const clinics = await tenantContext.bypass(() => Clinic.find({ deletedAt: null, subscriptionStatus: { $nin: ['canceled', 'unpaid'] } }).select('timezone').lean());
  let made = 0;
  for (const c of clinics) {
    const clinicId = String(c._id);
    const last = await tenantContext.bypass(() => Insight.findOne({ clinicId: c._id }).sort({ createdAt: -1 }).select('createdAt').lean());
    if (!digestDue('weekly', now, c.timezone || 'UTC', last?.createdAt ?? null)) continue;
    try {
      const doc = await tenantContext.run({ clinicId, userId: 'system', role: 'system' }, () => generateInsights(clinicId, now));
      made += 1;
      await notify({ clinicId, kind: 'insights.weekly', title: 'Your weekly insights are ready', body: doc.items.map(i => `• ${i.title}`).join('\n'), link: '/dashboard', permission: 'reports' });
    } catch (error) {
      logger.warn('Weekly insights failed', { clinicId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return made;
}

let timer: NodeJS.Timeout | null = null;
export const insightsScheduler = {
  start(): void {
    if (timer) return;
    timer = setInterval(() => { runWeeklyInsights().catch(e => logger.warn('Insights run failed', { error: e instanceof Error ? e.message : String(e) })); }, 3600000);
    timer.unref?.();
  },
  stop(): void { if (timer) clearInterval(timer); timer = null; },
};
