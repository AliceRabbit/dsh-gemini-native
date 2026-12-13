import { createHash, randomUUID } from 'node:crypto';
import { ApiError, GoogleGenAI, ThinkingLevel } from '@google/genai';
import * as credentials from '@deepseek-ai/dsh-credentials';
import * as llm from '@deepseek-ai/dsh-llm';
import { resolveQuotaRetryPolicy } from './quota-retry.js';
import { applyRoutingShield } from './routing-shield.js';

const {
  IMAGE_OFFLOAD_REQUIRED_CODE, INVALID_CREDENTIAL_CODE, LlmAdapter, LlmError, attributionHeaders,
  isContextWindowExceededError, isHarnessError, isQuotaExceededError,
  offloadedImageText, requestImageHandleText, requiredImageOffload, resolveImageAttachmentAccess,
} = llm;
// DSH moved key validation out of dsh-llm after 0.2.2. Neither export exists on both lines.
const normalizeApiKey = credentials.normalizeApiKey ?? llm.normalizeApiKey;
const invalidToolArguments = llm.LLM_FAILURE_CODES?.INVALID_TOOL_ARGUMENTS ? 'INVALID_TOOL_ARGUMENTS' : 'INVALID_RESPONSE';

export const PROVIDER = 'gemini-native';
export const NAMESPACE = 'llm-gemini-native';
export const BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 0;
export const IMAGE_REQUEST_BUDGET = Object.freeze({
  representation: 'base64',
  maxBytes: 15 * 1024 * 1024,
  maxImages: 20,
});
export const DEFAULT_MODELS = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite' },
  { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro' },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
];

const STANDARD_EFFORTS = ['low', 'medium', 'high'];
const MINIMAL_EFFORTS = ['minimal', ...STANDARD_EFFORTS];
const XHIGH_EFFORTS = [...STANDARD_EFFORTS, 'xhigh'];

function thinkingDefaults(id) {
  if (/^gemini-4-(?:neon|hydrogen)(?:-|$)/.test(id)) return [XHIGH_EFFORTS, 'high'];
  if (/^gemini-3\.[15]-flash-lite(?:-|$)/.test(id)) return [MINIMAL_EFFORTS, 'minimal'];
  if (/^gemini-3\.6-flash(?:-|$)/.test(id)) return [MINIMAL_EFFORTS, 'medium'];
  if (/^gemini-3-flash(?:-|$)/.test(id)) return [MINIMAL_EFFORTS, 'high'];
  if (/^gemini-3-pro(?:-|$)/.test(id)) return [['low', 'high'], 'high'];
  if (/^gemini-3\.1-pro(?:-|$)/.test(id)) return [STANDARD_EFFORTS, 'high'];
  return [STANDARD_EFFORTS, 'medium'];
}

function thinkingMode(id, entry) {
  if (entry.thinking) return entry.thinking;
  const version = Number(/^gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1]);
  if (version >= 3) return 'level';
  if (version === 2.5) return 'budget';
  return entry.reasoningEfforts?.length ? 'level' : 'none';
}

const EFFORT_LABELS = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' };

export function modelInfo(provider, id, config, entry = config.models.find(model => model.id === id) ?? { id }) {
  const thinking = thinkingMode(id, entry);
  const [levels, defaultLevel] = thinkingDefaults(id);
  const efforts = thinking === 'none' ? [] : thinking === 'budget'
    ? (entry.reasoningEfforts ?? STANDARD_EFFORTS).filter(effort => STANDARD_EFFORTS.includes(effort) || entry.thinkingBudgets?.[effort] !== undefined)
    : entry.reasoningEfforts ?? levels;
  const preferred = entry.defaultReasoning ?? (thinking === 'budget' ? 'medium' : defaultLevel);
  return {
    provider, id, name: entry.name ?? id,
    inputModalities: entry.inputModalities ?? ['text', 'image'],
    context: { contextWindow: entry.contextWindow ?? 1048576 },
    defaultMaxTokens: entry.maxTokens ?? 65536,
    ...(efforts.length ? { reasoning: {
      efforts: efforts.map(id => ({ id, name: EFFORT_LABELS[id] ?? id })),
      defaultEffort: efforts.includes(preferred) ? preferred : efforts.includes('medium') ? 'medium' : efforts.at(-1),
    } } : {}),
  };
}

// Accept either an API root or a versioned Gemini gateway prefix.
export function endpointOptions(baseURL, apiVersion) {
  const baseUrl = baseURL.replace(/\/+$/, '');
  const version = /\/(v1(?:beta\d*|alpha\d*)?)$/.exec(baseUrl);
  return version ? { baseUrl: baseUrl.slice(0, -version[0].length), apiVersion: version[1] }
    : { baseUrl, apiVersion };
}

export function createClient(config, apiKey, fetch) {
  const checked = normalizeApiKey(apiKey);
  if (!checked.ok) {
    const problem = checked.reason === 'empty' ? 'is blank' : 'contains invalid characters';
    throw new LlmError(`Gemini API key (${config.apiKeyEnv}) ${problem}. Enter the raw key in Settings → Models → Gemini.`, INVALID_CREDENTIAL_CODE);
  }
  return new GoogleGenAI({
    apiKey: checked.value,
    vertexai: false,
    httpOptions: {
      ...endpointOptions(config.baseURL, config.apiVersion),
      headers: { ...config.headers, ...attributionHeaders() },
      timeout: config.timeoutMs,
      retryOptions: { attempts: 1 },
      ...(fetch ? { fetch } : {}),
    },
  });
}

function toolName(name) {
  return /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/.test(name) ? name
    : `tool_${createHash('sha256').update(name).digest('hex').slice(0, 40)}`;
}

function parseToolArgs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function restoreParts(block, replay) {
  if (block.type === 'tool-call') {
    const part = { functionCall: {
      name: toolName(block.name), args: parseToolArgs(block.arguments),
      ...(replay?.nativeId ? { id: replay.nativeId } : {}),
    } };
    if (replay) Object.assign(part, replay.metadata);
    // Only foreign/synthetic history lacks native replay; never replace a real signature.
    else part.thoughtSignature = 'skip_thought_signature_validator';
    return [part];
  }
  if (replay) {
    let offset = 0;
    const parts = [];
    for (const { length, ...metadata } of replay.parts) {
      const text = block.text.slice(offset, offset + length);
      offset += length;
      if (text || !isUnsignedPart(metadata)) parts.push({ text, ...metadata });
    }
    return parts;
  }
  return block.type === 'text' && block.text ? [{ text: block.text }] : [];
}

function leadingPrompt(message, routingShield) {
  // DSH 0.3 splits instructions into blocks. Only join adjacent instruction blocks;
  // replacement and retirement notices must stay verbatim at their original position.
  const sections = message.source.sections;
  const active = sections && new Set(sections.filter(s => s.state === 'active').map(s => s.contentIndex));
  const parts = [];
  for (let index = 0; index < message.content.length; index++) {
    const block = message.content[index];
    if (block.type !== 'text' || !block.text) continue;
    if (active && !active.has(index)) {
      parts.push(block.text);
      continue;
    }
    const group = [block.text];
    while (active?.has(index + 1) && message.content[index + 1]?.type === 'text') {
      const next = message.content[++index].text;
      if (next) group.push(next);
    }
    const applied = applyRoutingShield(routingShield, group.join('\n\n'));
    if (applied) parts.push(applied);
  }
  return parts;
}

export async function toRequest(options, config, services = {}, adapter = LlmAdapter.prototype) {
  const contents = [];
  const system = options.system ? [options.system] : [];
  const calls = new Map();
  const images = new Map();
  const append = (role, parts) => {
    if (!parts.length) return;
    if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts);
    else contents.push({ role, parts });
  };
  async function userParts(blocks) {
    const parts = [];
    for (const block of blocks) {
      if (block.type === 'text') parts.push({ text: block.text });
      else if (block.type === 'image') {
        const ref = block.attachment;
        const access = services.attachments
          ? resolveImageAttachmentAccess(services.attachments, services.processPath ?? (() => undefined), ref)
          : undefined;
        if (block.offloaded) {
          parts.push({ text: offloadedImageText(ref, access) });
          continue;
        }
        let cached = images.get(ref.attachmentId);
        if (!cached) {
          if (!services.attachments) throw new LlmError('Gemini image input requires the attachment service', 'UNSUPPORTED_CONTENT');
          // DSH 0.2 and 0.3 use different byte limits. Match the target advertised by the active adapter.
          const target = adapter.imageRequestTarget(options.provider, options.model, ref);
          const image = await services.attachments.readImageRequest(ref, target, options.signal);
          const { data } = image;
          cached = {
            image,
            inlineData: {
              mimeType: image.mediaType,
              data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
            },
          };
          images.set(ref.attachmentId, cached);
        }
        parts.push({ text: requestImageHandleText(ref, cached.image, access) }, { inlineData: cached.inlineData });
      }
    }
    return parts;
  }
  for (const message of options.messages) {
    if (message.role === 'system' || message.role === 'developer') {
      if (contents.length === 0) {
        if (message.role === 'system' && message.source?.kind === 'system-prompt') {
          system.push(...leadingPrompt(message, config?.routingShield));
        } else {
          for (const block of message.content) if (block.type === 'text') system.push(block.text);
        }
      } else {
        const text = message.content.filter(block => block.type === 'text' && block.text).map(block => block.text).join('\n');
        if (text) {
          const escaped = text.replaceAll('</system-reminder>', '<\\/system-reminder>');
          append('user', [{ text: `<system-reminder>\n${escaped}\n</system-reminder>` }]);
        }
      }
    } else if (message.role === 'assistant') {
      const state = message.source?.replayState;
      const replay = state?.response?.kind === 'gemini-native' && state.response.version === 1 ? state.blocks : undefined;
      const parts = [];
      for (const [index, block] of message.content.entries()) {
        if (block.type === 'tool-call') calls.set(block.id, {
          name: toolName(block.name), ...(replay?.[index]?.nativeId ? { id: replay[index].nativeId } : {}),
        });
        if (block.type === 'text' || block.type === 'reasoning' || block.type === 'tool-call') {
          parts.push(...restoreParts(block, replay?.[index]));
        }
      }
      append('model', parts);
    } else if (message.role === 'tool') {
      const parts = await userParts(message.content);
      const text = parts.filter(part => part.text !== undefined).map(part => part.text).join('\n');
      const media = parts.filter(part => part.inlineData);
      append('user', [{ functionResponse: {
        name: 'unknown',
        ...calls.get(message.toolCallId),
        response: message.isError ? { error: text } : { output: text },
        ...(media.length ? { parts: media } : {}),
      } }]);
    } else append('user', await userParts(message.content));
  }

  if (images.size > 0) {
    const offload = requiredImageOffload(
      options.messages,
      IMAGE_REQUEST_BUDGET,
      block => images.get(block.attachment.attachmentId)?.image.data.byteLength ?? block.attachment.bytes,
    );
    if (offload > 0) {
      throw new LlmError(
        `Gemini request image payload exceeds budget; offload ${offload} oldest image(s)`,
        IMAGE_OFFLOAD_REQUIRED_CODE,
        { offloadImages: offload },
      );
    }
  }

  const entry = config.models.find(model => model.id === options.model) ?? { id: options.model };
  const model = modelInfo(options.provider, options.model, config, entry);
  const effort = options.reasoningEffort ?? model.reasoning?.defaultEffort;
  const isGemini4 = /^gemini-4(?:[.-]|$)/.test(options.model);
  const maxOutputTokens = options.maxTokens ?? model.defaultMaxTokens;
  if (isGemini4 && maxOutputTokens > 65536) {
    throw new LlmError('Gemini 4 max output tokens cannot exceed 65,536.', 'UNSUPPORTED_OPTION');
  }
  const thinking = thinkingMode(options.model, entry);
  const thinkingConfig = !effort || thinking === 'none' ? undefined : {
    includeThoughts: true,
    ...(thinking === 'budget' ? {
      thinkingBudget: entry.thinkingBudgets?.[effort] ?? ({
        low: 1024, medium: 8192, high: options.model.includes('pro') ? 32768 : 24576,
      })[effort],
    } : { thinkingLevel: ThinkingLevel[effort.toUpperCase()] }),
  };
  const tools = options.tools?.filter(tool => !tool.deferLoading);
  return {
    model: options.model,
    contents,
    config: {
      abortSignal: options.signal,
      automaticFunctionCalling: { disable: true },
      automaticContinuation: false,
      candidateCount: 1,
      maxOutputTokens,
      ...(system.length ? { systemInstruction: system.join('\n\n') } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(!isGemini4 && options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.stop?.length ? { stopSequences: options.stop } : {}),
      ...(tools?.length ? { tools: [{ functionDeclarations: tools.map(tool => ({
        name: toolName(tool.name), description: tool.description, parametersJsonSchema: tool.parameters,
      })) }] } : {}),
    },
  };
}

function isUnsignedPart(part, ignoreLength = false) {
  for (const key in part) {
    if (key !== 'thought' && (!ignoreLength || key !== 'length')) return false;
  }
  return true;
}

export async function* toChunks(stream, options) {
  const names = new Map();
  for (const tool of options.tools ?? []) names.set(toolName(tool.name), tool.name);
  const blocks = [];
  const replay = [];
  let current = -1;
  let usage;
  let finish;
  let modelVersion;
  let hasTools = false;
  for await (const chunk of stream) {
    // Preserve the server's identity even on metadata-only stream chunks.
    if (typeof chunk.modelVersion === 'string' && chunk.modelVersion.trim()) modelVersion = chunk.modelVersion;
    if (chunk.usageMetadata) usage = chunk.usageMetadata;
    if (chunk.promptFeedback?.blockReason) throw new LlmError(`Gemini blocked the prompt: ${chunk.promptFeedback.blockReason}`, 'CONTENT_REFUSED');
    const candidate = chunk.candidates?.[0];
    if (!candidate) continue;
    for (const part of candidate.content?.parts ?? []) {
      if (part.functionCall) {
        if (current >= 0) {
          yield { type: 'block-end', index: current, block: blocks[current] };
          current = -1;
        }
        const call = part.functionCall;
        if (call.args !== undefined && (!call.args || typeof call.args !== 'object' || Array.isArray(call.args))) {
          throw new LlmError('Gemini tool arguments must be a JSON object', invalidToolArguments);
        }
        const index = blocks.length;
        const block = { type: 'tool-call', id: call.id ?? randomUUID(), name: names.get(call.name) ?? call.name, arguments: JSON.stringify(call.args ?? {}) };
        const { functionCall, ...metadata } = part;
        blocks.push(block);
        replay.push({ ...(call.id ? { nativeId: call.id } : {}), metadata });
        hasTools = true;
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments };
        yield { type: 'block-end', index, block };
      } else if (part.text !== undefined || part.thoughtSignature) {
        const { text = '', ...metadata } = part;
        if (!text && isUnsignedPart(metadata)) continue;
        const type = part.thought ? 'reasoning' : 'text';
        if (current < 0 || blocks[current].type !== type) {
          if (current >= 0) yield { type: 'block-end', index: current, block: blocks[current] };
          current = blocks.length;
          blocks.push({ type, text: '' });
          replay.push({ parts: [] });
          yield { type: 'block-start', index: current, blockType: type };
        }
        const prev = replay[current].parts.at(-1);
        if (prev && isUnsignedPart(metadata) && isUnsignedPart(prev, true)) prev.length += text.length;
        else replay[current].parts.push({ length: text.length, ...metadata });
        blocks[current].text += text;
        if (text) yield { type: `${type}-delta`, index: current, text };
      } else {
        throw new LlmError('Gemini returned an unsupported output part; select a text-output model.', 'UNSUPPORTED_CONTENT');
      }
    }
    if (candidate.finishReason) finish = candidate.finishReason;
  }
  if (current >= 0) yield { type: 'block-end', index: current, block: blocks[current] };
  if (!finish) throw new LlmError('Gemini stream ended before a finish reason was received', 'TRANSPORT');
  if (usage) yield { type: 'usage', usage: {
    inputTokens: Math.max(0, (usage.promptTokenCount ?? 0) - (usage.cachedContentTokenCount ?? 0)),
    outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    ...(usage.cachedContentTokenCount !== undefined ? { cacheReadTokens: usage.cachedContentTokenCount } : {}),
    ...(usage.thoughtsTokenCount !== undefined ? { reasoningTokens: usage.thoughtsTokenCount } : {}),
    ...(usage.totalTokenCount !== undefined ? { totalTokens: usage.totalTokenCount } : {}),
  } };
  let reason;
  if (finish === 'MAX_TOKENS') reason = { kind: 'max-tokens' };
  else if (finish === 'STOP') reason = hasTools ? { kind: 'tool-calls' } : blocks.some(block => block.type === 'text' && block.text)
    ? { kind: 'stop' } : { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'Gemini returned no answer or tool call' } };
  else reason = { kind: 'error', failure: {
    code: finish === 'MALFORMED_FUNCTION_CALL' ? invalidToolArguments : 'CONTENT_REFUSED',
    message: `Gemini stopped: ${finish}`,
  } };
  yield { type: 'finish', reason, replayState: { response: {
    kind: 'gemini-native', version: 1, ...(modelVersion ? { modelVersion } : {}),
  }, blocks: replay } };
}

function parseDurationMs(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s)$/i.exec(value.trim());
  if (!match) return undefined;
  const ms = Math.ceil(Number(match[1]) * (match[2].toLowerCase() === 'ms' ? 1 : 1000));
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function parseErrorRetryDelayMs(message) {
  try {
    const parsed = JSON.parse(message);
    const details = parsed?.error?.details;
    if (Array.isArray(details)) {
      for (const detail of details) {
        const ms = parseDurationMs(detail?.retryDelay);
        if (ms !== undefined) return ms;
      }
    }
  } catch { /* non-JSON message */ }
  const match = /\bretry in (\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(message);
  return match ? parseDurationMs(`${match[1]}${match[2]}`) : undefined;
}

function isGeminiContextOverflow(message) {
  return isContextWindowExceededError(message)
    || /\binput token count\b.{0,40}\bexceeds\b.{0,40}\bmaximum\b/i.test(message)
    || /\bexceeds the maximum number of tokens\b/i.test(message);
}

function sdkError(error, signal) {
  if (isHarnessError(error)) return error;
  if (signal?.aborted) return new LlmError('Gemini request cancelled', 'ABORTED', { cause: error });
  const name = error && typeof error === 'object' ? error.name : undefined;
  const rawMessage = error && typeof error === 'object' && typeof error.message === 'string'
    ? error.message : typeof error === 'string' ? error : '';
  const message = rawMessage.trim() ? rawMessage : 'Gemini request failed';
  if (name === 'AbortError' || name === 'TimeoutError') {
    const timeoutMessage = /^Gemini stream idle/i.test(message) ? message : 'Gemini request timed out';
    return new LlmError(timeoutMessage, 'TIMEOUT', { cause: error });
  }
  if (error instanceof ApiError) {
    const rawStatus = error.status;
    const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
    const code = isGeminiContextOverflow(message) ? 'CONTEXT_WINDOW_EXCEEDED'
      : isQuotaExceededError(message) ? 'QUOTA'
      : status === 401 || status === 403 ? 'AUTH' : status === 429 ? 'RATE_LIMIT'
      : status !== undefined && status >= 500 ? 'SERVER' : 'INVALID_REQUEST';
    const providerRetryAfterMs = parseErrorRetryDelayMs(message);
    return new LlmError(message, code, {
      ...(status !== undefined ? { status } : {}),
      ...(providerRetryAfterMs !== undefined ? { providerRetryAfterMs } : {}),
      cause: error,
    });
  }
  return new LlmError(message, 'TRANSPORT', { cause: error });
}

async function* withIdleTimeout(iterable, idleMs, onTimeout) {
  if (!Number.isFinite(idleMs) || idleMs <= 0) {
    yield* iterable;
    return;
  }
  const iterator = iterable[Symbol.asyncIterator]();
  let done = false;
  try {
    while (true) {
      let timer;
      const result = await Promise.race([
        iterator.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            onTimeout();
            const err = new Error(`Gemini stream idle for ${idleMs}ms`);
            err.name = 'TimeoutError';
            reject(err);
          }, idleMs);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
      if (result.done) {
        done = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (!done) void iterator.return?.().catch(() => {});
  }
}

export class GeminiAdapter extends LlmAdapter {
  constructor({ options, resolveApiKey, services = {}, fetch }) {
    super();
    this.options = options;
    this.resolveApiKey = resolveApiKey;
    this.services = services;
    this.fetch = fetch;
  }
  providerInfo(provider) { return { id: provider, name: 'Gemini' }; }
  providerRetryPolicy(provider) {
    if (provider !== PROVIDER) return undefined;
    return resolveQuotaRetryPolicy(this.options().quotaRetry);
  }
  async listModels(provider) {
    const config = this.options();
    return config.models.map(entry => modelInfo(provider, entry.id, config, entry));
  }
  async resolveModel(provider, model) { return modelInfo(provider, model, this.options()); }
  async prepareCall(provider, model) {
    const config = this.options();
    return { model: modelInfo(provider, model, config), stream: options => this.streamWithConfig(options, config) };
  }
  stream(options) { return this.streamWithConfig(options, this.options()); }
  async *streamWithConfig(options, config) {
    const consumer = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, consumer.signal]) : consumer.signal;
    try {
      const apiKey = await this.resolveApiKey(config);
      const request = await toRequest({ ...options, signal }, config, this.services, this);
      // Omit httpOptions.fetch in production so @google/genai keeps its Undici no-timeout dispatcher.
      const client = createClient(config, apiKey, this.fetch);
      const rawStream = await client.models.generateContentStream(request);
      const idleMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
      const stream = idleMs > 0 ? withIdleTimeout(rawStream, idleMs, () => consumer.abort()) : rawStream;
      yield* toChunks(stream, options);
    } catch (error) {
      throw sdkError(error, options.signal);
    } finally {
      consumer.abort();
    }
  }
  async discover(request, signal) {
    const config = this.options();
    const apiKey = request.apiKey ?? await this.resolveApiKey(config);
    const client = createClient({ ...config, baseURL: request.baseURL || config.baseURL }, apiKey, this.fetch);
    const models = [];
    try {
      const pages = await client.models.list({ config: { pageSize: 1000, abortSignal: signal } });
      for await (const model of pages) {
        if (!model.supportedActions?.includes('generateContent')) continue;
        const id = model.name.replace(/^models\//, '');
        // This route produces text. Other Gemini products use different output contracts.
        if (/embedding|image|tts|live|audio|robotics|computer-use/i.test(id)) continue;
        models.push({ id, name: model.displayName ?? id, contextWindow: model.inputTokenLimit,
          maxTokens: Math.min(model.outputTokenLimit ?? 65536, 65536), inputModalities: ['text', 'image'] });
      }
      return models;
    } catch (error) { throw sdkError(error, signal); }
  }
}
