import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isoToMs } from '../../shared/clock.js';
import { WebhookSource } from '../../shared/webhooks.js';
import { insertWebhookEvent } from './factories.testing.js';
import { createMigratedTestDb, type TestDb } from './pglite.testing.js';
import { webhookEvent } from './schema.js';
import { requireRow } from './task-repo.js';
import { createWebhookEventRepo } from './webhook-event-repo.js';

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

const source = WebhookSource.enum.example;
const handled = {
  source,
  eventId: 'evt_1',
  payload: { id: 'evt_1', nested: { ok: true } },
  createdAt: '2026-01-02T00:00:00.000Z',
};

describe('createWebhookEventRepo', () => {
  it('knows an event only once it is recorded, by source and event id', async () => {
    const repo = createWebhookEventRepo(testDb.db);
    expect(await repo.isRecorded(source, 'evt_1')).toBe(false);
    await insertWebhookEvent(testDb.db, { eventId: 'evt_1' });
    expect(await repo.isRecorded(source, 'evt_1')).toBe(true);
    expect(await repo.isRecorded(source, 'evt_2')).toBe(false);
  });

  it('records the event with its payload and a whe_ id', async () => {
    await createWebhookEventRepo(testDb.db).record(handled);
    const { id, createdAt, ...stored } = requireRow(await testDb.db.select().from(webhookEvent));
    expect(id).toMatch(/^whe_[0-9a-f-]{36}$/);
    expect(stored).toEqual({ source, eventId: 'evt_1', payload: handled.payload });
    expect(isoToMs(createdAt)).toBe(isoToMs(handled.createdAt));
  });

  it('keeps the first record when the same event is recorded again', async () => {
    const repo = createWebhookEventRepo(testDb.db);
    await repo.record(handled);
    await repo.record({ ...handled, payload: { second: true } });
    const rows = await testDb.db.select().from(webhookEvent);
    expect(rows.map((row) => row.payload)).toEqual([handled.payload]);
  });
});
