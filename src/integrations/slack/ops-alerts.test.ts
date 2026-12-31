import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { capturingLogger } from '../../shared/logger.testing.js';
import { createOpsAlerts, OpsAlert, OpsAlertLevel, slackText } from './ops-alerts.js';

const config = { token: 'xoxb-1234-5678-not-a-real-token', channel: 'C0123456789' };

const stuck: OpsAlert = {
  level: OpsAlertLevel.enum.warning,
  title: 'Job stuck',
  fields: { job: 'job_123', status: 'retrying' },
};

function reply(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** Slack over a fake fetch; `respond` may throw, as a network failure does. */
function slack(respond: () => Response) {
  const send = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => Promise.resolve(respond()));
  const { logger, lines } = capturingLogger('debug');
  return { alerts: createOpsAlerts(config, logger, send), send, lines };
}

/** The rejection, after checking the token is nowhere in it or its cause. */
async function failure(promise: Promise<void>): Promise<Error> {
  const error: unknown = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(error instanceof Error)) throw new Error('expected the alert to be rejected');
  expect(inspect(error, { depth: 10 })).not.toContain(config.token);
  return error;
}

describe('OpsAlert', () => {
  it('takes a level, a trimmed title and optional fields', () => {
    expect(OpsAlert.parse({ level: OpsAlertLevel.enum.error, title: '  Job failed ' })).toEqual({
      level: OpsAlertLevel.enum.error,
      title: 'Job failed',
    });
    const withFields = { level: OpsAlertLevel.enum.info, title: 'Done', fields: { job: 'job_1' } };
    expect(OpsAlert.parse(withFields)).toEqual(withFields);
  });

  it.each([
    ['a blank title', { level: OpsAlertLevel.enum.info, title: '   ' }],
    ['an unknown level', { level: 'page', title: 'x' }],
    ['an unknown key', { level: OpsAlertLevel.enum.info, title: 'x', channel: 'C123' }],
    [
      'a field that is not text',
      { level: OpsAlertLevel.enum.info, title: 'x', fields: { count: 2 } },
    ],
    [
      'a title longer than one line can hold',
      { level: OpsAlertLevel.enum.info, title: 'x'.repeat(201) },
    ],
  ])('refuses %s', (_, alert) => {
    expect(OpsAlert.safeParse(alert).success).toBe(false);
  });
});

describe('slackText', () => {
  it('leads with the level and the title, then one line per field in order', () => {
    expect(slackText(stuck)).toBe(
      [':warning: *Job stuck*', '• *job:* job_123', '• *status:* retrying'].join('\n'),
    );
  });

  it.each([
    [OpsAlertLevel.enum.info, ':information_source:'],
    [OpsAlertLevel.enum.warning, ':warning:'],
    [OpsAlertLevel.enum.error, ':rotating_light:'],
  ] as const)('marks %s alerts with %s', (level, emoji) => {
    expect(slackText({ level, title: 'Hello' })).toBe(`${emoji} *Hello*`);
  });

  it('escapes the characters Slack treats as markup, so text cannot ping or link', () => {
    expect(
      slackText({
        level: OpsAlertLevel.enum.error,
        title: '<!channel> & co',
        fields: { 'a<b': '<https://x|y>' },
      }),
    ).toBe(':rotating_light: *&lt;!channel&gt; &amp; co*\n• *a&lt;b:* &lt;https://x|y&gt;');
  });
});

describe('createOpsAlerts without Slack (development)', () => {
  it('writes the alert to the log at warn, fields included', async () => {
    const { logger, lines } = capturingLogger();
    await createOpsAlerts(null, logger).notify(stuck);
    expect(lines).toMatchObject([{ level: 40, msg: 'ops alert: Job stuck', alert: stuck }]);
  });
});

describe('createOpsAlerts with Slack', () => {
  it('posts one JSON message to the configured channel, with a timeout', async () => {
    const { alerts, send } = slack(() => reply({ ok: true, ts: '1.2' }));
    await alerts.notify(stuck);

    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe('https://slack.com/api/chat.postMessage');
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.headers).toEqual({
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json; charset=utf-8',
    });
    const body = z
      .strictObject({ channel: z.string(), text: z.string() })
      .parse(JSON.parse(z.string().parse(init?.body)));
    expect(body).toEqual({ channel: config.channel, text: slackText(stuck) });
  });

  it('rejects with Slack’s error code when Slack answers ok: false, the answer as its cause', async () => {
    const { alerts, send } = slack(() => reply({ ok: false, error: 'channel_not_found' }));
    const error = await failure(alerts.notify(stuck));
    expect(error.message).toBe('Slack chat.postMessage failed: channel_not_found');
    expect(error.cause).toEqual({ ok: false, error: 'channel_not_found' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ok: false without a code', () => reply({ ok: false }), 'unknown_error'],
    ['an answer that is not Slack’s', () => reply({ hello: 'world' }), 'invalid_response'],
    [
      'an answer that is not JSON',
      () => new Response('<html>bad gateway</html>', { status: 200 }),
      'invalid_response',
    ],
    ['an HTTP error', () => reply({ ok: false, error: 'internal_error' }, 500), 'http_500'],
    [
      'rate limiting',
      () => reply({ ok: false, error: 'ratelimited' }, 429, { 'Retry-After': '30' }),
      'ratelimited',
    ],
    [
      'a network error',
      () => {
        throw new TypeError('fetch failed');
      },
      'request_error',
    ],
    [
      'the timeout',
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
      'timeout',
    ],
  ])('rejects on %s after one attempt: the caller owns retries', async (_, respond, code) => {
    const { alerts, send, lines } = slack(respond);
    const error = await failure(alerts.notify(stuck));
    expect(error.message).toBe(`Slack chat.postMessage failed: ${code}`);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(lines)).not.toContain(config.token);
  });
});
