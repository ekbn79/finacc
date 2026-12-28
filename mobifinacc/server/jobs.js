// node server/jobs.js    One round of background work, for hosts that put the server to sleep between visits.
// Run it every few minutes with cron. While the server is awake it does this work itself, and this leaves at once.
import { loadConfig } from './config.js';
import { createApp } from './app.js';

try { process.loadEnvFile(new URL('../.env', import.meta.url)); } catch { /* no .env file */ }
const app = createApp(loadConfig());
if (app.store.lead()) {
  await app.pay.poll();
  await app.eis.run();
  await app.backups.tick();
}
await app.close();
process.exit(0);
