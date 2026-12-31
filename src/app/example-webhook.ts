/**
 * The `example` webhook source: a placeholder showing how a source plugs into
 * the inbox (app/webhooks.ts). Copy it for a real source — its event schema
 * (only the fields you use; keep it loose so new fields don't fail parsing),
 * where its event id is, and what to do — then delete this file, its test,
 * `example` in shared/webhooks.ts and its line in src/api/index.ts.
 */
import { z } from 'zod';
import type { Logger } from '../shared/logger.js';
import { webhookHandler, type WebhookHandler } from './webhooks.js';

const ExampleEvent = z.looseObject({ id: z.string().min(1), type: z.string().min(1) });

export function exampleWebhook(logger: Logger): WebhookHandler {
  return webhookHandler({
    event: ExampleEvent,
    eventId: (event) => event.id,
    handle: async (event) => {
      logger.info({ eventId: event.id, type: event.type }, 'example webhook event');
      return Promise.resolve();
    },
  });
}
