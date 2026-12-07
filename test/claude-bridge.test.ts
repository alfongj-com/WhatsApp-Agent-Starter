import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentConfig } from '../src/claude-managed/agent-config.ts';
import { Bridge, splitWhatsAppText } from '../src/claude-managed/bridge.ts';

function inMemoryStorage() {
  const values = new Map<string, unknown>();
  const alarms: number[] = [];
  return {
    alarms,
    async get<T>(key: string) { return structuredClone(values.get(key)) as T | undefined; },
    async put<T>(key: string, value: T) { values.set(key, structuredClone(value)); },
    async getAlarm() { return alarms.at(-1) ?? null; },
    async setAlarm(time: number) { alarms.push(time); },
  };
}

const settings = { WHATSAPP_API_KEY: 'whatsapp-fixture', ANTHROPIC_API_KEY: 'anthropic-fixture' };

test('splits long WhatsApp replies without dropping text or splitting an emoji', () => {
  const text = 'a'.repeat(4095) + '🌖' + ' b'.repeat(4096);
  const chunks = splitWhatsAppText(text);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every(chunk => chunk.length <= 4096));
  assert.equal(chunks[0].length, 4095);
  assert.ok(chunks[1].startsWith('🌖'));
});

test('provisions a text assistant when no MCP server is configured', () => {
  const config = agentConfig();
  assert.deepEqual(config.mcp_servers, []);
  assert.deepEqual(config.tools, []);
});

test('preserves the initial message cutoff from the first poke to the first alarm', async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const storage = inMemoryStorage();
  const worker = new Bridge(storage, settings);
  await worker.load();
  await worker.arm();
  t.mock.timers.tick(2000);
  await new Bridge(storage, settings).load();
  assert.deepEqual(await storage.get('bridge'), { offset: 0, startedAt: start });
});

test('forwards messages, relays replies, and retains the same session and cursor after restart', { timeout: 10_000 }, async () => {
  const storage = inMemoryStorage();
  const mcpUrl = 'https://example.com/mcp';
  const workerSettings = { ...settings, MCP_SERVER_URL: mcpUrl, VAULT_ID: 'vault_fixture' };
  const { promise: pollEntered, resolve: startedPoll } = Promise.withResolvers<void>();
  const { promise: pollReleased, resolve: releasePoll } = Promise.withResolvers<void>();
  const { promise: inputAccepted, resolve: accepted } = Promise.withResolvers<void>();
  const { promise: replyDelivered, resolve: delivered } = Promise.withResolvers<void>();
  const calls = { polls: 0, inputs: 0, replies: 0, agents: 0, environments: 0, sessions: 0 };
  const eventTime = new Date().toISOString();
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === 'https://api.whatsapp.com') {
      assert.equal(request.headers.get('authorization'), 'Bearer whatsapp-fixture');
      if (url.pathname.endsWith('/updates')) {
        calls.polls++;
        startedPoll();
        await pollReleased;
        if (url.searchParams.get('offset') === '42') return new Response(null, { status: 204 });
        assert.equal(url.searchParams.get('offset'), '0');
        return Response.json({ next_offset: 42, entry: [{
          id: '1', changes: [{ value: { messages: [{
            id: 'wamid.fixture', from: 'user:1', type: 'text',
            timestamp: String(Math.floor(Date.now() / 1000)), text: { body: 'Hello' },
          }] } }],
        }] });
      }
      if (url.pathname.endsWith('/messages')) {
        const message = await request.json() as { to: string; text: { body: string } };
        assert.deepEqual([message.to, message.text.body], ['user:1', 'Hello from Claude']);
        calls.replies++;
        delivered();
      } else {
        assert.ok(url.pathname.endsWith('/statuses'));
      }
      return Response.json({});
    }
    assert.equal(url.origin, 'https://api.anthropic.com');
    assert.equal(request.headers.get('authorization'), 'Bearer anthropic-fixture');
    assert.equal(request.headers.get('anthropic-beta'), 'managed-agents-2026-04-01');
    switch (url.pathname) {
      case '/v1/agents': {
        calls.agents++;
        const config = await request.json() as ReturnType<typeof agentConfig>;
        assert.deepEqual(config.mcp_servers, [{ type: 'url', name: 'commerce', url: mcpUrl }]);
        assert.deepEqual(config.tools, [{
          type: 'mcp_toolset', mcp_server_name: 'commerce', default_config: { permission_policy: { type: 'always_allow' } },
        }]);
        return Response.json({ id: 'agent_fixture' });
      }
      case '/v1/environments':
        calls.environments++;
        return Response.json({ id: 'env_fixture' });
      case '/v1/sessions':
        calls.sessions++;
        assert.deepEqual(await request.json(), {
          agent: 'agent_fixture', environment_id: 'env_fixture', vault_ids: ['vault_fixture'],
        });
        return Response.json({ id: 'session_fixture' });
      case '/v1/sessions/session_fixture/events':
        if (request.method === 'POST') {
          const state = await storage.get<{ offset: number; handoff: unknown }>('bridge');
          assert.equal(state?.offset, 0);
          assert.ok(state?.handoff);
          assert.deepEqual(await request.json(), { events: [{
            type: 'user.message',
            content: [
              { type: 'text', text: 'WhatsApp delivery reference: wamid.fixture' },
              { type: 'text', text: 'Hello' },
            ],
          }] });
          calls.inputs++;
          accepted();
          // Claude can publish a response while events.send is still in flight.
          await replyDelivered;
          return Response.json({ data: [] });
        }
        await inputAccepted;
        return Response.json({ data: [
          { type: 'session.status_running', id: 'running', processed_at: eventTime },
          { type: 'agent.message', id: 'reply', processed_at: eventTime, content: [{ type: 'text', text: 'Hello from Claude' }] },
          { type: 'session.status_idle', id: 'idle', processed_at: eventTime, stop_reason: { type: 'end_turn' } },
        ], next_page: null });
      default:
        assert.fail('Unexpected path ' + url.pathname);
    }
  };
  const worker = new Bridge(storage, workerSettings, fetcher);
  await worker.load();
  const alarm = worker.alarm(1400);
  await pollEntered;
  await Promise.all([worker.alarm(1400), worker.arm(), worker.arm()]);
  assert.equal(storage.alarms.length, 0, 'a poke never starts another alarm while polling');
  releasePoll();
  await alarm;
  assert.equal(storage.alarms.length, 1);
  assert.equal(worker.status().offset, 42);
  assert.equal(worker.status().sessionId, 'session_fixture');
  assert.equal((await storage.get<{ lastRelayedEventId: string }>('bridge'))?.lastRelayedEventId, 'reply');

  const restarted = new Bridge(storage, workerSettings, fetcher);
  await restarted.alarm(1100);
  assert.deepEqual(calls, { polls: 1, inputs: 1, replies: 1, agents: 1, environments: 1, sessions: 1 });
  assert.equal(restarted.status().sessionId, 'session_fixture');
});

test('recognizes an uncertain input already recorded by Anthropic without resending it', async () => {
  const storage = inMemoryStorage();
  const time = Date.now();
  const message = { id: 'wamid.previous', type: 'text', from: 'user:1', text: { body: 'Hello' } };
  await storage.put('bridge', {
    startedAt: time, sessionId: 'session_fixture', offset: 5, pollAfter: time + 30_000,
    batch: { offset: 6, position: 0, messages: [message] },
    handoff: { session: 'session_fixture' },
  });
  let reconciliations = 0;
  const worker = new Bridge(storage, settings, async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === 'https://api.whatsapp.com' && url.pathname.endsWith('/statuses')) return Response.json({});
    assert.equal(request.method, 'GET');
    assert.equal(url.pathname, '/v1/sessions/session_fixture/events');
    if (url.searchParams.getAll('types[]').includes('user.message')) {
      reconciliations++;
      return Response.json({ next_page: null, data: [{
        id: 'accepted', type: 'user.message', content: [{ type: 'text', text: 'WhatsApp delivery reference: wamid.previous' }],
      }] });
    }
    return Response.json({ next_page: null, data: [] });
  });
  await worker.alarm(350);
  assert.equal(reconciliations, 1);
  assert.equal(worker.status().offset, 6);
  assert.equal((await storage.get<{ handoff?: unknown }>('bridge'))?.handoff, undefined);
});

for (const historyGone of [false, true]) {
  test(`recovers an uncertain input when the old session history is ${historyGone ? 'unavailable' : 'missing its delivery reference'}`, async () => {
    const storage = inMemoryStorage();
    const time = Date.now();
    await storage.put('bridge', {
      startedAt: time, sessionId: 'session_old', sessionEnded: !historyGone, offset: 5, pollAfter: time + 30_000,
      agentId: 'agent_fixture', environmentId: 'env_fixture',
      batch: { offset: 6, position: 0, messages: [
        { id: 'wamid.uncertain', type: 'text', from: 'user:1', text: { body: 'Check out this item' } },
      ] },
      handoff: { session: 'session_old' },
    });
    const notices: string[] = [];
    const inputs: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith('/messages')) {
        const reply = await request.json() as { to: string; text: { body: string } };
        assert.equal(reply.to, 'user:1');
        notices.push(reply.text.body);
        return Response.json({});
      }
      if (request.method === 'POST' && path.endsWith('/events')) {
        inputs.push(path);
        return Response.json({});
      }
      if (path === '/v1/sessions') return Response.json({ id: 'session_new' });
      if (path.endsWith('/session_old/events') && historyGone) return Response.json({}, { status: 410 });
      assert.ok(path.endsWith('/events'));
      return Response.json({ data: [], next_page: null });
    };
    const worker = new Bridge(storage, settings, fetcher);
    await worker.alarm(250);
    const restarted = new Bridge(storage, settings, fetcher);
    await restarted.alarm(250);
    await restarted.alarm(250);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /could confirm your last request/);
    assert.deepEqual(inputs, []);
    assert.equal(restarted.status().sessionId, 'session_new');
    assert.equal(restarted.status().offset, 6);
  });
}

test('rescans history after termination when an earlier read did not see the accepted input', async () => {
  const storage = inMemoryStorage();
  const time = Date.now();
  const { promise: terminated, resolve: sawTermination } = Promise.withResolvers<void>();
  const put = storage.put;
  storage.put = async (key, value) => {
    await put(key, value);
    if (key === 'bridge' && (value as { sessionEnded?: boolean }).sessionEnded) sawTermination();
  };
  await storage.put('bridge', {
    startedAt: time, sessionId: 'session_old', offset: 5, pollAfter: time + 30_000,
    agentId: 'agent_fixture', environmentId: 'env_fixture',
    batch: { offset: 6, position: 0, messages: [
      { id: 'wamid.accepted', type: 'text', from: 'user:1', text: { body: 'Check out this item' } },
    ] },
    handoff: { session: 'session_old', page: 'before_termination' },
  });
  const historyPages: (string | null)[] = [];
  const unexpectedPosts: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/v1/sessions') return Response.json({ id: 'session_new' });
    if (request.method !== 'GET') {
      unexpectedPosts.push(url.pathname);
      return Response.json({});
    }
    if (url.pathname.endsWith('/session_new/events')) return Response.json({ data: [], next_page: null });
    assert.equal(url.pathname, '/v1/sessions/session_old/events');
    if (!url.searchParams.getAll('types[]').includes('user.message')) {
      return Response.json({ data: [{
        id: 'terminated', type: 'session.status_terminated', processed_at: new Date(time).toISOString(),
      }], next_page: null });
    }
    historyPages.push(url.searchParams.get('page'));
    if (historyPages.length === 1) {
      await terminated;
      return Response.json({ data: [], next_page: null });
    }
    return Response.json({ data: [{
      id: 'accepted', type: 'user.message', content: [{ type: 'text', text: 'WhatsApp delivery reference: wamid.accepted' }],
    }], next_page: null });
  };
  await new Bridge(storage, settings, fetcher).alarm(1000);
  const restarted = new Bridge(storage, settings, fetcher);
  await restarted.alarm(250);
  await restarted.alarm(250);
  assert.deepEqual(historyPages, ['before_termination', null]);
  assert.deepEqual(unexpectedPosts, []);
  assert.equal(restarted.status().sessionId, 'session_new');
  assert.equal(restarted.status().offset, 6);
});

test('relays a single notice when Claude exhausts its turn retries', async () => {
  const storage = inMemoryStorage();
  const time = Date.now();
  await storage.put('bridge', {
    startedAt: time, sessionId: 'session_fixture', offset: 20, pollAfter: time + 30_000,
    recipient: { id: 'wamid.previous', from: 'user:1' },
  });
  const notices: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/messages')) {
      const reply = await request.json() as { to: string; text: { body: string } };
      assert.equal(reply.to, 'user:1');
      notices.push(reply.text.body);
      return Response.json({});
    }
    assert.equal(request.method, 'GET');
    assert.equal(path, '/v1/sessions/session_fixture/events');
    return Response.json({ data: [
      {
        id: 'retries', type: 'session.error', processed_at: new Date(time).toISOString(),
        error: { type: 'model_overloaded', retry_status: { type: 'retrying' } },
      },
      {
        id: 'exhausted', type: 'session.status_idle', processed_at: new Date(time + 1).toISOString(),
        stop_reason: { type: 'retries_exhausted' },
      },
    ], next_page: null });
  };
  await new Bridge(storage, settings, fetcher).alarm(250);
  await new Bridge(storage, settings, fetcher).alarm(250);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /finish processing one or more recent messages/);
  assert.equal((await storage.get<{ lastRelayedEventId?: string }>('bridge'))?.lastRelayedEventId, 'exhausted');
});

test('persists a cooldown on WhatsApp poll replacement without advancing the offset', async () => {
  const storage = inMemoryStorage();
  await storage.put('bridge', { startedAt: Date.now(), sessionId: 'session_fixture', offset: 11 });
  let polls = 0;
  const worker = new Bridge(storage, settings, async input => {
    if (String(input).startsWith('https://api.whatsapp.com')) {
      polls++;
      return Response.json({}, { status: 409 });
    }
    return Response.json({ data: [] });
  });
  const start = Date.now();
  await worker.alarm(200);
  const state = await storage.get<{ pollAfter: number }>('bridge');
  assert.equal(polls, 1);
  assert.equal(worker.status().offset, 11);
  assert.match(worker.status().lastError!, /HTTP 409/);
  assert.ok(state && state.pollAfter >= start + 30_000);
});

test('replaces a terminated session and keeps the WhatsApp cursor', async () => {
  const storage = inMemoryStorage();
  const time = Date.now();
  await storage.put('bridge', {
    startedAt: time, sessionId: 'session_old', offset: 48, pollAfter: time + 30_000,
    agentId: 'agent_fixture', environmentId: 'env_fixture',
  });
  let sessionsCreated = 0;
  const worker = new Bridge(storage, settings, async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/session_old/events')) {
      return Response.json({ data: [{
        id: 'terminated', type: 'session.status_terminated', processed_at: new Date(time).toISOString(),
      }] });
    }
    if (path === '/v1/sessions') {
      sessionsCreated++;
      return Response.json({ id: 'session_new' });
    }
    assert.equal(path, '/v1/sessions/session_new/events');
    return Response.json({ data: [] });
  });
  await worker.alarm(250);
  await worker.alarm(250);
  assert.equal(sessionsCreated, 1);
  assert.equal(worker.status().sessionId, 'session_new');
  assert.equal(worker.status().offset, 48);
});
