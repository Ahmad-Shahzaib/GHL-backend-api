/**
 * Move clinics from one plan to another straight in the database, then optionally delete the emptied old plan.
 *
 *   FROM=basic,pro,agency TO=system npx ts-node --transpile-only src/scripts/movePlan.ts          shows what would change (nothing is written)
 *   FROM=basic,pro,agency TO=system APPLY=yes npx ts-node --transpile-only src/scripts/movePlan.ts  does it
 *   ... APPLY=yes DELETE_OLD=yes ...                                                              also deletes the FROM plans once empty
 *
 * Updates the clinic, its stored subscription and its users. It does NOT touch Stripe: a clinic that pays through Stripe keeps its old
 * price there, and a later Stripe event can set the plan back. Those clinics are listed so you can change them in Stripe too.
 */
import mongoose from 'mongoose';
import { config } from '../config';
import { Clinic, Subscription } from '../models';
import { User } from '../models/User';
import { PlanModel } from '../models/platform';
import { deletePlan, loadPlans } from '../services/billing/planService';

async function run(): Promise<void> {
  const from = String(process.env.FROM || '').split(',').map(s => s.trim()).filter(Boolean);
  const to = String(process.env.TO || '').trim();
  if (!from.length || !to) throw new Error('Usage: FROM=basic,pro TO=system [APPLY=yes] [DELETE_OLD=yes] npx ts-node --transpile-only src/scripts/movePlan.ts');
  if (from.includes(to)) throw new Error('TO must not be one of the FROM plans');
  if (from.includes('trial')) throw new Error('The free-trial plan cannot be moved away or deleted');
  const apply = String(process.env.APPLY || '').toLowerCase() === 'yes';
  await mongoose.connect(config.MONGODB_URI);
  if (!(await PlanModel.exists({ key: to, active: true }))) throw new Error(`Target plan "${to}" does not exist or is not active`);

  const clinics = await Clinic.collection.find({ plan: { $in: from }, deletedAt: null }, { projection: { name: 1, plan: 1, subscriptionStatus: 1, stripeSubscriptionId: 1 } }).toArray();
  console.log(`${clinics.length} clinic(s) on ${from.join(', ')}:`);
  for (const c of clinics) console.log(`  ${String(c.name).padEnd(32)} ${String(c.plan).padEnd(8)} ${String(c.subscriptionStatus || '').padEnd(10)} ${c.stripeSubscriptionId ? 'STRIPE: also change it there' : ''}`);

  if (!apply) { console.log(`\nDry run. Nothing changed. Add APPLY=yes to move them to "${to}".`); await mongoose.disconnect(); return; }

  const ids = clinics.map(c => c._id);
  const a = await Clinic.collection.updateMany({ _id: { $in: ids } }, { $set: { plan: to } });
  const b = await Subscription.collection.updateMany({ clinicId: { $in: ids } }, { $set: { plan: to } });
  const c = await User.collection.updateMany({ clinicId: { $in: ids } }, { $set: { plan: to } });
  console.log(`\nMoved to "${to}": ${a.modifiedCount} clinic(s), ${b.modifiedCount} subscription record(s), ${c.modifiedCount} user(s).`);

  if (String(process.env.DELETE_OLD || '').toLowerCase() === 'yes') {
    await loadPlans();
    for (const key of from) {
      try { await deletePlan(key); console.log(`Deleted plan "${key}".`); } catch (e) { console.log(`Kept plan "${key}": ${e instanceof Error ? e.message : e}`); }
    }
  }
  await mongoose.disconnect();
}
run().catch(async e => { console.error(e instanceof Error ? e.message : e); await mongoose.disconnect(); process.exitCode = 1; });
