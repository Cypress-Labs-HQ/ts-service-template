/**
 * POST /webhooks/:source end to end: a signed delivery through the real app,
 * the real receiver and the webhook_event table on PGlite. The source's
 * handler is a test double, so each case can make it succeed or fail.
 */
import { createHmac } from 'node:crypto';
import supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createWebhookReceiver, webhookHandler } from '../../app/webhooks.js';
import { createLogger } from '../../shared/logger.js';
import { WebhookSource } from '../../shared/webhooks.js';
import { insertWebhookEvent } from '../db/factories.testing.js';
import { createMigratedTestDb, type TestDb } from '../db/pglite.testing.js';
import { webhookEvent } from '../db/schema.js';
import { createWebhookEventRepo } from '../db/webhook-event-repo.js';
import { buildApp } from './app.js';

const SECRET = 'hookdeck-signing-secret-for-tests';
const PATH = `/webhooks/${WebhookSource.enum.example}`;
const logger = createLogger({ level: 'silent', job: 'test' });

let testDb: TestDb;
beforeAll(async () => {
  testDb = await createMigratedTestDb();
});
beforeEach(async () => {
  await testDb.db.delete(webhookEvent);
});
afterAll(async () => {
  await testDb.close();
});

const sign = (body: string | Buffer, secret = SECRET) =>
  createHmac('sha256', secret).update(body).digest('base64');

function server(
  handle = vi.fn<(event: { id: string }) => Promise<void>>(async () => Promise.resolve()),
  configured = true,
) {
  const webhooks = configured
    ? createWebhookReceiver({
        signingSecret: SECRET,
        repo: createWebhookEventRepo(testDb.db),
        handlers: {
          example: webhookHandler({
            event: z.object({ id: z.string() }),
            eventId: (event) => event.id,
            handle,
          }),
        },
        clock: { nowMs: () => 0 },
        logger,
      })
    : null;
  const app = buildApp({
    agent: null,
    auth: {
      getUser: async () => Promise.resolve(null),
      handle: (_req, res) => {
        res.sendStatus(204);
      },
    },
    tasksFor: () => {
      throw new Error('tasks are not part of these tests');
    },
    webhooks,
    logger,
  });
  return { http: supertest(app), handle };
}

const body = JSON.stringify({ id: 'evt_1', type: 'thing.created' });
const post = (http: supertest.Agent, path = PATH, raw = body, signature = sign(raw)) =>
  http
    .post(path)
    .set('Content-Type', 'application/json')
    .set('x-hookdeck-signature', signature)
    .send(raw);

describe('POST /webhooks/:source', () => {
  it('handles a validly signed event once and records it: 200', async () => {
    const { http, handle } = server();
    await post(http).expect(200, { received: true });
    expect(handle).toHaveBeenCalledExactlyOnceWith({ id: 'evt_1' });
    expect(await testDb.db.select().from(webhookEvent)).toMatchObject([
      { source: WebhookSource.enum.example, eventId: 'evt_1' },
    ]);
  });

  it('verifies the exact bytes, whatever the content type says', async () => {
    const { http, handle } = server();
    // Not canonical JSON: re-serialising it would change the signed bytes.
    const spaced = '{ "id" : "evt_2" }';
    await http
      .post(PATH)
      .set('Content-Type', 'text/plain')
      .set('x-hookdeck-signature', sign(spaced))
      .send(spaced)
      .expect(200);
    expect(handle).toHaveBeenCalledOnce();
  });

  it('accepts the second signature header while a rotated secret is active', async () => {
    const { http } = server();
    await http
      .post(PATH)
      .set('Content-Type', 'application/json')
      .set('x-hookdeck-signature', sign(body, 'the-old-secret'))
      .set('x-hookdeck-signature-2', sign(body))
      .send(body)
      .expect(200);
  });

  it('refuses an invalid signature: 401, nothing handled or stored', async () => {
    const { http, handle } = server();
    await post(http, PATH, body, sign(body, 'not-the-secret')).expect(401, {
      error: 'invalid_signature',
    });
    expect(handle).not.toHaveBeenCalled();
    expect(await testDb.db.select().from(webhookEvent)).toEqual([]);
  });

  it('refuses a missing signature, and an empty body: 401', async () => {
    const { http, handle } = server();
    await http
      .post(PATH)
      .set('Content-Type', 'application/json')
      .send(body)
      .expect(401, { error: 'invalid_signature' });
    await http.post(PATH).expect(401, { error: 'invalid_signature' });
    expect(handle).not.toHaveBeenCalled();
  });

  it('acknowledges a duplicate delivery and does nothing: 200', async () => {
    await insertWebhookEvent(testDb.db, { eventId: 'evt_1' });
    const { http, handle } = server();
    await post(http).expect(200, { received: true });
    expect(handle).not.toHaveBeenCalled();
    expect(await testDb.db.select().from(webhookEvent)).toHaveLength(1);
  });

  it('answers 500 when the handler fails, recording nothing, so Hookdeck retries', async () => {
    const handle = vi
      .fn<(event: { id: string }) => Promise<void>>()
      .mockRejectedValueOnce(new Error('downstream is down'));
    const { http } = server(handle);
    await post(http).expect(500, { error: 'internal' });
    expect(await testDb.db.select().from(webhookEvent)).toEqual([]);
    // Hookdeck's retry is handled.
    await post(http).expect(200);
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it('answers 404 for a source with no handler', async () => {
    const { http } = server();
    await post(http, '/webhooks/nowhere').expect(404, { error: 'unknown_webhook_source' });
  });

  it('answers 400 for a signed body that is not the source’s event', async () => {
    const { http } = server();
    await post(http, PATH, 'not json').expect(400, {
      error: 'invalid_webhook_payload',
      message: 'The webhook body is not JSON.',
    });
    await post(http, PATH, '{"type":"no id"}').expect(400);
  });

  it('answers 413 for a body over 1 MiB', async () => {
    const { http } = server();
    const big = JSON.stringify({ id: 'evt_big', pad: 'x'.repeat(1024 * 1024) });
    await post(http, PATH, big).expect(413, { error: 'payload_too_large' });
  });

  it('answers 503 when no signing secret is configured, so Hookdeck retries later', async () => {
    const { http } = server(undefined, false);
    await post(http).expect(503, { error: 'webhooks_unavailable' });
  });

  it('leaves JSON parsing on for every other route', async () => {
    const { http } = server();
    await http
      .post('/trpc/tasks.create')
      .set('Content-Type', 'application/json')
      .send('{bad')
      .expect(400, { error: 'malformed_json' });
  });
});
