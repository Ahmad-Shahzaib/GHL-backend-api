import Anthropic from '@anthropic-ai/sdk';
import { Types } from 'mongoose';
import { config } from '../../config';
import { Errors } from '../../middleware/errorHandler';
import { AiUsage, Clinic } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { getDataHealth } from '../kpi/dataQuality';
import { getKpiOverview, KpiResult } from '../kpi/engine';
import { buildReportView, ReportViewKey } from '../kpi/reportViews';
import { leadStats } from '../leads/leadService';
import { planFor } from '../billing/plans';

/**
 * Ask AI on the clinic's real data (M4.4).
 *
 * Isolation: the model never names a clinic. Every tool runs with the caller's clinic id and inside the caller's
 * tenant context (so the location filter applies too). Tools return aggregates only — no patient names, contact
 * details or notes ever reach the model.
 */

/** Reports the model may read. All are aggregates; none lists individual patients. */
export const AI_REPORT_VIEWS: ReportViewKey[] = ['executive', 'revenue', 'marketing', 'campaigns', 'providers', 'treatments', 'equipment', 'heatmap', 'locations'];
/** Questions per calendar month by plan. Rule-based answers (no API key) are not counted. */
/** Monthly Ask AI questions for a plan (the plan's own setting, trial plan if unknown). */
export const aiLimitFor = (planKey: string | null | undefined): number => planFor(planKey).limits.aiQuestions;
const MAX_TOOL_ROUNDS = 6;
const DAY = 86400000;

type MessagesClient = Pick<Anthropic['beta']['messages'], 'create'>;
let clientOverride: MessagesClient | null = null;
/** Tests inject a fake client; production builds one from ANTHROPIC_API_KEY. */
export function setAiClient(client: MessagesClient | null): void { clientOverride = client; }
function aiClient(): MessagesClient | null {
  if (clientOverride) return clientOverride;
  if (!config.ANTHROPIC_API_KEY) return null;
  return new Anthropic({ apiKey: config.ANTHROPIC_API_KEY }).beta.messages;
}

const dateProp = (what: string) => ({ type: 'string', description: `${what} date, YYYY-MM-DD. Defaults to the last 30 days.` });
export const AI_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'get_kpis',
    description: 'The clinic\'s 15 KPIs for a period: value, previous period, same period last year, % changes, target and status (met/near/off). Money is in cents.',
    input_schema: { type: 'object', properties: { start_date: dateProp('Start'), end_date: dateProp('End') }, additionalProperties: false },
  },
  {
    name: 'get_report',
    description: `A report as summary numbers and tables. Views: ${AI_REPORT_VIEWS.join(', ')}. Money columns are in cents ("cents" or "cents_per_hour" unit). Use "campaigns" for ad spend, cost per lead, CAC and ROAS; "marketing" for lead sources; "heatmap" for busy days and hours.`,
    input_schema: { type: 'object', properties: { view: { type: 'string', enum: AI_REPORT_VIEWS }, start_date: dateProp('Start'), end_date: dateProp('End') }, required: ['view'], additionalProperties: false },
  },
  {
    name: 'get_lead_stats',
    description: 'Lead funnel for a period: leads, contacted %, median minutes to first contact, % contacted within 15 minutes, leads still waiting, won, lost, win rate, lost reasons.',
    input_schema: { type: 'object', properties: { start_date: dateProp('Start'), end_date: dateProp('End') }, additionalProperties: false },
  },
  {
    name: 'get_data_quality',
    description: 'Data health score (0-100) and how many records fail each check (e.g. visits with nothing charged, missing lead sources). Use it to say how far numbers can be trusted.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function parseRange(input: Record<string, unknown>, now: Date): { start: Date; end: Date } {
  const day = (v: unknown, endOfDay: boolean) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
    const d = new Date(`${v}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const end = day(input.end_date, true) || now;
  const start = day(input.start_date, false) || new Date(end.getTime() - 30 * DAY);
  if (start > end) throw new Error('start_date must be before end_date');
  if (end.getTime() - start.getTime() > 3 * 366 * DAY) throw new Error('Ranges longer than 3 years are not supported');
  return { start, end };
}

/** Run one tool for the caller's clinic. The clinic id is never taken from the model. */
export async function runAiTool(clinicId: string, name: string, input: Record<string, unknown>, now = new Date()): Promise<unknown> {
  switch (name) {
    case 'get_kpis': {
      const o = await getKpiOverview(clinicId, parseRange(input, now));
      return { range: o.range, previousRange: o.previousRange, score: o.score, metrics: o.metrics.map(m => ({ key: m.key, name: m.name, unit: m.unit, direction: m.direction, value: m.value, previous: m.previous, lastYear: m.lastYear, changeVsPreviousPct: m.momPct, changeVsLastYearPct: m.yoyPct, target: m.target, status: m.status })) };
    }
    case 'get_report': {
      const view = String(input.view) as ReportViewKey;
      if (!AI_REPORT_VIEWS.includes(view)) throw new Error(`Unknown report: ${view}`);
      const r = await buildReportView(view, { clinicId, range: parseRange(input, now) });
      // Keep tool results small: the first 40 rows of each table are plenty to answer from.
      return { ...r, tables: r.tables.map(t => ({ ...t, rows: t.rows.slice(0, 40), totalRows: t.rows.length })) };
    }
    case 'get_lead_stats':
      return leadStats(clinicId, parseRange(input, now), now);
    case 'get_data_quality': {
      const h = await getDataHealth(clinicId);
      return { score: h.score, grade: h.grade, checks: h.checks.map(c => ({ check: c.label, failing: c.count, of: c.population, severity: c.severity })) };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function systemPrompt(clinic: { name: string; currency?: string; timezone?: string }, now: Date): string {
  return [
    `You are the analytics assistant inside Adgenix Clinic Engine, answering questions from the team at ${clinic.name}, an aesthetics clinic.`,
    `Today is ${now.toISOString().slice(0, 10)}. The clinic's currency is ${clinic.currency || 'USD'} and its time zone is ${clinic.timezone || 'UTC'}.`,
    'Answer only from the tools. They read the clinic\'s live appointments, payments, invoices, leads and ad spend. If the data does not answer the question, say what is missing and what would fill the gap (for example connecting Meta Ads, or recording lead sources).',
    'Money in tool results is in cents: divide by 100 and show it as currency. Percentages are already 0-100.',
    'Write for a busy clinic owner: lead with the direct answer and the key number, then at most three short supporting points or a short list of actions. Use plain words, not metric keys. No tables unless asked.',
    'When a figure may be distorted by data gaps (check get_data_quality when numbers look odd), say so briefly.',
  ].join('\n');
}

export interface AskResult { answer: string; source: 'ai' | 'rules'; toolCalls: string[]; usage?: { inputTokens: number; outputTokens: number }; remaining?: number }

const monthKey = (d: Date) => d.toISOString().slice(0, 7);

async function usageAllowance(clinicId: string, now: Date): Promise<{ used: number; limit: number }> {
  const [clinic, usage] = await Promise.all([
    tenantContext.bypass(() => Clinic.findById(clinicId).select('plan').lean()),
    AiUsage.findOne({ clinicId: new Types.ObjectId(clinicId), month: monthKey(now) }).lean(),
  ]);
  return { used: usage?.questions || 0, limit: aiLimitFor(clinic?.plan) };
}

/** Answer a question. Uses Claude with read-only tools when ANTHROPIC_API_KEY is set; otherwise a rule-based answer. */
export async function askAi(clinicId: string, question: string, now = new Date()): Promise<AskResult> {
  const q = question.trim();
  if (!q) throw Errors.BadRequest('Ask a question first');
  if (q.length > 1000) throw Errors.BadRequest('Please keep questions under 1000 characters');
  const client = aiClient();
  if (!client) return { answer: await ruleBasedAnswer(clinicId, q, now), source: 'rules', toolCalls: [] };

  const { used, limit } = await usageAllowance(clinicId, now);
  if (used >= limit) throw Errors.Forbidden(`You have used all ${limit} AI questions included in your plan this month. The limit resets on the 1st.`);

  const clinic = await tenantContext.bypass(() => Clinic.findById(clinicId).select('name currency timezone').lean());
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: q }];
  const toolCalls: string[] = [];
  let inputTokens = 0, outputTokens = 0;
  let answer = '';

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const response = await client.create({
      model: config.AI_MODEL,
      max_tokens: 16000,
      system: systemPrompt(clinic || { name: 'the clinic' }, now),
      tools: AI_TOOLS,
      messages,
      output_config: { effort: 'medium' },
      // On a policy decline, the API retries on a suitable fallback model within the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    inputTokens += response.usage?.input_tokens || 0;
    outputTokens += response.usage?.output_tokens || 0;

    if (response.stop_reason === 'refusal') { answer = 'I can\'t help with that question. Try asking about revenue, bookings, leads, campaigns or providers.'; break; }
    if (response.stop_reason === 'pause_turn') { messages.push({ role: 'assistant', content: response.content }); continue; }

    const uses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || !uses.length) {
      answer = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('\n').trim();
      if (response.stop_reason === 'max_tokens' && answer) answer += '\n\n(Answer cut short.)';
      break;
    }
    if (round === MAX_TOOL_ROUNDS) { answer = 'That question needed more steps than I can take at once. Try asking about one thing at a time.'; break; }

    messages.push({ role: 'assistant', content: response.content });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(uses.map(async use => {
      toolCalls.push(use.name);
      try {
        const out = await runAiTool(clinicId, use.name, (use.input || {}) as Record<string, unknown>, now);
        return { type: 'tool_result' as const, tool_use_id: use.id, content: JSON.stringify(out) };
      } catch (error) {
        return { type: 'tool_result' as const, tool_use_id: use.id, content: error instanceof Error ? error.message : 'Tool failed', is_error: true };
      }
    }));
    messages.push({ role: 'user', content: results });
  }

  await AiUsage.updateOne({ clinicId: new Types.ObjectId(clinicId), month: monthKey(now) }, { $inc: { questions: 1, inputTokens, outputTokens } }, { upsert: true });
  return { answer: answer || 'I could not produce an answer. Please try rephrasing the question.', source: 'ai', toolCalls, usage: { inputTokens, outputTokens }, remaining: Math.max(0, limit - used - 1) };
}

// ── Rule-based fallback (no API key) ─────────────────────────────────────────

const money = (c: number | null) => (c === null ? '—' : `$${(c / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}`);
export function describeKpi(m: KpiResult): string {
  const v = m.unit === 'cents' ? money(m.value) : m.unit === 'cents_per_hour' ? `${money(m.value)}/hr` : m.unit === 'percent' ? (m.value === null ? '—' : `${m.value}%`) : String(m.value ?? '—');
  const change = m.momPct === null ? '' : ` (${m.momPct > 0 ? '+' : ''}${m.momPct}% vs the previous 30 days)`;
  return `${m.name}: ${v}${change}`;
}

const TOPICS: Array<{ words: RegExp; keys: string[] }> = [
  { words: /revenue|sales|money|income|earn/i, keys: ['revenue', 'avg_ticket_value', 'revenue_per_hour', 'outstanding_balance'] },
  { words: /rph|per hour|hourly/i, keys: ['revenue_per_hour', 'room_utilization', 'prime_hour_high_ticket'] },
  { words: /no.?show|cancel|show rate|missed/i, keys: ['no_show_rate', 'schedule_gaps', 'schedule_efficiency'] },
  { words: /utili[sz]ation|room|capacity|idle|prime/i, keys: ['room_utilization', 'prime_hour_high_ticket', 'idle_time'] },
  { words: /patient|retention|rebook|return|new/i, keys: ['new_patients', 'rebooking_rate', 'client_retention', 'consultation_conversion'] },
  { words: /consult|convert|conversion/i, keys: ['consultation_conversion', 'new_patients'] },
];

/** Deterministic answer from the KPI engine, used when no AI key is configured. */
export async function ruleBasedAnswer(clinicId: string, question: string, now = new Date()): Promise<string> {
  const o = await getKpiOverview(clinicId, { start: new Date(now.getTime() - 30 * DAY), end: now });
  const byKey = new Map(o.metrics.map(m => [m.key, m]));
  if (/lead|speed|contact|respond|response/i.test(question)) {
    const s = await leadStats(clinicId, { start: new Date(now.getTime() - 30 * DAY), end: now }, now);
    return s.leads
      ? `In the last 30 days you received ${s.leads} leads. ${s.contacted} were contacted${s.medianMinutesToContact !== null ? `, with a median of ${s.medianMinutesToContact} minutes to first contact` : ''}${s.within15MinPct !== null ? ` (${s.within15MinPct}% within 15 minutes)` : ''}. ${s.waiting ? `${s.waiting} are still waiting for a first contact.` : 'None are waiting.'}`
      : 'No leads came in during the last 30 days. Add a lead form or connect Meta Lead Ads on the Leads page.';
  }
  const topic = TOPICS.find(t => t.words.test(question));
  if (topic) return `Last 30 days:\n${topic.keys.map(k => byKey.get(k)).filter((m): m is KpiResult => Boolean(m)).map(m => `• ${describeKpi(m)}`).join('\n')}`;
  const off = o.metrics.filter(m => m.status === 'off');
  return off.length
    ? `Last 30 days, these KPIs are off target:\n${off.slice(0, 5).map(m => `• ${describeKpi(m)}`).join('\n')}\nOpen Reports & KPIs for the full picture.`
    : `Last 30 days: ${describeKpi(byKey.get('revenue')!)}. ${o.score === null ? '' : `${o.score}% of KPIs with a target are on target.`}`;
}

export function logAiError(error: unknown): void {
  if (error instanceof Anthropic.APIError) logger.warn('Ask AI request failed', { status: error.status, message: error.message });
  else logger.warn('Ask AI failed', { error: error instanceof Error ? error.message : String(error) });
}
