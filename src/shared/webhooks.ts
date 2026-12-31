/**
 * The services whose webhooks reach us through Hookdeck: one
 * `POST /webhooks/<source>` route, one handler and one `webhook_source` enum
 * value each. It lives in shared/ so app/, infra/ and the schema can all name
 * it. Adding a source: append it here, run `npm run db:generate` (it is a
 * Postgres enum), and give it a handler in src/api/index.ts — the handler
 * table's type refuses to compile until you do.
 *
 * `example` is a placeholder to copy and then delete, with
 * src/app/example-webhook.ts and its line in src/api/index.ts.
 */
import { z } from 'zod';

export const WebhookSource = z.enum(['example']);
export type WebhookSource = z.infer<typeof WebhookSource>;
