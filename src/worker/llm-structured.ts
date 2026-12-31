/**
 * Asks the configured OpenRouter model one question and logs its checked,
 * structured answer: a smoke test of the key, the model and structured
 * outputs (`npm run llm:structured -- "Is the sea salty?"`, or in the image
 * `node dist/worker/llm-structured.js "…"`). Without OPENROUTER_API_KEY it
 * says so and exits 1. Coverage-excluded wiring shell.
 */
import { z } from 'zod';
import { createOpenRouterModel } from '../integrations/openrouter/structured-model.js';
import { loadOptionalLlmConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

const Answer = z.strictObject({
  answer: z.string().min(1).max(500),
  confidence: z.int().min(1).max(5),
});

const logger = createLogger({ job: 'llm-structured', level: 'info' });
const config = loadOptionalLlmConfig();
if (config === null) {
  logger.error('OPENROUTER_API_KEY is not set: there is no model to ask');
  process.exitCode = 1;
} else {
  const answer = await createOpenRouterModel({ config, logger }).generate({
    name: 'smoke_test',
    system: 'Answer in one or two sentences. Rate your confidence from 1 (a guess) to 5 (certain).',
    content: [
      { type: 'text', text: z.string().trim().min(1).parse(process.argv.slice(2).join(' ')) },
    ],
    schema: Answer,
  });
  logger.info({ answer }, 'structured answer');
}
