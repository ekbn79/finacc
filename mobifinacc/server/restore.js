// node server/restore.js <backup.mfb>    Rebuilds the books in an empty DATA_DIR from a backup file.
import fs from 'node:fs';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { openBackup } from '../public/core/backup.js';

try { process.loadEnvFile(new URL('../.env', import.meta.url)); } catch { /* no .env file */ }
const file = process.argv[2], pass = process.env.BACKUP_PASSPHRASE;
if (!file || !pass) { console.error('Usage: BACKUP_PASSPHRASE=... node server/restore.js <backup.mfb>'); process.exit(2); }
const { meta, blocks } = await openBackup(fs.readFileSync(file, 'utf8'), pass), store = new Store(loadConfig());
if (store.blocks.length) { console.error('This DATA_DIR already has entries. Restore into an empty one.'); process.exit(1); }
store.tx(() => { for (const b of blocks) store.run('INSERT INTO blocks VALUES(?,?,?,?)', b.seq, b.id, b.hash, store.box(`block:${b.seq}`, b)); });
store.load();
console.log(`Restored ${blocks.length} entries for ${meta.business}. Users and tills are not in a backup, so set up the owner again and pair each till.`);
store.close();
