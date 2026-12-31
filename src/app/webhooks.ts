/**
 * The webhook inbox: events Hookdeck forwards from third-party services,
 * verified, deduplicated and handed to their source's handler. There is no
 * queue: each delivery is handled inside its request.
 *
 * 1. Hookdeck's signature must match the raw body, or nothing is read.
 * 2. The source must have a handler, and the body must parse as its event.
 * 3. An event already recorded (same source and event id) is acknowledged
 *    and nothing else happens: Hookdeck and the sources deliver at least once.
 * 4. The handler runs. Only when it succeeds is the event recorded. When it
 *    fails nothing is recorded and the failure propagates (a 500), so
 *    Hookdeck retries and the next delivery handles it again.
 *
 * So a handler runs at least once per event and may run more than once — on
 * a retry after it failed part way, or when two deliveries of one event race
 * — and must be idempotent.
 */
import { z } from 'zod';
import { verifyHookdeckSignature } from '../integrations/hookdeck/signature.js';
import { type Clock, msToIso } from '../shared/clock.js';
import type { Logger } from '../shared/logger.js';
import { WebhookSource } from '../shared/webhooks.js';

/** Hookdeck's signature headers did not match the body, or were missing. */
export class InvalidWebhookSignatureError extends Error {
  constructor() {
    super('The webhook signature is missing or does not match.');
    this.name = 'InvalidWebhookSignatureError';
  }
}

/** No source of that name has a handler. */
export class UnknownWebhookSourceError extends Error {
  constructor() {
    super('No webhook source of that name.');
    this.name = 'UnknownWebhookSourceError';
  }
}

/** The body is not JSON, or not an event of its source. */
export class InvalidWebhookPayloadError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'InvalidWebhookPayloadError';
  }
}

/** No Hookdeck signing secret is configured, so no delivery can be verified. */
export class WebhooksUnavailableError extends Error {
  constructor() {
    super('Webhooks are not configured.');
    this.name = 'WebhooksUnavailableError';
  }
}

/** A handled event, as the inbox records it. */
export interface HandledWebhookEvent {
  readonly source: WebhookSource;
  /** The source's own id for the event: the dedupe key within the source. */
  readonly eventId: string;
  readonly payload: unknown;
  /** When it was handled. */
  readonly createdAt: string;
}

/** The persistence port, implemented by infra/db/webhook-event-repo.ts. */
export interface WebhookEventRepo {
  isRecorded(source: WebhookSource, eventId: string): Promise<boolean>;
  /** Records a handled event; recording the same (source, event id) again changes nothing. */
  record(event: HandledWebhookEvent): Promise<void>;
}

/** What a source plugs in: reading its event from a verified body, and acting on it. */
export interface WebhookHandler {
  /** The event's id and its action, or undefined when the body is not this source's event. */
  read(
    payload: unknown,
  ): { readonly eventId: string; readonly act: () => Promise<void> } | undefined;
}

/**
 * A source's handler from the schema of its events, where its event id is,
 * and what to do with one. `handle` runs at least once per event (see above).
 */
export function webhookHandler<S extends z.ZodType>(spec: {
  readonly event: S;
  readonly eventId: (event: z.output<S>) => string;
  readonly handle: (event: z.output<S>) => Promise<void>;
}): WebhookHandler {
  return {
    read(payload) {
      const parsed = spec.event.safeParse(payload);
      if (!parsed.success) return undefined;
      const event = parsed.data;
      return { eventId: spec.eventId(event), act: async () => spec.handle(event) };
    },
  };
}

/** One request as Hookdeck forwarded it: the raw body and its signature headers. */
export interface WebhookDelivery {
  readonly rawBody: Uint8Array;
  readonly signature?: string | undefined;
  readonly signature2?: string | undefined;
}

export const WebhookOutcome = z.enum(['processed', 'duplicate']);
export type WebhookOutcome = z.infer<typeof WebhookOutcome>;

export interface WebhookReceiver {
  /** `source` is the route's, unchecked: an unknown one is refused after the signature. */
  receive(source: string, delivery: WebhookDelivery): Promise<WebhookOutcome>;
}

export interface WebhookDeps {
  readonly signingSecret: string;
  readonly repo: WebhookEventRepo;
  /** One handler per source: adding a source to WebhookSource fails to compile until it has one. */
  readonly handlers: Readonly<Record<WebhookSource, WebhookHandler>>;
  readonly clock: Clock;
  readonly logger: Logger;
}

function parseJson(rawBody: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(rawBody).toString('utf8'));
  } catch {
    throw new InvalidWebhookPayloadError('The webhook body is not JSON.');
  }
}

export function createWebhookReceiver(deps: WebhookDeps): WebhookReceiver {
  const { repo, handlers, clock, logger } = deps;
  return {
    async receive(name, { rawBody, signature, signature2 }) {
      if (!verifyHookdeckSignature(deps.signingSecret, rawBody, { signature, signature2 })) {
        throw new InvalidWebhookSignatureError();
      }
      const source = WebhookSource.safeParse(name);
      if (!source.success) throw new UnknownWebhookSourceError();
      const payload = parseJson(rawBody);
      const event = handlers[source.data].read(payload);
      if (event === undefined) {
        throw new InvalidWebhookPayloadError(`The body is not a ${source.data} event.`);
      }
      const context = { source: source.data, eventId: event.eventId };

      if (await repo.isRecorded(source.data, event.eventId)) {
        logger.info(context, 'webhook event already handled');
        return WebhookOutcome.enum.duplicate;
      }
      try {
        await event.act();
      } catch (err) {
        logger.error({ ...context, err }, 'webhook handler failed');
        throw err;
      }
      await repo.record({
        source: source.data,
        eventId: event.eventId,
        payload,
        createdAt: msToIso(clock.nowMs()),
      });
      logger.info(context, 'webhook event handled');
      return WebhookOutcome.enum.processed;
    },
  };
}
