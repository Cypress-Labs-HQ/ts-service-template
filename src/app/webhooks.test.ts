import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { capturingLogger } from '../shared/logger.testing.js';
import { WebhookSource } from '../shared/webhooks.js';
import {
  createWebhookReceiver,
  InvalidWebhookPayloadError,
  InvalidWebhookSignatureError,
  UnknownWebhookSourceError,
  webhookHandler,
  WebhookOutcome,
} from './webhooks.js';
import { fakeWebhookEventRepo } from './webhooks.testing.js';

const SECRET = 'hookdeck-signing-secret-for-tests';
const NOW_MS = Date.UTC(2026, 0, 2);
const source = WebhookSource.enum.example;

const sign = (body: Uint8Array, secret = SECRET) =>
  createHmac('sha256', secret).update(body).digest('base64');

/** A delivery as Hookdeck forwards it: the raw bytes and their signature. */
function delivery(payload: unknown, signature?: string) {
  const rawBody = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  return { rawBody, signature: signature ?? sign(rawBody) };
}

function setup(handle = vi.fn(async () => Promise.resolve())) {
  const { repo, rows } = fakeWebhookEventRepo();
  const { logger, lines } = capturingLogger();
  const receiver = createWebhookReceiver({
    signingSecret: SECRET,
    repo,
    handlers: {
      example: webhookHandler({
        event: z.object({ id: z.string(), type: z.string() }),
        eventId: (event) => event.id,
        handle,
      }),
    },
    clock: { nowMs: () => NOW_MS },
    logger,
  });
  return { receiver, rows, handle, lines };
}

const event = { id: 'evt_1', type: 'thing.created' };

describe('createWebhookReceiver', () => {
  it('verifies, hands the parsed event to its source’s handler, then records it', async () => {
    const { receiver, rows, handle } = setup();
    await expect(receiver.receive(source, delivery(event))).resolves.toBe(
      WebhookOutcome.enum.processed,
    );
    expect(handle).toHaveBeenCalledExactlyOnceWith(event);
    expect([...rows.values()]).toEqual([
      { source, eventId: 'evt_1', payload: event, createdAt: '2026-01-02T00:00:00.000Z' },
    ]);
  });

  it('accepts the rotated secret’s signature in the second header', async () => {
    const { receiver, handle } = setup();
    const { rawBody } = delivery(event);
    await receiver.receive(source, {
      rawBody,
      signature: sign(rawBody, 'the-old-secret'),
      signature2: sign(rawBody),
    });
    expect(handle).toHaveBeenCalledOnce();
  });

  it.each([
    ['a signature made with another secret', sign(Buffer.from(JSON.stringify(event)), 'nope')],
    ['a missing signature', ''],
  ])('refuses %s before reading anything', async (_, signature) => {
    const { receiver, rows, handle } = setup();
    const unsigned = { rawBody: Buffer.from(JSON.stringify(event)), signature };
    await expect(receiver.receive(source, unsigned)).rejects.toBeInstanceOf(
      InvalidWebhookSignatureError,
    );
    await expect(receiver.receive('nowhere', unsigned)).rejects.toBeInstanceOf(
      InvalidWebhookSignatureError,
    );
    expect(handle).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it('refuses a source with no handler, even when signed', async () => {
    const { receiver } = setup();
    await expect(receiver.receive('nowhere', delivery(event))).rejects.toBeInstanceOf(
      UnknownWebhookSourceError,
    );
  });

  it.each([
    ['a body that is not JSON', 'not json'],
    ['JSON that is not the source’s event', { hello: 'world' }],
  ])('refuses %s, storing nothing', async (_, payload) => {
    const { receiver, rows, handle } = setup();
    await expect(receiver.receive(source, delivery(payload))).rejects.toBeInstanceOf(
      InvalidWebhookPayloadError,
    );
    expect(handle).not.toHaveBeenCalled();
    expect(rows.size).toBe(0);
  });

  it('acknowledges a repeat delivery of a handled event and does nothing', async () => {
    const { receiver, rows, handle, lines } = setup();
    await receiver.receive(source, delivery(event));
    await expect(receiver.receive(source, delivery(event))).resolves.toBe(
      WebhookOutcome.enum.duplicate,
    );
    expect(handle).toHaveBeenCalledOnce();
    expect(rows.size).toBe(1);
    expect(lines.at(-1)).toMatchObject({ msg: 'webhook event already handled', eventId: 'evt_1' });
  });

  it('records nothing when the handler fails, so the retry handles it again', async () => {
    const failure = new Error('downstream is down');
    const handle = vi.fn<() => Promise<void>>().mockRejectedValueOnce(failure);
    const { receiver, rows, lines } = setup(handle);

    await expect(receiver.receive(source, delivery(event))).rejects.toBe(failure);
    expect(rows.size).toBe(0);
    expect(lines).toMatchObject([
      { level: 50, msg: 'webhook handler failed', source, eventId: 'evt_1' },
    ]);

    await expect(receiver.receive(source, delivery(event))).resolves.toBe(
      WebhookOutcome.enum.processed,
    );
    expect(handle).toHaveBeenCalledTimes(2);
    expect(rows.size).toBe(1);
  });
});
