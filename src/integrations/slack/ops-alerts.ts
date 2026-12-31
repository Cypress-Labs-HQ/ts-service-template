/**
 * Ops alerts: messages for the people running the service, never for its
 * users. With a bot token they are posted with Slack's `chat.postMessage`;
 * without one (development) they are written to the log.
 *
 * A plain `fetch` client, not Slack's SDK: one JSON POST needs no dependency,
 * and the SDK's own retries and environment reads would have to be turned off.
 * One attempt per alert, a rate-limited call included, because the caller
 * owns retries and `chat.postMessage` is not idempotent. Every failure
 * rejects with an error whose message ends in a code: Slack's own error, or
 * `http_<status>`, `ratelimited`, `request_error`, `timeout`,
 * `invalid_response`. Errors are built from the response, never the request,
 * so the token is in neither the message nor the cause.
 */
import { z } from 'zod';
import type { SlackConfig } from '../../shared/config.js';
import type { Logger } from '../../shared/logger.js';

export const OpsAlertLevel = z.enum(['info', 'warning', 'error']);
export type OpsAlertLevel = z.infer<typeof OpsAlertLevel>;

export const OpsAlert = z.strictObject({
  level: OpsAlertLevel,
  /** One short line saying what happened. */
  title: z.string().trim().min(1).max(200),
  /** Key–value facts, e.g. `{ job: 'job_…', status: 'failed' }`, shown in order. */
  fields: z.record(z.string().min(1).max(50), z.string().max(500)).optional(),
});
export type OpsAlert = z.infer<typeof OpsAlert>;

export interface OpsAlerts {
  /** Resolves once the alert is delivered; rejects when it is not. */
  notify(alert: OpsAlert): Promise<void>;
}

const POST_MESSAGE_URL = 'https://slack.com/api/chat.postMessage';
const TIMEOUT_MS = 10_000;

const EMOJI = {
  info: ':information_source:',
  warning: ':warning:',
  error: ':rotating_light:',
} satisfies Record<OpsAlertLevel, string>;

/** Slack reads `&`, `<` and `>` as markup (mentions, links); everything else is text. */
const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The message: level and title in bold, then one line per field. */
export function slackText(alert: OpsAlert): string {
  const fields = Object.entries(alert.fields ?? {}).map(
    ([key, value]) => `• *${escape(key)}:* ${escape(value)}`,
  );
  return [`${EMOJI[alert.level]} *${escape(alert.title)}*`, ...fields].join('\n');
}

/** Slack's Web API answer: `ok`, and on failure an error code. */
const SlackReply = z.looseObject({ ok: z.boolean(), error: z.string().optional() });

/** `AbortSignal.timeout` rejects with a DOMException named TimeoutError. */
const TimedOut = z.object({ name: z.literal('TimeoutError') });

const failed = (code: string, cause?: unknown) =>
  new Error(`Slack chat.postMessage failed: ${code}`, { cause });

function slackOpsAlerts(
  { token, channel }: SlackConfig,
  fetch: typeof globalThis.fetch,
): OpsAlerts {
  return {
    async notify(alert) {
      let response: Response;
      try {
        response = await fetch(POST_MESSAGE_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({ channel, text: slackText(alert) }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        throw failed(TimedOut.safeParse(error).success ? 'timeout' : 'request_error', error);
      }
      if (response.status === 429) throw failed('ratelimited');
      if (!response.ok) throw failed(`http_${String(response.status)}`);
      const reply = SlackReply.safeParse(await response.json().catch(() => undefined));
      if (!reply.success) throw failed('invalid_response');
      if (!reply.data.ok) throw failed(reply.data.error ?? 'unknown_error', reply.data);
    },
  };
}

function logOpsAlerts(logger: Logger): OpsAlerts {
  return {
    async notify(alert) {
      logger.warn({ alert }, `ops alert: ${alert.title}`);
      return Promise.resolve();
    },
  };
}

/** Slack when a bot token is configured, otherwise the log. `fetch` is for tests. */
export function createOpsAlerts(
  config: SlackConfig | null,
  logger: Logger,
  fetch: typeof globalThis.fetch = globalThis.fetch,
): OpsAlerts {
  return config === null ? logOpsAlerts(logger) : slackOpsAlerts(config, fetch);
}
