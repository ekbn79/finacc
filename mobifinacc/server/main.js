import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { log } from './util.js';

try { process.loadEnvFile(new URL('../.env', import.meta.url)); } catch { /* no .env file */ }
const cfg = loadConfig(), app = createApp(cfg);
if (app.store.broken) log('error', 'record_broken', app.store.broken);
app.server.listen(cfg.port, cfg.host, () => {
  console.log(`EKBN MobiFinAcc App is running at ${cfg.publicUrl || `http://localhost:${cfg.port}`}`);
  if (app.setupCode) console.log(`\n  First-time setup code: ${app.setupCode}\n`);
});
app.pay.start(); app.backups.start(); app.eis.start();
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => app.close().then(() => process.exit(0)));
