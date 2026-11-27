const { MongoMemoryServer } = require('mongodb-memory-server');
(async () => {
  const m = await MongoMemoryServer.create({ instance: { launchTimeout: 120000, port: 27017, dbPath: __dirname + '/.mongo-data', storageEngine: 'wiredTiger' }, binary: { version: '7.0.14' } });
  console.log('MONGO READY', m.getUri());
})();
