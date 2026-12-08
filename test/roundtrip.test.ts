import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { MockLanguageModelV4 } from 'ai/test';
import { respond } from '../src/vercel-ai/agent.ts';
import { processNext, type PollState } from '../src/vercel-ai/inbox.ts';
import { lockWorker, readData, writeData } from '../src/vercel-ai/storage.ts';
import { whatsapp } from '../src/whatsapp.ts';

test('turns an inbound WhatsApp message into a Menta tool call and a quoted reply', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'whatsapp-starter-test-'));
  const previousDataDir = process.env.APP_DATA_DIR;
  const previousStorageKey = process.env.APP_STORAGE_KEY;
  t.after(async () => {
    if (previousDataDir === undefined) delete process.env.APP_DATA_DIR;
    else process.env.APP_DATA_DIR = previousDataDir;
    if (previousStorageKey === undefined) delete process.env.APP_STORAGE_KEY;
    else process.env.APP_STORAGE_KEY = previousStorageKey;
    await rm(directory, { recursive: true, force: true });
  });
  process.env.APP_DATA_DIR = directory;
  process.env.APP_STORAGE_KEY = randomBytes(32).toString('hex');
  await writeData('menta.enc', { tokens: { access_token: 'fixture-token', token_type: 'Bearer' } });
  const lock = await lockWorker();
  assert.ok(lock);
  assert.equal(await lockWorker(), undefined);
  lock.close();

  const actionUrl = 'https://menta.crossmint.com/checkouts/fixture';
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://menta.crossmint.com/mcp');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-token');
    const request = JSON.parse(String(init.body));
    requests.push(request.method);
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: object;
    switch (request.method) {
      case 'initialize':
        result = {
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-menta', version: '1.0.0' },
        };
        break;
      case 'tools/list':
        result = { tools: [{
          name: 'history', description: 'Find recent orders', inputSchema: { type: 'object', properties: {} },
        }] };
        break;
      case 'tools/call':
        assert.deepEqual(request.params, { name: 'history', arguments: {} });
        result = { content: [{ type: 'text', text: JSON.stringify({
          pending: { kind: 'payment', actionUrl },
        }) }] };
        break;
      default:
        assert.fail('Unexpected MCP method ' + request.method);
    }
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  });
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 10, text: 10, reasoning: 0 },
  };
  const model = new MockLanguageModelV4({
    doGenerate: [{
      content: [{ type: 'tool-call', toolCallId: 'fixture-call', toolName: 'history', input: '{}' }],
      finishReason: { unified: 'tool-calls', raw: undefined }, usage, warnings: [],
    }, {
      content: [{ type: 'text', text: 'Review the pending approval: ' + actionUrl }],
      finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [],
    }],
  });
  const inbound = { id: 'wamid.fixt', from: 'user:1', type: 'text', text: { body: 'Check my order status' } };
  const api = whatsapp('fixture-key', async (url, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-key');
    const request = new URL(String(url));
    if (request.pathname.endsWith('/updates')) {
      assert.equal(request.searchParams.get('timeout'), '25');
      assert.equal(request.searchParams.has('offset'), false);
      return Response.json({ entry: [{ id: '1', changes: [{ value: { messages: [inbound] } }] }], next_offset: 42 });
    }
    assert.equal(request.pathname, '/agent/v1/messages');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      messaging_product: 'whatsapp', to: 'user:1', type: 'text',
      text: { body: 'Review the pending approval: ' + actionUrl },
      context: { message_id: 'wamid.fixt' },
    });
    return Response.json({ messages: [{ id: 'wamid.response' }] });
  });
  const { signal } = new AbortController();
  const batch = await api.updates(undefined, signal);
  assert.ok(batch);
  const state: PollState = {
    agent: batch.agent, offset: batch.offset, history: {},
    inbox: batch.messages.map(message => ({ message, phase: 'new' })),
  };
  const save = () => writeData('poller.enc', state);
  await save();
  await processNext(state, save, (message, history) => respond(
    [...history, { role: 'user', content: message.text!.body }], signal, model,
  ), (message, text) => api.reply(message, text, signal));
  assert.deepEqual(requests, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  assert.deepEqual(await readData('poller.enc'), JSON.parse(JSON.stringify(state)));
  assert.equal(state.offset, 42);
  assert.equal(state.inbox.length, 0);
  assert.equal(state.history['user:1'].length, 1);
  assert.ok(!(await readFile(join(directory, 'poller.enc'))).includes(Buffer.from(actionUrl)));
});
