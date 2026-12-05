const assert = require('node:assert/strict');
const test = require('node:test');
const mongoose = require('mongoose');

const { connectTestDatabase } = require('./helpers/testDatabase');
const oid = () => new mongoose.Types.ObjectId();
const DAY = 86_400_000;

test('weekly insight facts: biggest movers, off-target KPIs, waiting leads, data health', () => {
  const { ruleInsights } = require('../dist/src/services/ai/insights');
  const m = (key, name, value, previous, momPct, trendIsGood, status = 'no_target', unit = 'count') => ({ key, name, unit, value, previous, momPct, trendIsGood, status });
  const o = { metrics: [
    m('revenue', 'Net revenue', 500000, 400000, 25, true, 'no_target', 'cents'),
    m('no_show_rate', 'No-show rate', 20, 10, 100, false, 'off', 'percent'),
    m('new_patients', 'New patients', 10, 10, 0, null),
    m('room_utilization', 'Room utilization', 40, 41, -2.4, false, 'off', 'percent'),
  ], score: 0 };
  const items = ruleInsights(o, { dataScore: 60, waitingLeads: 3, medianMinutes: 42 });
  assert.equal(items[0].title, 'No-show rate up 100%');
  assert.equal(items[0].tone, 'bad');
  assert.equal(items[1].tone, 'good');
  assert.ok(items.some(i => /off target/.test(i.title) && /Room utilization/.test(i.body)));
  assert.ok(items.some(i => /3 leads never contacted/.test(i.title)));
  assert.ok(items.some(i => /Data health 60/.test(i.title)));
  assert.ok(items.length <= 5);
});

test('Ask AI: tools run for the caller\'s clinic only, return no patient details, and usage is metered', async () => {
  const { Clinic, Patient, Payment, AiUsage, Insight } = require('../dist/src/models');
  const { tenantContext } = require('../dist/src/tenancy');
  const ai = require('../dist/src/services/ai/askAi');
  const insights = require('../dist/src/services/ai/insights');
  const { clearKpiCache } = require('../dist/src/services/kpi/engine');
  const cleanup = await connectTestDatabase('adgenix_m4_ai_test');
  const mine = await Clinic.create({ name: 'Mine', slug: `ai-${Date.now()}`, timezone: 'UTC', currency: 'USD', plan: 'trial' });
  const theirs = await Clinic.create({ name: 'Theirs', slug: `ai-o-${Date.now()}`, timezone: 'UTC', currency: 'USD' });
  const cid = String(mine._id);
  const run = fn => tenantContext.run({ clinicId: cid, userId: String(oid()), role: 'owner' }, fn);
  try {
    const now = new Date();
    const p = await Patient.create({ clinicId: mine._id, firstName: 'Secretname', lastName: 'Person', email: 'secret@example.com' });
    await Payment.create({ clinicId: mine._id, patientId: p._id, amountCents: 123400, currency: 'USD', paidAt: new Date(now.getTime() - DAY), method: 'card', status: 'succeeded', processor: 'manual' });
    await Payment.create({ clinicId: theirs._id, patientId: oid(), amountCents: 9999900, currency: 'USD', paidAt: new Date(now.getTime() - DAY), method: 'card', status: 'succeeded', processor: 'manual' });
    clearKpiCache();

    // Without a key: rule-based answer from the engine, nothing metered
    ai.setAiClient(null);
    const plain = await run(() => ai.askAi(cid, 'How is revenue doing?', now));
    assert.equal(plain.source, 'rules');
    assert.match(plain.answer, /Net revenue: \$1,234/);
    assert.equal(await AiUsage.countDocuments({ clinicId: mine._id }), 0);

    // With a (fake) model: it asks for KPIs and a report, then answers
    const calls = [];
    let toolOutputs = '';
    ai.setAiClient({
      async create(params) {
        calls.push(params);
        const last = params.messages[params.messages.length - 1];
        if (calls.length === 1) {
          return { stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 20 }, content: [
            { type: 'tool_use', id: 't1', name: 'get_kpis', input: {} },
            { type: 'tool_use', id: 't2', name: 'get_report', input: { view: 'marketing' } },
            { type: 'tool_use', id: 't3', name: 'get_report', input: { view: 'clinics' } }, // not allowed
          ] };
        }
        toolOutputs = JSON.stringify(last.content);
        return { stop_reason: 'end_turn', usage: { input_tokens: 300, output_tokens: 50 }, content: [{ type: 'text', text: 'Revenue was $1,234 in the last 30 days.' }] };
      },
    });
    const res = await run(() => ai.askAi(cid, 'How is revenue doing?', now));
    assert.equal(res.source, 'ai');
    assert.equal(res.answer, 'Revenue was $1,234 in the last 30 days.');
    assert.deepEqual(res.toolCalls, ['get_kpis', 'get_report', 'get_report']);
    assert.equal(calls[0].model, 'claude-opus-5-5');
    assert.equal(calls[0].fallbacks, 'default');
    assert.ok(calls[0].tools.every(t => !JSON.stringify(t.input_schema).includes('clinic')), 'the model cannot choose a clinic');
    assert.ok(toolOutputs.includes('123400'), 'sees this clinic\'s revenue');
    assert.ok(!toolOutputs.includes('9999900'), 'never sees another clinic\'s revenue');
    assert.ok(!toolOutputs.includes('Secretname') && !toolOutputs.includes('secret@example.com'), 'no patient details reach the model');
    assert.match(toolOutputs, /Unknown report: clinics/);
    const usage = await AiUsage.findOne({ clinicId: mine._id }).lean();
    assert.equal(usage.questions, 1);
    assert.equal(usage.inputTokens, 400);

    // Plan limit (trial = 25 per month)
    await AiUsage.updateOne({ clinicId: mine._id }, { $set: { questions: 25 } });
    await assert.rejects(() => run(() => ai.askAi(cid, 'again?', now)), /used all 25/);

    // Weekly insights: computed facts, rewritten by the (fake) model when available
    insights.setInsightsClient({ async create() { return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ items: [{ title: 'Revenue held up', body: 'You took $1,234.', tone: 'good' }] }) }] }; } });
    const doc = await run(() => insights.generateInsights(cid, now));
    assert.equal(doc.source, 'ai');
    assert.equal(doc.items[0].title, 'Revenue held up');
    insights.setInsightsClient({ async create() { return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }; } });
    const fallback = await run(() => insights.generateInsights(cid, now));
    assert.equal(fallback.source, 'rules', 'bad model output falls back to the computed facts');
    assert.ok(fallback.items.length >= 1);
  } finally {
    ai.setAiClient(null);
    insights.setInsightsClient(null);
    for (const m of [Patient, Payment, AiUsage, Insight]) await m.collection.deleteMany({ clinicId: { $in: [mine._id, theirs._id] } });
    await Clinic.deleteMany({ _id: { $in: [mine._id, theirs._id] } });
    await cleanup();
  }
});
