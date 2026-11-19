import { connectDB } from '../db/connection';
import { Provider } from '../models/people/Provider';

async function migrate(): Promise<void> {
  await connectDB();
  const indexes = await Provider.collection.indexes();
  const existing = indexes.find(index => index.name === 'clinicId_1_userId_1');
  if (existing?.unique) await Provider.collection.dropIndex('clinicId_1_userId_1');
  await Provider.collection.createIndex({ clinicId: 1, userId: 1 }, { name: 'clinicId_1_userId_1' });
}

migrate().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
