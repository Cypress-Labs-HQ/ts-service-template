/**
 * Sends one info ops alert whose title is the arguments: a smoke test of the
 * Slack wiring (`npm run ops:alert -- "hello"`, or in the image
 * `node dist/worker/ops-alert.js "hello"`). Without SLACK_BOT_TOKEN the alert
 * is written to this command's log. Coverage-excluded wiring shell.
 */
import { createOpsAlerts, OpsAlert, OpsAlertLevel } from '../integrations/slack/ops-alerts.js';
import { loadSlackConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

const logger = createLogger({ job: 'ops-alert', level: 'info' });
const alert = OpsAlert.parse({
  level: OpsAlertLevel.enum.info,
  title: process.argv.slice(2).join(' '),
});
await createOpsAlerts(loadSlackConfig(), logger).notify(alert);
logger.info('ops alert sent');
