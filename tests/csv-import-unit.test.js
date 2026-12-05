const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const { csvTemplate, importTypes, templates } = require('../dist/src/services/csvImport/definitions');
const { parseCsv, parseCsvLine } = require('../dist/src/services/csvImport/parser');
test('all import types expose exact downloadable headers', () => { assert.deepEqual(importTypes, ['patients','providers','treatments','appointments','payments','ad_spend']); for (const type of importTypes) assert.equal(csvTemplate(type), `${templates[type].join(',')}\n`); });
test('CSV parser supports quoted commas and escaped quotes', () => { assert.deepEqual(parseCsvLine('p1,"Doe, Jane","She said ""hello"""'), ['p1','Doe, Jane','She said "hello"']); });
test('CSV parser returns row numbers and reports inconsistent columns per row', async () => { const rows = []; for await (const row of parseCsv(Readable.from('external_id,first_name\np1,Jane\np2\n'))) rows.push(row); assert.equal(rows[0].rowNumber, 2); assert.equal(rows[0].data.first_name, 'Jane'); assert.match(rows[1].data.__csv_error, /expected 2 columns/); });
