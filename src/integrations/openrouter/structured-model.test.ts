import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { capturingLogger } from '../../shared/logger.testing.js';
import {
  createOpenRouterModel,
  ModelRequestError,
  ModelRequestFailure,
  ModelResponseError,
  responseSchema,
} from './structured-model.js';

const config = { apiKey: 'sk-or-test-key', model: 'vendor/cheap-vision' };
const Answer = z.strictObject({
  caption: z.string().max(20),
  quality: z.int().min(1).max(10),
  tags: z.array(z.strictObject({ name: z.string().min(1) })).max(3),
});

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const completion = (content: string | null, finish_reason: string | null = 'stop') => ({
  id: 'gen-1',
  choices: [{ finish_reason, message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 300, completion_tokens: 40, cost: 0.0001 },
});

/** The model over a fake fetch; `respond` may throw, as a network failure does. */
function model(respond: () => Response) {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Promise.resolve(respond()));
  const { logger, lines } = capturingLogger();
  return { model: createOpenRouterModel({ config, logger, fetch: send }), send, lines };
}

const request = {
  name: 'caption',
  system: 'system text',
  content: [
    { type: 'text' as const, text: 'Photo 1:' },
    { type: 'image' as const, jpeg: new Uint8Array([0xff, 0xd8, 0xff]) },
  ],
  schema: Answer,
};

const ok = '{"caption":"a quiet bay","quality":8,"tags":[{"name":"sea"}]}';

/** Every key of a JSON value, at any depth. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...keysOf(child)]);
}

/** The rejection, after checking the key is nowhere in it. */
async function failure(promise: Promise<unknown>): Promise<Error> {
  const error: unknown = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(error instanceof Error)) throw new Error('expected the call to be rejected');
  expect(String(error)).not.toContain(config.apiKey);
  return error;
}

describe('responseSchema', () => {
  it('drops the bounds structured outputs reject and keeps every object closed', () => {
    const sent = responseSchema(Answer);
    const keys = keysOf(sent);
    for (const banned of ['minimum', 'maximum', 'minLength', 'maxLength', 'maxItems', '$schema']) {
      expect(keys).not.toContain(banned);
    }
    const objects = JSON.stringify(sent).match(/"type":"object"/g) ?? [];
    const closed = JSON.stringify(sent).match(/"additionalProperties":false/g) ?? [];
    expect(objects.length).toBe(2);
    expect(closed.length).toBe(objects.length);
  });
});

describe('createOpenRouterModel', () => {
  it('sends one structured-output request with images inline and returns the checked answer', async () => {
    const { model: client, send, lines } = model(() => reply(completion(ok)));

    await expect(client.generate(request)).resolves.toEqual({
      caption: 'a quiet bay',
      quality: 8,
      tags: [{ name: 'sea' }],
    });

    expect(client.id).toBe(config.model);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.headers).toEqual({
      Authorization: 'Bearer sk-or-test-key',
      'Content-Type': 'application/json',
    });
    const body = z
      .strictObject({
        model: z.string(),
        max_tokens: z.number(),
        provider: z.unknown(),
        response_format: z.unknown(),
        messages: z.array(z.strictObject({ role: z.string(), content: z.unknown() })),
      })
      .parse(JSON.parse(z.string().parse(init?.body)));
    expect(body.model).toBe(config.model);
    // Only providers that honour the response format.
    expect(body.provider).toEqual({ require_parameters: true });
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'caption', strict: true, schema: responseSchema(Answer) },
    });
    expect(body.messages).toEqual([
      { role: 'system', content: 'system text' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Photo 1:' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/' } },
        ],
      },
    ]);
    // Usage is logged; the answer, the content and the key never are.
    expect(lines).toMatchObject([
      { msg: 'model call', call: 'caption', model: config.model, usage: { cost: 0.0001 } },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/quiet bay|Photo 1|base64|sk-or-test-key/);
  });

  it.each([
    ['is not JSON', completion('{"caption":')],
    ['breaks a bound the model never saw', completion('{"caption":"x","quality":11,"tags":[]}')],
    ['has an extra field', completion('{"caption":"x","quality":5,"tags":[],"mood":"calm"}')],
    ['was cut off', completion(ok, 'length')],
    ['has no content', completion(null)],
    ['is not a chat completion', { choices: [] }],
  ])('rejects an answer that %s with ModelResponseError', async (_, body) => {
    const { model: client } = model(() => reply(body));
    const error = await failure(client.generate(request));
    expect(error).toBeInstanceOf(ModelResponseError);
    // The answer itself is never in the error.
    expect(error.message).not.toContain('calm');
  });

  it('fails an HTTP error with its status and OpenRouter’s message', async () => {
    const { model: client } = model(() =>
      reply({ error: { message: 'Insufficient credits' } }, 402),
    );
    const error = await failure(client.generate(request));
    expect(error).toBeInstanceOf(ModelRequestError);
    expect(error).toMatchObject({ failure: ModelRequestFailure.enum.http, status: 402 });
    expect(error.message).toBe('OpenRouter caption call failed: HTTP 402: Insufficient credits');
  });

  it('fails an HTTP error whose body is not JSON with the status alone', async () => {
    const { model: client } = model(() => new Response('Bad gateway', { status: 502 }));
    const error = await failure(client.generate(request));
    expect(error).toMatchObject({ failure: ModelRequestFailure.enum.http, status: 502 });
    expect(error.message).toBe('OpenRouter caption call failed: HTTP 502');
  });

  it.each([
    [
      'a network error',
      () => {
        throw new TypeError('fetch failed');
      },
      ModelRequestFailure.enum.network,
    ],
    [
      'the timeout',
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
      ModelRequestFailure.enum.timeout,
    ],
  ])('fails %s as a ModelRequestError, the original as its cause', async (_, respond, kind) => {
    const { model: client, send } = model(respond);
    const error = await failure(client.generate(request));
    expect(error).toBeInstanceOf(ModelRequestError);
    expect(error).toMatchObject({ failure: kind, status: null });
    expect(error.message).toBe(`OpenRouter caption call failed: ${kind}`);
    expect(error.cause).toBeInstanceOf(Error);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
