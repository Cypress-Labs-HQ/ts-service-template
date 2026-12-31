/**
 * A StructuredModel over OpenRouter's chat completions API: one plain HTTPS
 * call per request, no agent framework (the agent in infra/agent/ is the
 * framework path; this is for one-shot calls whose answer is data). The
 * answer is constrained with a JSON schema generated from the request's Zod
 * schema, and checked against that Zod schema, bounds included, before it is
 * returned.
 *
 * Failures are typed. ModelRequestError: the call did not get an answer
 * (HTTP error, network, timeout); a retry may help. ModelResponseError: the
 * model answered, but not with what was asked; a retry is a new roll of the
 * dice. One attempt per call: the caller owns retries.
 *
 * Privacy: requests may carry private content. Nothing from a request or an
 * answer is logged or put in an error, only the call's name, model and
 * token usage.
 */
import { z } from 'zod';
import type { LlmConfig } from '../../shared/config.js';
import type { Logger } from '../../shared/logger.js';

export type ModelContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly jpeg: Uint8Array };

/**
 * One structured-output model call: the model must answer with JSON matching
 * `schema`, which the implementation checks. createOpenRouterModel below
 * implements it; app/ tests use in-memory fakes.
 */
export interface StructuredModel {
  /** The model id, worth recording next to what it produced. */
  readonly id: string;
  generate<T>(request: {
    /** Names the call in logs and errors, and the schema for the provider. */
    readonly name: string;
    readonly system: string;
    readonly content: readonly ModelContent[];
    readonly schema: z.ZodType<T>;
  }): Promise<T>;
}

/** The model answered, but not with what was asked. Nothing from that answer is kept. */
export class ModelResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelResponseError';
  }
}

export const ModelRequestFailure = z.enum(['http', 'network', 'timeout']);
export type ModelRequestFailure = z.infer<typeof ModelRequestFailure>;

/** The call got no answer: OpenRouter refused it, or it never arrived in time. */
export class ModelRequestError extends Error {
  constructor(
    message: string,
    readonly failure: ModelRequestFailure,
    /** The HTTP status for an `http` failure, otherwise null. */
    readonly status: number | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ModelRequestError';
  }
}

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
/** A ceiling on one answer's cost, well above any structured answer's size. */
const MAX_TOKENS = 16_000;
const TIMEOUT_MS = 180_000;

/**
 * Keywords structured outputs reject (numeric, string and array bounds) or do
 * not need. They are dropped from the schema the model sees; the Zod schema
 * still enforces them on the answer.
 */
const UNSUPPORTED = new Set([
  '$schema',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'format',
]);

function stripUnsupported(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripUnsupported);
  if (typeof schema !== 'object' || schema === null) return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !UNSUPPORTED.has(key))
      .map(([key, value]) => [key, stripUnsupported(value)]),
  );
}

/** The JSON schema sent as the response format for `schema`. */
export function responseSchema(schema: z.ZodType): unknown {
  return stripUnsupported(z.toJSONSchema(schema));
}

function toPart(part: ModelContent) {
  return part.type === 'text'
    ? { type: 'text', text: part.text }
    : {
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${Buffer.from(part.jpeg).toString('base64')}` },
      };
}

// OpenRouter's reply. Loose objects: the API adds fields over time.
const Completion = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable(),
        message: z.object({ content: z.string().nullable() }),
      }),
    )
    .min(1),
  usage: z.unknown().optional(),
});
const ErrorBody = z.object({ error: z.object({ message: z.string() }) });

/** `AbortSignal.timeout` rejects with a DOMException named TimeoutError. */
const TimedOut = z.object({ name: z.literal('TimeoutError') });

export interface OpenRouterOptions {
  readonly config: LlmConfig;
  readonly logger: Logger;
  /** The HTTP client; tests pass a fake, so no test reaches the network. */
  readonly fetch?: typeof fetch;
}

export function createOpenRouterModel({
  config,
  logger,
  fetch: send = fetch,
}: OpenRouterOptions): StructuredModel {
  return {
    id: config.model,
    async generate({ name, system, content, schema }) {
      const failed = (detail: string) => `OpenRouter ${name} call failed: ${detail}`;
      let response: Response;
      try {
        response = await send(ENDPOINT, {
          method: 'POST',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: config.model,
            max_tokens: MAX_TOKENS,
            // Route only to providers that honour the response format.
            provider: { require_parameters: true },
            response_format: {
              type: 'json_schema',
              json_schema: { name, strict: true, schema: responseSchema(schema) },
            },
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: content.map(toPart) },
            ],
          }),
        });
      } catch (error) {
        const failure = TimedOut.safeParse(error).success
          ? ModelRequestFailure.enum.timeout
          : ModelRequestFailure.enum.network;
        throw new ModelRequestError(failed(failure), failure, null, { cause: error });
      }
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const reason = ErrorBody.safeParse(body);
        throw new ModelRequestError(
          failed(
            `HTTP ${String(response.status)}` +
              (reason.success ? `: ${reason.data.error.message}` : ''),
          ),
          ModelRequestFailure.enum.http,
          response.status,
        );
      }
      const completion = Completion.safeParse(body);
      if (!completion.success) {
        throw new ModelResponseError(`OpenRouter ${name} reply is not a chat completion`);
      }
      logger.info({ call: name, model: config.model, usage: completion.data.usage }, 'model call');
      const [choice] = completion.data.choices;
      if (choice?.finish_reason !== 'stop' || choice.message.content === null) {
        throw new ModelResponseError(
          `OpenRouter ${name} answer did not finish (finish_reason ${String(choice?.finish_reason)})`,
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(choice.message.content);
      } catch {
        throw new ModelResponseError(`OpenRouter ${name} answer is not JSON`);
      }
      const answer = schema.safeParse(json);
      if (!answer.success) {
        // Issue paths and messages only; Zod leaves the input values out.
        throw new ModelResponseError(
          `OpenRouter ${name} answer does not match its schema:\n${z.prettifyError(answer.error)}`,
        );
      }
      return answer.data;
    },
  };
}
