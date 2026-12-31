/** The WebhookEventRepo port implementation: the only place webhook inbox SQL lives. */
import { and, eq } from 'drizzle-orm';
import type { WebhookEventRepo } from '../../app/webhooks.js';
import { webhookEvent } from './schema.js';
import type { Db } from './task-repo.js';

export function createWebhookEventRepo(db: Db): WebhookEventRepo {
  return {
    async isRecorded(source, eventId) {
      const rows = await db
        .select({ id: webhookEvent.id })
        .from(webhookEvent)
        .where(and(eq(webhookEvent.source, source), eq(webhookEvent.eventId, eventId)))
        .limit(1);
      return rows.length > 0;
    },

    async record(event) {
      await db
        .insert(webhookEvent)
        .values(event)
        .onConflictDoNothing({ target: [webhookEvent.source, webhookEvent.eventId] });
    },
  };
}
