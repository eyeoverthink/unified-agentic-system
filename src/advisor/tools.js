// Agent-tool registration for the field advisor recognition engine.
import { advise } from './engine.js';

export function registerAdvisorTools(registry) {
  if (!registry) return;
  registry.register({
    name: 'advise_text',
    category: 'advisor',
    description: 'Recognize what kind of content a text is (path, URL, cron, JSON, command, email, datetime, IP, color, error text, code, intent) and return field-specific, evidence-based advice. Deterministic recognition — no model required.',
    params: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        context: { type: 'string', description: 'What the field is for — e.g. "cron schedule field", sharpens mismatch advice' },
      },
      required: ['text'],
    },
    run: ({ text, context } = {}) => advise({ text: String(text ?? ''), context: String(context ?? '') }),
  });
}
