// A throwaway server for testing tills: node test/pos-fixture.js [port]
// Prints one JSON line {url, pair_code, products, customer}. Each line sent to stdin prints a new pairing code.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import readline from 'node:readline';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { newId } from '../public/core/chain.js';

const app = createApp(loadConfig({ ...process.env, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'mfa-pos-')) }));
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Blantyre' }).format(new Date()), rec = (type, payload) => app.store.commit({ id: newId(), type, at: new Date().toISOString(), by: 'fixture', payload });
rec('org.setup', { name: 'Fixture Shop', currency: 'MWK', taxBp: 1750, taxRegistered: true });
const products = [newId(), newId()], customer = newId();
rec('item.save', { id: products[0], name: 'Sugar 1 kg', barcode: '600100', price: 340000, taxBp: 1750 }); rec('item.save', { id: products[1], name: 'Delivery', price: 100000, track: false });
rec('doc.post', { kind: 'stock', date: today, item: products[0], qty: 100000, cost: 250000, reason: 'opening' });
rec('party.save', { id: customer, name: 'Account Customer', kind: 'customer', limit: 5000000, terms: 30 });
app.pay.start(); app.eis.start();
// FISCAL=1 connects the practice MRA service, so sales get SIM- numbers within a few seconds.
if (process.env.FISCAL) { app.store.tx(() => { app.eis.addClient('Fixture Shop', 'simulated', true); app.store.meta('eis_seq', app.store.blocks.length); }); await app.eis.connect(app.eis.own(), { activation_code: 'PRACTICE' }); }
app.server.listen(Number(process.argv[2] ?? 8090), '127.0.0.1', () => {
  console.log(JSON.stringify({ url: `http://127.0.0.1:${app.server.address().port}`, pair_code: app.pos.newPairCode().code, products, customer }));
  readline.createInterface({ input: process.stdin }).on('line', () => console.log(JSON.stringify({ pair_code: app.pos.newPairCode().code })));
});
