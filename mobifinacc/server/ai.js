import Anthropic from '@anthropic-ai/sdk';
import { SCAN_SCHEMA, scanPrompt, advicePrompt, snapshot } from '../public/core/scan.js';
import { triggers } from '../public/core/triggers.js';
import { HttpError, log } from './util.js';

export class Ai {
  constructor(cfg, client) { this.on = cfg.ai.on || !!client; this.model = cfg.ai.model; this.client = client ?? (cfg.ai.on ? new Anthropic({ timeout: 90_000, maxRetries: 1 }) : null); }
  async #ask(content, extra = {}) {
    if (!this.on) throw new HttpError(503, 'ai_off', 'AI is not set up on this server yet');
    let r;
    try {
      r = await this.client.beta.messages.create({ model: this.model, max_tokens: 16000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', messages: [{ role: 'user', content }], ...extra });
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) throw new HttpError(429, 'ai_busy', 'The AI service is busy. Try again in a minute');
      if (e instanceof Anthropic.AuthenticationError) { log('error', 'ai_auth'); throw new HttpError(503, 'ai_off', 'The AI key on the server is not valid'); }
      if (e instanceof Anthropic.APIError) { log('error', 'ai_error', { status: e.status, error: e.message }); throw new HttpError(502, 'ai_failed', 'The AI service did not answer. Try again, or enter the form by hand'); }
      throw e;
    }
    if (r.stop_reason !== 'end_turn') throw new HttpError(502, 'ai_failed', 'The AI could not finish. Try again, or enter the form by hand');
    return r.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  }
  async readForm(state, image, today) {
    const t = await this.#ask([{ type: 'image', source: { type: 'base64', media_type: image.type, data: image.data } }, { type: 'text', text: scanPrompt(state, today) }], { output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCAN_SCHEMA } } });
    try { return JSON.parse(t); } catch { throw new HttpError(502, 'ai_failed', 'The form could not be read. Take the photo again in better light'); }
  }
  advise(state, question, today) { return this.#ask(advicePrompt(snapshot(state, today, triggers(state, today)), question), { output_config: { effort: 'low' } }); }
}
