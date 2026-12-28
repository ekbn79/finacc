import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { makeBackup } from '../public/core/backup.js';
import { log } from './util.js';

export class Backups {
  constructor(store, cfg, mailer) { this.s = store; this.c = cfg.backup; this.mail = mailer ?? (this.c.smtp ? nodemailer.createTransport(this.c.smtp) : null); }
  get ready() { return { computer: !!(this.c.dir && this.c.passphrase), email: !!(this.mail && this.c.emailTo && this.c.passphrase), last: this.s.meta('backup_at'), error: this.s.meta('backup_error') || null }; }
  async run() {
    const { blocks, state } = this.s;
    if (!blocks.length || !this.c.passphrase) return null;
    const text = await makeBackup(blocks, this.c.passphrase, state.org.name), head = blocks.at(-1), name = `mobifinacc-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}-${head.seq}.mfb`, errors = [], done = [];
    if (this.c.dir) try {
      fs.mkdirSync(this.c.dir, { recursive: true });
      const f = path.join(this.c.dir, name);
      fs.writeFileSync(`${f}.part`, text, { mode: 0o600 }); fs.renameSync(`${f}.part`, f); done.push('computer');
      for (const o of fs.readdirSync(this.c.dir).filter((x) => /^mobifinacc-[\d-]+\.mfb$/.test(x)).sort().slice(0, -this.c.keep)) fs.unlinkSync(path.join(this.c.dir, o));
    } catch (e) { errors.push(`Folder: ${e.message}`); }
    if (this.mail && this.c.emailTo) try {
      await this.mail.sendMail({ from: this.c.from ?? this.c.emailTo, to: this.c.emailTo, subject: `Backup of ${state.org.name}`, attachments: [{ filename: name, content: text }], text: `The attached file is an encrypted backup of ${state.org.name}, up to entry ${head.seq}. Open it with your backup passphrase.\n\nKeep this email. The fingerprint below proves later that no entry up to this point was changed.\n\nEntry ${head.seq}\n${head.hash}\n` });
      done.push('email');
    } catch (e) { errors.push(`Email: ${e.message}`); }
    if (done.length) { this.s.meta('backup_at', new Date().toISOString()); this.s.meta('backup_seq', head.seq); }
    this.s.meta('backup_error', errors.join(' '));
    if (errors.length) log('error', 'backup', { errors });
    return { done, errors, seq: head.seq };
  }
  /** Makes the daily backup when one is due and there is something new to keep. */
  async tick() {
    if (!this.s.lead()) return;
    const at = this.s.meta('backup_at');
    if ((!at || Date.now() - Date.parse(at) > 24 * 3600e3) && Number(this.s.meta('backup_seq') ?? 0) < this.s.blocks.length) await this.run().catch((e) => log('error', 'backup', { error: e.stack }));
  }
  start() { this.timer = setInterval(() => this.tick(), 3600e3).unref(); setTimeout(() => this.tick(), 60e3).unref(); }
}
