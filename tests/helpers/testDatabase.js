const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

async function connectTestDatabase(name) {
  const explicitUri = process.env.MONGODB_TEST_URI;
  let memoryServer;
  const uri = explicitUri || (await (async () => {
    memoryServer = await MongoMemoryServer.create({ instance: { dbName: name, launchTimeout: 60000 } });
    return memoryServer.getUri();
  })());

  if (!/test|127\.0\.0\.1|localhost/i.test(uri)) {
    throw new Error('Refusing to run integration tests against a non-test MongoDB URI');
  }

  await mongoose.connect(uri, { dbName: name });
  return async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    if (memoryServer) await memoryServer.stop();
  };
}

module.exports = { connectTestDatabase };
