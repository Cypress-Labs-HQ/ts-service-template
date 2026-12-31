/**
 * POST /webhooks/:source — events Hookdeck forwards (app/webhooks.ts). The
 * body is read raw, before any JSON parser, because Hookdeck signs the exact
 * bytes.
 *
 * 200 handled, or a redelivery of an event already handled; 400 not JSON or
 * not the source's event; 401 bad or missing signature; 404 no such source;
 * 413 body over 1 MiB; 500 the handler failed; 503 no signing secret set.
 * Hookdeck retries anything but a 2xx.
 */
import express, { type RequestHandler, type Router } from 'express';
import { z } from 'zod';
import { WebhooksUnavailableError, type WebhookReceiver } from '../../app/webhooks.js';
import { send } from './contract.js';

const WebhookAckWire = z.strictObject({ received: z.literal(true) });

/** Every content type, so a missing or odd header cannot skip the signature check. */
const rawBody = express.raw({ type: () => true, limit: '1mb' });
/** body-parser leaves the body unset when the request declares none: that is zero bytes. */
const RawBody = z.instanceof(Buffer).catch(Buffer.alloc(0));

/** Express 5 forwards a rejected handler to the error handler (contract.ts maps it). */
function receive(receiver: WebhookReceiver | null): RequestHandler<{ source: string }> {
  return async (req, res) => {
    if (receiver === null) throw new WebhooksUnavailableError();
    await receiver.receive(req.params.source, {
      rawBody: RawBody.parse(req.body),
      signature: req.get('x-hookdeck-signature'),
      signature2: req.get('x-hookdeck-signature-2'),
    });
    send(res, 200, WebhookAckWire, { received: true });
  };
}

export function webhookRoutes(receiver: WebhookReceiver | null): Router {
  const router = express.Router();
  router.post('/webhooks/:source', rawBody, receive(receiver));
  return router;
}
