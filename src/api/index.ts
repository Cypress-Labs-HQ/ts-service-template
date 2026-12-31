import { exampleWebhook } from '../app/example-webhook.js';
import { createTaskService } from '../app/task-service.js';
import { createWebhookReceiver } from '../app/webhooks.js';
import { createAgentRuntimeFromConfig } from '../infra/agent/index.js';
import { createAgentStore } from '../infra/db/agent-store.js';
import { createAuth } from '../infra/db/auth.js';
/**
 * HTTP service entrypoint (`npm run api`). Coverage-excluded wiring shell
 * (vitest.config.ts): load config, construct dependencies, listen, shut down
 * gracefully. Every decision unit lives behind a tested seam — the HTTP
 * surface in infra/http/app.ts, the use-cases in app/task-service.ts, the SQL
 * in infra/db/task-repo.ts, the agent in infra/agent/agent.ts. Anything with
 * logic must be pulled OUT of this shell into a covered module.
 */
import { connectLiveDb } from '../infra/db/live-db.js';
import { createTaskRepo } from '../infra/db/task-repo.js';
import { createWebhookEventRepo } from '../infra/db/webhook-event-repo.js';
import { buildApp } from '../infra/http/app.js';
import { systemClock } from '../shared/clock.js';
import { loadApiConfig, loadHookdeckConfig, loadOptionalLlmConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

const config = loadApiConfig();
const logger = createLogger({ level: config.logLevel, job: 'api', pretty: config.logPretty });

const live = connectLiveDb({
  connectionString: config.databaseUrl,
  onError: (err) => {
    logger.error({ err }, 'pg pool error');
  },
});
const auth = createAuth(live.db, config.auth);
const tasksFor = (userId: string) =>
  createTaskService({ repo: createTaskRepo(live.db, userId), clock: systemClock });

// Off (route answers 503) until OPENROUTER_API_KEY is set.
const agent = createAgentRuntimeFromConfig(loadOptionalLlmConfig(), {
  storage: createAgentStore(live.pool),
  logger,
  tasksFor,
});

// Off (webhook routes answer 503, which Hookdeck retries) until
// HOOKDECK_SIGNING_SECRET is set. Each source in shared/webhooks.ts has one handler.
const hookdeck = loadHookdeckConfig();
if (hookdeck === null) logger.warn('HOOKDECK_SIGNING_SECRET is not set: webhooks answer 503');
const webhooks =
  hookdeck === null
    ? null
    : createWebhookReceiver({
        signingSecret: hookdeck.signingSecret,
        repo: createWebhookEventRepo(live.db),
        handlers: { example: exampleWebhook(logger) },
        clock: systemClock,
        logger,
      });

const server = buildApp({ tasksFor, auth, agent, webhooks, logger }).listen(config.port, () => {
  logger.info({ port: config.port }, 'api listening');
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  // Force-exit backstop: a wedged in-flight request must not pin the process
  // forever. unref() so this timer never keeps an otherwise-done process alive.
  const deadline = setTimeout(() => {
    logger.error('shutdown grace period elapsed; forcing exit');
    process.exit(1);
  }, config.shutdownGraceMs);
  deadline.unref();
  server.close(() => {
    live
      .close()
      .catch((err: unknown) => {
        logger.error({ err }, 'error closing db pool');
      })
      .finally(() => {
        clearTimeout(deadline);
        logger.info('shutdown complete');
      });
  });
}

process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
