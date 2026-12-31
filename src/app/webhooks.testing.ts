/** An in-memory WebhookEventRepo for app tests: one row per (source, event id). */
import type { HandledWebhookEvent, WebhookEventRepo } from './webhooks.js';

const key = (source: string, eventId: string) => `${source}:${eventId}`;

export function fakeWebhookEventRepo(): {
  repo: WebhookEventRepo;
  rows: Map<string, HandledWebhookEvent>;
} {
  const rows = new Map<string, HandledWebhookEvent>();
  const repo: WebhookEventRepo = {
    isRecorded: async (source, eventId) => Promise.resolve(rows.has(key(source, eventId))),
    record: async (event) => {
      const k = key(event.source, event.eventId);
      if (!rows.has(k)) rows.set(k, event);
      return Promise.resolve();
    },
  };
  return { repo, rows };
}
