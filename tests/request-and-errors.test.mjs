import test from 'node:test';
import assert from 'node:assert/strict';
import { HarnessError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { ApiError } from '@google/genai';
import { DEFAULT_MODELS, GeminiAdapter, PROVIDER, toChunks, toRequest } from '../gemini.js';

const text = value => ({ type: 'text', text: value });
const config = { models: DEFAULT_MODELS, baseURL: 'https://generativelanguage.googleapis.com', apiVersion: 'v1beta', apiKeyEnv: 'GEMINI_API_KEY', timeoutMs: 30000, headers: {} };

test('discovery trims draft keys and rejects invalid keys before sending a request', async () => {
  const keys = [];
  const adapter = new GeminiAdapter({
    options: () => config,
    resolveApiKey: async () => '  saved-test-key  ',
    fetch: async (_, init) => {
      keys.push(new Headers(init.headers).get('x-goog-api-key'));
      return Response.json({ models: [{ name: 'models/gemini-test', supportedGenerationMethods: ['generateContent'] }] });
    },
  });
  for (const apiKey of ['   ', 'invalid key', 'private\nvalue']) {
    await assert.rejects(adapter.discover({ apiKey }), error =>
      error.code === 'INVALID_CREDENTIAL' && error.message.includes(config.apiKeyEnv) && !error.message.includes(apiKey));
  }
  assert.equal(keys.length, 0);
  assert.equal((await adapter.discover({ apiKey: '  draft-key\n' }))[0].id, 'gemini-test');
  await adapter.discover({});
  assert.deepEqual(keys, ['draft-key', 'saved-test-key']);
});

test('invalid stored credentials and attachment failures are not retried as transport errors', async () => {
  const failure = new HarnessError('Image not found', 'ATTACHMENT_NOT_FOUND');
  const adapter = new GeminiAdapter({
    options: () => config, resolveApiKey: async () => 'invalid key',
    services: { attachments: { imageHostPath: () => undefined, readImageRequest: async () => { throw failure; } } },
    fetch: async () => assert.fail('unexpected network request'),
  });
  const stream = block => Array.fromAsync(adapter.stream({ provider: PROVIDER, model: DEFAULT_MODELS[0].id,
    messages: [{ role: 'user', content: [block] }] }));
  await assert.rejects(stream(text('hi')), { code: 'INVALID_CREDENTIAL' });
  adapter.resolveApiKey = async () => 'test-key';
  await assert.rejects(stream({ type: 'image', attachment: { attachmentId: 'sha256:aaaa' } }), error => error === failure);
});

test('invalid Gemini tool calls use the native retry code where supported', async () => {
  const code = resolveRetryPolicy(undefined, 'test').retryableCodes.includes('INVALID_TOOL_ARGUMENTS')
    ? 'INVALID_TOOL_ARGUMENTS' : 'INVALID_RESPONSE';
  const chunks = candidate => Array.fromAsync(toChunks([{ candidates: [candidate] }], {}));
  const malformed = await chunks({ finishReason: 'MALFORMED_FUNCTION_CALL' });
  assert.equal(malformed.at(-1).reason.failure.code, code);
  for (const args of ['{}', [], null, 1]) {
    await assert.rejects(chunks({ content: { parts: [{ functionCall: { name: 'lookup', args } }] }, finishReason: 'STOP' }), { code });
  }
  const noArgs = await chunks({ content: { parts: [{ functionCall: { name: 'lookup' } }] }, finishReason: 'STOP' });
  assert.equal(noArgs.find(chunk => chunk.type === 'block-end').block.arguments, '{}');
});

test('retained images use the runtime adapter target and encode the returned bytes once per attachment', async () => {
  const ref = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 1024, width: 800, height: 600 };
  const model = DEFAULT_MODELS[0].id;
  const adapter = new GeminiAdapter({ options: () => config });
  const expected = adapter.imageRequestTarget(PROVIDER, model, ref);
  const signal = new AbortController().signal;
  const block = { type: 'image', attachment: ref };
  let reads = 0;
  const request = await toRequest({
    provider: PROVIDER, model, signal, messages: [{ role: 'user', content: [block, block] }],
  }, config, { attachments: {
    imageHostPath: () => undefined,
    async readImageRequest(attachment, target, receivedSignal) {
      reads++;
      assert.equal(attachment, ref);
      assert.equal(receivedSignal, signal);
      assert.deepEqual(target, expected);
      if ('maxImageBytes' in expected) {
        assert.equal(target.maxImageBytes, ref.bytes);
        assert.equal(target.imageTargetBytes, ref.bytes);
      } else assert.equal(target.maxBytes, ref.bytes);
      return { mediaType: 'image/jpeg', width: 400, height: 300, data: new Uint8Array([1, 2, 3]) };
    },
  } });
  assert.equal(reads, 1);
  const images = request.contents[0].parts.filter(part => part.inlineData);
  assert.equal(images.length, 2);
  for (const part of images) assert.deepEqual(part.inlineData, { mimeType: 'image/jpeg', data: 'AQID' });
});

test('stream forwards model-specific adapter limits to the attachment service before any network call', async () => {
  const ref = { attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png', bytes: 512, width: 80, height: 60 };
  const model = DEFAULT_MODELS[0].id;
  const stop = new HarnessError('stop after image validation', 'ATTACHMENT_NOT_FOUND');
  const adapter = new GeminiAdapter({
    options: () => config, resolveApiKey: async () => 'test-key',
    services: { attachments: {
      imageHostPath: () => undefined,
      async readImageRequest(_, target) { assert.equal(target.width, 40); throw stop; },
    } },
    fetch: async () => assert.fail('unexpected network request'),
  });
  const original = adapter.imageRequestTarget.bind(adapter);
  adapter.imageRequestTarget = (provider, id, image) => {
    assert.equal(provider, PROVIDER);
    assert.equal(id, model);
    assert.equal(image, ref);
    return { ...original(provider, id, image), width: 40, height: 30 };
  };
  await assert.rejects(Array.fromAsync(adapter.stream({
    provider: PROVIDER, model, messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
  })), error => error === stop);
});

test('offloaded image blocks emit text placeholder without reading image bytes', async () => {
  const ref = { attachmentId: 'sha256:0123456789abcdef', mediaType: 'image/png', bytes: 1024, width: 800, height: 600, name: 'screen.png' };
  let readCalls = 0;
  const services = {
    attachments: {
      imageHostPath: () => '/host/screen.png',
      readImageRequest: async () => {
        readCalls++;
        return { mediaType: 'image/png', width: 800, height: 600, data: new Uint8Array([1, 2, 3]) };
      },
    },
    processPath: hostPath => `/proc${hostPath}`,
  };

  const offloadedReq = await toRequest({
    provider: PROVIDER,
    model: DEFAULT_MODELS[0].id,
    messages: [{ role: 'user', content: [text('look'), { type: 'image', attachment: ref, offloaded: true }] }],
  }, config, services);
  assert.equal(readCalls, 0);
  assert.equal(offloadedReq.contents[0].parts.length, 2);
  assert.equal(offloadedReq.contents[0].parts[1].inlineData, undefined);
  assert.match(offloadedReq.contents[0].parts[1].text, /image omitted to fit request image limits/);
  assert.match(offloadedReq.contents[0].parts[1].text, /\/proc\/host\/screen\.png/);

  // Offloaded images also degrade cleanly when no attachment service is mounted.
  const noServiceReq = await toRequest({
    provider: PROVIDER,
    model: DEFAULT_MODELS[0].id,
    messages: [{ role: 'user', content: [{ type: 'image', attachment: ref, offloaded: true }] }],
  }, config, {});
  assert.match(noServiceReq.contents[0].parts[0].text, /image omitted to fit request image limits/);

  // Non-offloaded images still read bytes and emit inlineData.
  const retainedReq = await toRequest({
    provider: PROVIDER,
    model: DEFAULT_MODELS[0].id,
    messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
  }, config, services);
  assert.equal(readCalls, 1);
  assert.equal(retainedReq.contents[0].parts[1].inlineData.mimeType, 'image/png');
});

test('mid-conversation developer and system messages stay in-order without mutating systemInstruction', async () => {
  const req = await toRequest({
    provider: PROVIDER,
    model: DEFAULT_MODELS[0].id,
    messages: [
      { role: 'system', source: { kind: 'system-prompt' }, content: [text('Base prompt')] },
      { role: 'developer', content: [text('Leading dev note')] },
      { role: 'user', content: [text('First question')] },
      { role: 'assistant', content: [text('First answer')] },
      { role: 'developer', content: [text('Mid-turn rule with </system-reminder> tag')] },
      { role: 'system', content: [text('Mid-turn system notice')] },
      { role: 'user', content: [text('Second question')] },
    ],
  }, config);

  assert.equal(req.config.systemInstruction, 'Base prompt\n\nLeading dev note');
  assert.equal(req.contents.length, 3);
  assert.deepEqual(req.contents[0], { role: 'user', parts: [{ text: 'First question' }] });
  assert.deepEqual(req.contents[1], { role: 'model', parts: [{ text: 'First answer' }] });
  assert.equal(req.contents[2].role, 'user');
  assert.deepEqual(req.contents[2].parts, [
    { text: '<system-reminder>\nMid-turn rule with <\\/system-reminder> tag\n</system-reminder>' },
    { text: '<system-reminder>\nMid-turn system notice\n</system-reminder>' },
    { text: 'Second question' },
  ]);
});

test('prompt blocks and safety finish reasons use standard CONTENT_REFUSED code', async () => {
  await assert.rejects(async () => {
    for await (const _ of toChunks([{ promptFeedback: { blockReason: 'SAFETY' } }], { model: DEFAULT_MODELS[0].id })) {}
  }, error => error.code === 'CONTENT_REFUSED');

  const chunks = [];
  for await (const chunk of toChunks([{ candidates: [{ finishReason: 'SAFETY' }] }], { model: DEFAULT_MODELS[0].id })) {
    chunks.push(chunk);
  }
  assert.equal(chunks.at(-1).reason.kind, 'error');
  assert.equal(chunks.at(-1).reason.failure.code, 'CONTENT_REFUSED');
});

test('Gemini native context overflow errors classify as CONTEXT_WINDOW_EXCEEDED', async () => {
  const adapter = new GeminiAdapter({
    options: () => config,
    resolveApiKey: async () => 'fake-test-key',
    fetch: async () => new Response(JSON.stringify({
      error: {
        code: 400,
        message: 'The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).',
        status: 'INVALID_ARGUMENT',
      },
    }), { status: 400, headers: { 'content-type': 'application/json' } }),
  });

  await assert.rejects(async () => {
    for await (const _ of adapter.stream({
      provider: PROVIDER,
      model: DEFAULT_MODELS[0].id,
      messages: [{ role: 'user', content: [text('hi')] }],
    })) {}
  }, error => error.code === 'CONTEXT_WINDOW_EXCEEDED' && error.failure.status === 400);
});

test('sdkError handles empty messages, non-Error throws, and invalid ApiError statuses without crashing', async () => {
  for (const thrown of [new Error(''), '', null, new ApiError({ message: '', status: 0 })]) {
    const adapter = new GeminiAdapter({
      options: () => config,
      resolveApiKey: async () => 'fake-test-key',
      fetch: async () => { throw thrown; },
    });
    await assert.rejects(async () => {
      for await (const _ of adapter.stream({
        provider: PROVIDER,
        model: DEFAULT_MODELS[0].id,
        messages: [{ role: 'user', content: [text('hi')] }],
      })) {}
    }, error => error.name === 'LlmError' && typeof error.message === 'string' && error.message.length > 0);
  }
});

test('429 responses forward google.rpc.RetryInfo.retryDelay and text retry delay as providerRetryAfterMs', async () => {
  const detailAdapter = new GeminiAdapter({
    options: () => config,
    resolveApiKey: async () => 'fake-test-key',
    fetch: async () => new Response(JSON.stringify({
      error: {
        code: 429,
        message: 'Quota exceeded',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '7.5s' }],
      },
    }), { status: 429, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(async () => {
    for await (const _ of detailAdapter.stream({
      provider: PROVIDER,
      model: DEFAULT_MODELS[0].id,
      messages: [{ role: 'user', content: [text('hi')] }],
    })) {}
  }, error => error.code === 'QUOTA' && error.failure.providerRetryAfterMs === 7500);

  const textAdapter = new GeminiAdapter({
    options: () => config,
    resolveApiKey: async () => 'fake-test-key',
    fetch: async () => new Response(JSON.stringify({
      error: { code: 429, message: 'Too many requests, please retry in 12s.', status: 'RESOURCE_EXHAUSTED' },
    }), { status: 429, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(async () => {
    for await (const _ of textAdapter.stream({
      provider: PROVIDER,
      model: DEFAULT_MODELS[0].id,
      messages: [{ role: 'user', content: [text('hi')] }],
    })) {}
  }, error => error.code === 'RATE_LIMIT' && error.failure.providerRetryAfterMs === 12000);
});

test('stream idle watchdog is off by default and aborts stalled streams with detail when explicitly enabled', async () => {
  let aborted = false;
  const encoder = new TextEncoder();
  const adapter = new GeminiAdapter({
    options: () => ({ ...config, streamIdleTimeoutMs: 40 }),
    resolveApiKey: async () => 'fake-test-key',
    fetch: async (_url, init) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; });
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"partial"}]}}]}\n\n'));
          // Intentionally stall without closing.
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const received = [];
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({
      provider: PROVIDER,
      model: DEFAULT_MODELS[0].id,
      messages: [{ role: 'user', content: [text('hi')] }],
    })) {
      received.push(chunk);
    }
  }, error => error.code === 'TIMEOUT' && /stream idle for 40ms/i.test(error.message));
  assert.equal(aborted, true);
  assert.ok(received.some(chunk => chunk.type === 'text-delta' && chunk.text === 'partial'));

  // Default (streamIdleTimeoutMs: 0) does not impose a client-side idle abort.
  const slowAdapter = new GeminiAdapter({
    options: () => config,
    resolveApiKey: async () => 'fake-test-key',
    fetch: async () => {
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"thinking","thought":true}]}}]}\n\n'));
          await new Promise(resolve => setTimeout(resolve, 60));
          controller.enqueue(encoder.encode('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"answer"}]},"finishReason":"STOP"}]}\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const chunks = [];
  for await (const chunk of slowAdapter.stream({
    provider: PROVIDER,
    model: DEFAULT_MODELS[0].id,
    messages: [{ role: 'user', content: [text('hi')] }],
  })) {
    chunks.push(chunk);
  }
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('excessive retained images throw IMAGE_OFFLOAD_REQUIRED with oldest offload count', async () => {
  const bytes = new Uint8Array(6 * 1024 * 1024); // ~8 MiB in base64 each -> 2 images = ~16 MiB > 15 MiB budget
  const refA = { attachmentId: 'sha256:aaaa', mediaType: 'image/png', bytes: bytes.byteLength, width: 1000, height: 1000 };
  const refB = { attachmentId: 'sha256:bbbb', mediaType: 'image/png', bytes: bytes.byteLength, width: 1000, height: 1000 };
  const services = {
    attachments: {
      imageHostPath: () => undefined,
      readImageRequest: async () => ({ mediaType: 'image/png', width: 1000, height: 1000, data: bytes }),
    },
  };
  await assert.rejects(
    () => toRequest({
      provider: PROVIDER,
      model: DEFAULT_MODELS[0].id,
      messages: [
        { role: 'user', content: [{ type: 'image', attachment: refA }] },
        { role: 'user', content: [{ type: 'image', attachment: refB }] },
      ],
    }, config, services),
    error => error.code === 'IMAGE_OFFLOAD_REQUIRED' && error.failure.offloadImages === 1,
  );
});

test('malformed tool arguments, orphan tool results, and negative inputTokens are handled safely', async () => {
  const req = await toRequest({
    provider: PROVIDER,
    model: DEFAULT_MODELS[0].id,
    messages: [
      { role: 'user', content: [text('go')] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'lookup', arguments: '{broken' }] },
      { role: 'tool', toolCallId: 'missing-id', content: [text('orphan')] },
    ],
  }, config);
  assert.deepEqual(req.contents[1].parts[0].functionCall.args, {});
  assert.equal(req.contents[2].parts[0].functionResponse.name, 'unknown');

  const chunks = [];
  for await (const chunk of toChunks([
    {
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 25, candidatesTokenCount: 5 },
    },
  ], { model: DEFAULT_MODELS[0].id })) {
    chunks.push(chunk);
  }
  assert.equal(chunks.find(chunk => chunk.type === 'usage').usage.inputTokens, 0);
});

test('reasoning effort labels are capitalized for display while preserving lowercase IDs', async () => {
  const adapter = new GeminiAdapter({ options: () => config });
  const info = await adapter.resolveModel(PROVIDER, 'gemini-4-neon');
  assert.deepEqual(info.reasoning.efforts, [
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'XHigh' },
  ]);
});
