import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { capturingLogger } from '../shared/logger.testing.js';
import { WebhookSource } from '../shared/webhooks.js';
import { exampleWebhook } from './example-webhook.js';
import { createWebhookReceiver, InvalidWebhookPayloadError } from './webhooks.js';
import { fakeWebhookEventRepo } from './webhooks.testing.js';

const SECRET = 'hookdeck-signing-secret-for-tests';

function receive(payload: unknown) {
  const { logger, lines } = capturingLogger();
  const receiver = createWebhookReceiver({
    signingSecret: SECRET,
    repo: fakeWebhookEventRepo().repo,
    handlers: { example: exampleWebhook(logger) },
    clock: { nowMs: () => 0 },
    logger,
  });
  const rawBody = Buffer.from(JSON.stringify(payload));
  const signature = createHmac('sha256', SECRET).update(rawBody).digest('base64');
  return { result: receiver.receive(WebhookSource.enum.example, { rawBody, signature }), lines };
}

describe('exampleWebhook', () => {
  it('keys on the event’s id and logs its type', async () => {
    const { result, lines } = receive({ id: 'evt_1', type: 'thing.created', extra: true });
    await result;
    expect(lines[0]).toMatchObject({
      msg: 'example webhook event',
      eventId: 'evt_1',
      type: 'thing.created',
    });
  });

  it('refuses a body without an id', async () => {
    await expect(receive({ type: 'thing.created' }).result).rejects.toBeInstanceOf(
      InvalidWebhookPayloadError,
    );
  });
});
