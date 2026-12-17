import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { readAuthoringConfig } from '../src/authoring-config.mjs';
import { AuthoringError, createAuthoringProvider } from '../src/authoring-provider.mjs';
import { teamConversationTools } from '../src/team-authoring-host.mjs';
import { linkedOffer } from './fixtures/team-authored.mjs';

const secret = 'provider-test-secret';
const config = provider => readAuthoringConfig({ KEIR_AI_PROVIDER: provider,
  KEIR_AI_MODEL: provider === 'openai' ? 'gpt-5.6-terra' : 'claude-haiku-5-5',
  KEIR_AI_MAX_USD: '1', OPENAI_API_KEY: secret, ANTHROPIC_API_KEY: secret });
const tools = [{ name: 'lookup', description: 'Look up a record',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } }];
const request = { input: 'Find a record', instructions: 'Use the tools', tools };
const openai = output => ({ status: 'completed', output,
  usage: { input_tokens: 20, output_tokens: 10 } });
const anthropic = (content, stop_reason = 'end_turn') => ({ content, stop_reason,
  usage: { input_tokens: 20, output_tokens: 10 } });
const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const errorCode = code => error => {
  assert.ok(error instanceof AuthoringError);
  assert.equal(error.code, code);
  assert.equal(String(error).includes(secret), false);
  return true;
};
const complete = (body, provider = 'openai', options = {}) =>
  createAuthoringProvider(config(provider), { fetchImpl: async () => json(body), ...options }).complete(request);

test('OpenAI uses native strict tools and preserves reasoning, call IDs and tool output', async () => {
  const reasoning = { type: 'reasoning', id: 'r1', encrypted_content: 'opaque', summary: [] };
  const call = { type: 'function_call', name: 'lookup', arguments: '{"id":"a"}', call_id: 'call-exact', id: 'fc1' };
  const sent = [];
  const provider = createAuthoringProvider(config('openai'), { fetchImpl: async (url, init) => {
    sent.push({ url, init, body: JSON.parse(init.body) });
    return json(sent.length === 1 ? openai([reasoning, call]) : openai([
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Found' }] }
    ]));
  } });
  assert.equal(provider.reserveMicros, config('openai').reserveMicros);
  assert.equal(provider.maxMicros, 1_000_000);
  const first = await provider.complete(request);
  assert.deepEqual(first.calls, [{ id: 'call-exact', name: 'lookup', arguments: { id: 'a' } }]);
  assert.deepEqual(first.usage, { inputTokens: 20, outputTokens: 10 });
  const last = await provider.complete({ ...request, input: undefined, continuation: first.continuation,
    toolResult: { id: 'call-exact', output: '{"found":true}' } });
  assert.equal(last.text, 'Found');
  assert.deepEqual(last.calls, []);
  const { url, init, body } = sent[0];
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(init.method, 'POST');
  assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${secret}`);
  assert.equal(init.redirect, 'error');
  assert.equal(body.store, false);
  assert.deepEqual(body.prompt_cache_options, { ttl: "30m" });
  assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.reasoning.effort, 'medium');
  assert.equal(body.max_output_tokens, 4096);
  assert.equal(body.tools[0].strict, true);
  assert.deepEqual(body.tools[0].parameters, tools[0].parameters);
  const next = sent[1].body.input;
  assert.ok(next.some(item => JSON.stringify(item) === JSON.stringify(reasoning)));
  const index = next.findIndex(item => item.call_id === 'call-exact' && item.type === 'function_call');
  assert.ok(index >= 0);
  assert.deepEqual(next[index + 1], { type: 'function_call_output', call_id: 'call-exact', output: '{"found":true}' });
});

test('Anthropic preserves thinking and places matching tool result before new input', async () => {
  const thinking = { type: 'thinking', thinking: 'opaque', signature: 'signature' };
  const redacted = { type: 'redacted_thinking', data: 'opaque-data' };
  const call = { type: 'tool_use', id: 'tool-exact', name: 'lookup', input: { id: 'a' } };
  const sent = [];
  const provider = createAuthoringProvider(config('anthropic'), { fetchImpl: async (url, init) => {
    sent.push({ url, init, body: JSON.parse(init.body) });
    return json(sent.length === 1 ? anthropic([thinking, redacted, call], 'tool_use') :
      anthropic([{ type: 'text', text: 'Done' }]));
  } });
  const first = await provider.complete(request);
  assert.deepEqual(first.calls, [{ id: 'tool-exact', name: 'lookup', arguments: { id: 'a' } }]);
  const last = await provider.complete({ ...request, input: 'Explain', continuation: first.continuation,
    toolResult: { id: 'tool-exact', output: 'record' } });
  assert.equal(last.text, 'Done');
  assert.deepEqual(last.calls, []);
  const { url, init, body } = sent[0];
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(new Headers(init.headers).get('x-api-key'), secret);
  assert.equal(new Headers(init.headers).get('anthropic-version'), '2023-06-01');
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.tools[0].strict, true);
  assert.deepEqual(body.tools[0].input_schema, tools[0].parameters);
  assert.deepEqual(body.tool_choice, { type: 'auto', disable_parallel_tool_use: true });
  const messages = sent[1].body.messages;
  const index = messages.findIndex(item => item.role === 'assistant');
  assert.deepEqual(messages[index].content, [thinking, redacted, call]);
  assert.equal(messages[index + 1].role, 'user');
  assert.deepEqual(messages[index + 1].content[0], { type: 'tool_result', tool_use_id: 'tool-exact', content: 'record' });
  assert.deepEqual(messages[index + 1].content[1], { type: 'text', text: 'Explain' });
});

test('both wire formats carry the same strict Team business offer and preserve its structured arguments', async () => {
  const name = 'offer_proposal', input = linkedOffer();
  const tool = teamConversationTools.find(tool => tool.name === name);
  for (const vendor of ['openai', 'anthropic']) {
    const provider = createAuthoringProvider(config(vendor), { fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body), [wire] = body.tools;
      assert.equal(wire.strict, true);
      assert.deepEqual(wire.parameters ?? wire.input_schema, tool.parameters);
      assert.doesNotMatch(JSON.stringify(wire), /maxItems|BEFORE_WRITE|LOST_REPLY|receipt|claimId/);
      return json(vendor === 'openai' ? openai([{ type: 'function_call', name, arguments: JSON.stringify(input), call_id: 'c1' }])
        : anthropic([{ type: 'tool_use', name, input, id: 'c1' }], 'tool_use'));
    } });
    const reply = await provider.complete({ ...request, tools: [tool] });
    assert.deepEqual(reply.calls, [{ id: 'c1', name, arguments: input }]);
  }
});

test('classifies rejected replies without leaving provider content in diagnostics', async () => {
  const call = { type: 'function_call', name: 'lookup', arguments: '{}', call_id: 'c1' };
  const tool = 'PROVIDER_REPLY_TOOL_INVALID', part = 'PROVIDER_REPLY_PART_UNSUPPORTED',
    format = 'PROVIDER_REPLY_FORMAT', incomplete = 'PROVIDER_REPLY_INCOMPLETE', usage = 'PROVIDER_REPLY_USAGE_INVALID';
  const privateText = 'private-wire-marker';
  for (const [vendor, body, code] of [
    ...[
      [openai([{ ...call, arguments: privateText }]), tool], [openai([{ ...call, arguments: '[]' }]), tool],
      [openai([{ ...call, call_id: '' }]), tool], [openai([{ ...call, call_id: 'id\n' }]), tool],
      [openai([call, { ...call, call_id: 'c2' }]), tool],
      [openai([{ type: privateText }]), part],
      [openai([{ type: 'message', role: 'developer', content: [{ type: 'output_text', text: privateText }] }]), part],
      [openai([{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: privateText }] }]), part],
      [{ ...openai([]), status: 'incomplete', incomplete_details: { reason: privateText } }, incomplete],
      [{ ...openai([]), status: privateText }, format], [{ ...openai([]), output: null }, format],
      [{ ...openai([]), usage: undefined }, usage], [{ ...openai([]), usage: { input_tokens: -1, output_tokens: 1 } }, usage],
    ].map(([body, code]) => ['openai', body, code]),
    ...[
      [anthropic([], 'max_tokens'), incomplete], [anthropic([], 'pause_turn'), incomplete],
      [anthropic([], 'refusal'), part], [anthropic([{ type: privateText }]), part],
      [anthropic([{ type: 'tool_use', id: 'a', name: 'lookup', input: {} }], 'end_turn'), tool],
      [anthropic([], 'tool_use'), tool], [anthropic([{ type: 'refusal', text: privateText }]), part],
      [anthropic([], privateText), format],
      [{ ...anthropic([]), usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: -1 } }, usage],
    ].map(([body, code]) => ['anthropic', body, code]),
  ]) {
    await assert.rejects(complete({ ...body, id: privateText }, vendor), error => {
      assert.doesNotMatch(String(error) + JSON.stringify(error), /private-wire-marker/);
      return errorCode(code)(error);
    });
  }
});

test('requires bounded integer usage', async () => {
  for (const [input_tokens, output_tokens, code] of [[135169, 1, 'TOKEN_LIMIT'], [1, 4097, 'TOKEN_LIMIT'],
    [1.5, 1, 'PROVIDER_REPLY_USAGE_INVALID'], [1, undefined, 'PROVIDER_REPLY_USAGE_INVALID']]) {
    await assert.rejects(complete({ ...openai([]), usage: { input_tokens, output_tokens } }), errorCode(code));
  }
});

test('HTTP and network failures have fixed secret-safe errors without retries', async () => {
  for (const [status, code] of [[401, 'CREDENTIALS_INVALID'], [403, 'CREDENTIALS_INVALID'],
    [429, 'PROVIDER_RATE_LIMIT'], [302, 'PROVIDER_REDIRECT'], [500, 'PROVIDER_UNAVAILABLE']]) {
    let calls = 0;
    const provider = createAuthoringProvider(config('openai'), { fetchImpl: async () => {
      calls++;
      return new Response(secret, { status });
    } });
    await assert.rejects(provider.complete(request), errorCode(code));
    assert.equal(calls, 1);
  }
  const provider = createAuthoringProvider(config('openai'), { fetchImpl: async () => { throw Error(secret); } });
  await assert.rejects(provider.complete(request), errorCode('PROVIDER_UNAVAILABLE'));
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const rejected = createAuthoringProvider(config('openai'), { fetchImpl: async () => new Response(body, { status: 401 }) });
  await assert.rejects(rejected.complete(request), errorCode('CREDENTIALS_INVALID'));
  assert.equal(cancelled, true, 'unread HTTP failure bodies are cancelled');
});

test('distinguishes a response body interruption and unexpected normalization from other failures', async () => {
  await assert.rejects(complete(null, 'openai', { fetchImpl: async () => ({
    status: 200, get headers() { throw new Error(secret); },
  }) }), errorCode('PROVIDER_RESPONSE_INVALID'));

  const locked = json(openai([]));
  const reader = locked.body.getReader();
  try {
    await assert.rejects(complete(null, 'openai', { fetchImpl: async () => locked }), errorCode('PROVIDER_REPLY_BODY_INTERRUPTED'));
  } finally { await reader.cancel(); }

  // JSON.parse accepts this in-limit nesting; serializing the normalized arguments throws.
  const argumentsJson = '{"nested":' + '['.repeat(14_000) + '0' + ']'.repeat(14_000) + '}';
  await assert.rejects(complete(openai([{ type: 'function_call', call_id: 'call', name: 'lookup', arguments: argumentsJson }])),
    errorCode('PROVIDER_REPLY_NORMALIZATION_FAILED'));
});

test('caller abort and timeout abort fetch with distinct fixed errors', async () => {
  const waitingFetch = async (_url, { signal }) => new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const controller = new AbortController();
  const provider = createAuthoringProvider(config('openai'), { fetchImpl: waitingFetch });
  const pending = provider.complete({ ...request, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, errorCode('CANCELLED'));
  await assert.rejects(createAuthoringProvider(config('openai'), { fetchImpl: waitingFetch, timeoutMs: 5 })
    .complete(request), errorCode('PROVIDER_TIMEOUT'));
});

test('the shared 60-second provider deadline covers headers and body without restarting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const deadline = t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  for (const provider of ['openai', 'anthropic']) {
    const reply = provider === 'openai' ? openai([]) : anthropic([]);
    for (const phase of ['success', 'headers', 'body']) {
      let deliverHeaders, transportSignal, released = false, calls = 0;
      const response = phase === 'success' ? json(reply) : new Response(new ReadableStream({
        cancel() { released = true; },
      }), { headers: { 'content-type': 'application/json' } });
      const adapter = createAuthoringProvider(config(provider), { fetchImpl: (_, { signal }) => {
        calls++;
        transportSignal = signal;
        return new Promise(resolve => { deliverHeaders = () => resolve(response); });
      } });
      const pending = adapter.complete(request);
      const rejected = phase === 'success' ? null : assert.rejects(pending, errorCode('PROVIDER_TIMEOUT'));
      t.mock.timers.tick(31_000);
      assert.equal(transportSignal.aborted, false);
      if (phase !== 'headers') deliverHeaders();
      if (phase === 'success') assert.deepEqual((await pending).calls, []);
      else {
        await setImmediate();
        t.mock.timers.tick(28_999);
        assert.equal(transportSignal.aborted, false);
        t.mock.timers.tick(1);
        assert.equal(transportSignal.aborted, true);
        if (phase === 'headers') deliverHeaders();
        await rejected;
        assert.equal(released, true);
      }
      assert.equal(calls, 1);
    }
  }
  assert.deepEqual(deadline.mock.calls.map(call => call.arguments), Array.from({ length: 6 }, () => [60_000]));
});

test('bounds request and chunked response bytes and rejects non-JSON content', async () => {
  let fetched = false;
  const provider = createAuthoringProvider(config('openai'), { maxBytes: 1,
    fetchImpl: async () => { fetched = true; return json(openai([])); } });
  await assert.rejects(provider.complete(request), errorCode('CONTEXT_LIMIT'));
  assert.equal(fetched, false);
  let cancelled = false;
  const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(1024)); },
    cancel() { cancelled = true; } });
  await assert.rejects(createAuthoringProvider(config('openai'), { maxBytes: 2048,
    fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'application/json' } }) })
    .complete(request), errorCode('PROVIDER_REPLY_BODY_LIMIT'));
  assert.equal(cancelled, true);
  await assert.rejects(createAuthoringProvider(config('openai'), {
    fetchImpl: async () => new Response('{}', { headers: { 'content-type': 'text/html' } }) })
    .complete(request), errorCode('PROVIDER_REPLY_FORMAT'));
});

test('OpenAI accepts measured response envelopes without retaining outer fields', async () => {
  const size = value => Buffer.byteLength(JSON.stringify(value));
  for (const [requestBytes, responseBytes, outputBytes] of [[58434, 149007, 12930], [95726, 181799, 5985]]) {
    const output = [
      { type: 'reasoning', id: 'reason', summary: [], encrypted_content: '' },
      { type: 'function_call', call_id: 'offer', name: 'offer_proposal', arguments: '{"witness":true}' },
    ];
    output[0].encrypted_content = 'r'.repeat(outputBytes - size(output));
    const reply = { ...openai(output), instructions: '' };
    reply.instructions = 'x'.repeat(responseBytes - size(reply));
    let requestPadding;
    const provider = createAuthoringProvider(config('openai'), { fetchImpl: async (_url, init) => {
      assert.equal(Buffer.byteLength(init.body), requestBytes);
      return json(reply);
    } });
    const probe = createAuthoringProvider(config('openai'), { fetchImpl: async (_url, init) => {
      requestPadding = requestBytes - Buffer.byteLength(init.body);
      return json(openai([]));
    } });
    await probe.complete({ ...request, input: '' });
    const result = await provider.complete({ ...request, input: 'i'.repeat(requestPadding) });
    assert.equal(size(output), outputBytes);
    assert.equal(size(reply), responseBytes);
    assert.deepEqual(result.calls, [{ id: 'offer', name: 'offer_proposal', arguments: { witness: true } }]);
    assert.deepEqual(result.continuation.items.slice(1), output);
    assert.equal(Object.hasOwn(result, 'instructions'), false);
  }
});

test('keeps OpenAI envelope/output limits distinct and Anthropic at its original reply limit', async () => {
  const declared = createAuthoringProvider(config('openai'), { fetchImpl: async () => new Response('{}', {
    headers: { 'content-type': 'application/json', 'content-length': '262145' },
  }) });
  await assert.rejects(declared.complete(request), errorCode('PROVIDER_REPLY_DECLARED_LIMIT'));

  const oversized = createAuthoringProvider(config('openai'), {
    fetchImpl: async () => json({ ...openai([]), instructions: 'x'.repeat(262144) }),
  });
  await assert.rejects(oversized.complete(request), errorCode('PROVIDER_REPLY_BODY_LIMIT'));

  const oversizedOutput = createAuthoringProvider(config('openai'), {
    fetchImpl: async () => json(openai([{ type: 'function_call', call_id: 'offer', name: 'offer_proposal',
      arguments: 'x'.repeat(131072) }])),
  });
  await assert.rejects(oversizedOutput.complete(request), errorCode('PROVIDER_REPLY_OUTPUT_LIMIT'));

  const anthropicEnvelope = createAuthoringProvider(config('anthropic'), {
    fetchImpl: async () => json({ ...anthropic([]), metadata: { padding: 'x'.repeat(131072) } }),
  });
  await assert.rejects(anthropicEnvelope.complete(request), errorCode('PROVIDER_REPLY_BODY_LIMIT'));
});

test('keeps the normalized-result limit even with an in-limit request and OpenAI output', async () => {
  const argument = 'a'.repeat(3800);
  const reply = openai([
    { type: 'reasoning', id: 'reasoning', summary: [], encrypted_content: 'x'.repeat(125800) },
    { type: 'function_call', call_id: 'offer', name: 'offer_proposal', arguments: JSON.stringify({ argument }) },
  ]);
  const normalized = createAuthoringProvider(config('openai'), { fetchImpl: async (_url, init) => {
    assert.ok(Buffer.byteLength(init.body) < 131072);
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 131072);
    return json(reply);
  } });
  await assert.rejects(normalized.complete({ ...request, input: 'x'.repeat(130000), tools: [] }),
    errorCode('PROVIDER_REPLY_NORMALIZED_LIMIT'));
});

for (const name of ['openai', 'anthropic']) test(`${name} preflight checks the exact full wire envelope at its UTF-8 byte boundary without fetching`, async () => {
  const native = name === 'openai'
    ? [{ type: 'reasoning', id: 'native-reasoning', encrypted_content: 'opaque 😀', summary: [] },
      { type: 'function_call', call_id: 'native-call', name: 'lookup', arguments: '{"id":"original"}' }]
    : [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'opaque 😀', signature: 'native-signature' },
      { type: 'tool_use', id: 'native-call', name: 'lookup', input: { id: 'original' } }] }];
  const full = { input: 'Explain 😀\n"result"', instructions: 'Keep exact instructions 😀\n', tools,
    continuation: { provider: name, items: native }, toolResult: { id: 'native-call', output: '{"value":"😀\\n"}' } };
  const expected = JSON.stringify(name === 'openai' ? {
    model: config(name).model, instructions: full.instructions,
    input: [...native, { type: 'function_call_output', call_id: full.toolResult.id, output: full.toolResult.output },
      { role: 'user', content: full.input }], store: false, prompt_cache_options: { ttl: '30m' }, reasoning: { effort: 'medium' }, max_output_tokens: 4096,
    parallel_tool_calls: false, tools: tools.map(tool => ({ type: 'function', name: tool.name,
      description: tool.description, parameters: tool.parameters, strict: true })),
  } : {
    model: config(name).model, system: full.instructions,
    messages: [...native, { role: 'user', content: [{ type: 'tool_result', tool_use_id: full.toolResult.id, content: full.toolResult.output },
      { type: 'text', text: full.input }] }], max_tokens: 4096, tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters, strict: true })),
  });
  let fetches = 0;
  const exact = createAuthoringProvider(config(name), { maxBytes: Buffer.byteLength(expected), fetchImpl: async (_url, init) => {
    fetches++;
    assert.equal(init.body, expected);
    return json(name === 'openai' ? openai([]) : anthropic([]));
  } });
  const original = structuredClone(full);
  assert.equal(exact.preflight(full), undefined);
  assert.deepEqual(full, original);
  assert.equal(fetches, 0);
  await exact.complete(full);
  assert.equal(fetches, 1);
  assert.deepEqual(full, original);
  for (const oversized of [
    { ...full, input: full.input + 'x' },
    { ...full, instructions: full.instructions + 'x' },
    { ...full, tools: [{ ...tools[0], description: tools[0].description + 'x' }] },
    { ...full, continuation: { provider: name, items: [...native, { extra: 'x' }] } },
    { ...full, toolResult: { ...full.toolResult, output: full.toolResult.output + 'x' } },
  ]) {
    assert.throws(() => exact.preflight(oversized), errorCode('CONTEXT_LIMIT'));
    await assert.rejects(exact.complete(oversized), errorCode('CONTEXT_LIMIT'));
  }
  assert.equal(fetches, 1, 'all oversized requests fail before fetch');
  const smaller = createAuthoringProvider(config(name), { maxBytes: Buffer.byteLength(expected) - 1,
    fetchImpl: async () => { assert.fail('an oversized exact envelope must not fetch'); } });
  assert.throws(() => smaller.preflight(full), errorCode('CONTEXT_LIMIT'));
  await assert.rejects(smaller.complete(full), errorCode('CONTEXT_LIMIT'));
  assert.throws(() => exact.preflight({ ...full, continuation: { provider: 'foreign', items: native } }), errorCode('CONFIG_INVALID'));
  assert.throws(() => exact.preflight({ ...full, tools: [null] }), errorCode('CONFIG_INVALID'));
  assert.throws(() => exact.preflight(null), errorCode('CONFIG_INVALID'));
});

test('rejects invalid setup and upward limit overrides', () => {
  assert.throws(() => createAuthoringProvider(readAuthoringConfig({})), errorCode('CONFIG_INVALID'));
  assert.doesNotThrow(() => createAuthoringProvider(config('openai'), { timeoutMs: 60_000 }));
  for (const options of [{ timeoutMs: 60_001 }, { maxBytes: 131073 }, { maxOutputTokens: 4097 },
    { timeoutMs: 0 }, { maxBytes: -1 }, { maxOutputTokens: 1.5 }]) {
    assert.throws(() => createAuthoringProvider(config('openai'), options), errorCode('CONFIG_INVALID'));
  }
});

test('two global requests occupy their slots until late transport cleanup settles', async () => {
  const releases = [];
  const cleanup = Promise.withResolvers(), cancelled = Promise.withResolvers();
  const fetchImpl = () => new Promise(resolve => releases.push(resolve));
  const first = createAuthoringProvider(config('openai'), { fetchImpl });
  const second = createAuthoringProvider(config('anthropic'), { fetchImpl: async () => json(anthropic([])) });
  const controller = new AbortController();
  const stopped = assert.rejects(first.complete({ ...request, signal: controller.signal }), errorCode('CANCELLED'));
  const other = first.complete(request);
  try {
    await assert.rejects(second.complete(request), errorCode('AI_BUSY'));
    controller.abort();
    releases[0](new Response(new ReadableStream({
      cancel() { cancelled.resolve(); return cleanup.promise; },
    })));
    await cancelled.promise;
    await assert.rejects(second.complete(request), errorCode('AI_BUSY'));
    cleanup.resolve();
    await stopped;
    assert.deepEqual((await second.complete(request)).calls, []);
  } finally {
    controller.abort();
    cleanup.resolve();
    for (const release of releases) release(json(openai([])));
    await Promise.all([stopped, other]);
  }
});
