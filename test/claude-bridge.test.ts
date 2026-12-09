import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { agentConfig, DEFAULT_CLAUDE_MODEL } from '../src/claude-managed/agent-config.ts';
import { Bridge, splitWhatsAppText, type Settings, type Storage } from '../src/claude-managed/bridge.ts';
import { MentaSetup, mentaVaultKey, recordSetupOrigin, setupOriginKey } from '../src/claude-managed/menta-setup.ts';
import { mentaEndpoint, mentaIssuer, mentaResourceMetadata, mentaScope, mentaTokenEndpoint } from '../src/menta-config.ts';

function inMemoryStorage() {
  const values = new Map<string, unknown>();
  const alarms: number[] = [];
  return {
    alarms,
    async get<T>(key: string) { return structuredClone(values.get(key)) as T | undefined; },
    async put<T>(key: string, value: T) { values.set(key, structuredClone(value)); },
    async delete(key: string) { return values.delete(key); },
    async getAlarm() { return alarms.at(-1) ?? null; },
    async setAlarm(time: number) { alarms.push(time); },
  };
}

function fastClock(t: TestContext, now = Date.now()) {
  t.mock.timers.enable({ apis: ['Date'], now });
  return {
    sleep: async (ms: number) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(Math.min(Math.max(1, ms), 50));
    },
  };
}

function createBridge(
  t: TestContext,
  storage: Storage,
  bridgeSettings: Settings,
  fetcher?: typeof fetch,
  clock?: { sleep: (ms: number) => Promise<void> },
) {
  return new Bridge(storage, bridgeSettings, fetcher, clock ?? fastClock(t));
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
  assert.equal(config.model, DEFAULT_CLAUDE_MODEL);
  assert.deepEqual(config.mcp_servers, []);
  assert.deepEqual(config.tools, []);

  const customModel = agentConfig(undefined, ' claude-opus-4-6 ');
  assert.equal(customModel.model, 'claude-opus-4-6');
});

test('wires optional CLAUDE_MODEL override into created sessions', async t => {
  const storage = inMemoryStorage();
  const clock = fastClock(t);
  let sessionAgent: unknown;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/v1/agents') return Response.json({ id: 'agent_fixture' });
    if (url.pathname === '/v1/environments') return Response.json({ id: 'env_fixture' });
    if (url.pathname === '/v1/sessions') {
      sessionAgent = (await request.json() as { agent: unknown }).agent;
      return Response.json({ id: 'session_model' });
    }
    if (url.pathname.endsWith('/updates')) return new Response(null, { status: 204 });
    return Response.json({ data: [], next_page: null });
  };
  const worker = createBridge(t, storage, { ...settings, CLAUDE_MODEL: 'claude-opus-4-6' }, fetcher, clock);
  await worker.alarm(150);
  assert.equal(worker.status().sessionId, 'session_model');
  assert.equal((sessionAgent as { model?: string }).model, 'claude-opus-4-6');
});

test('logs only sanitized error type when Menta setup fails', async t => {
  const storage = inMemoryStorage();
  const code = '0123456789abcdef0123456789abcdef';
  await storage.put('menta:pair', { code, expiresAt: Date.now() + 60_000 });
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });
  const secretToken = 'super-secret-token-value';
  const setup = new MentaSetup(storage, settings.ANTHROPIC_API_KEY, async () => {
    const err = new TypeError('failed with ' + secretToken);
    throw err;
  });
  const res = await setup.handle(new Request('https://agent.example/menta/start', {
    method: 'POST',
    headers: { origin: 'https://agent.example', cookie: '__Host-menta-pair=' + code },
  }));
  assert.equal(res.status, 502);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0], 'Menta setup failed: TypeError');
  assert.ok(!warnings[0].includes(secretToken));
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

test('forwards messages, relays replies, and retains the same session and cursor after restart', { timeout: 10_000 }, async t => {
  const clock = fastClock(t);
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
  const worker = createBridge(t, storage, workerSettings, fetcher, clock);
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

  const restarted = createBridge(t, storage, workerSettings, fetcher, clock);
  await restarted.alarm(1100);
  assert.deepEqual(calls, { polls: 1, inputs: 1, replies: 1, agents: 1, environments: 1, sessions: 1 });
  assert.equal(restarted.status().sessionId, 'session_fixture');
});

test('recognizes an uncertain input already recorded by Anthropic without resending it', async t => {
  const clock = fastClock(t);
  const storage = inMemoryStorage();
  const time = Date.now();
  const message = { id: 'wamid.previous', type: 'text', from: 'user:1', text: { body: 'Hello' } };
  await storage.put('bridge', {
    startedAt: time, sessionId: 'session_fixture', offset: 5, pollAfter: time + 30_000,
    batch: { offset: 6, position: 0, messages: [message] },
    handoff: { session: 'session_fixture' },
  });
  let reconciliations = 0;
  const worker = createBridge(t, storage, settings, async (input, init) => {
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
  }, clock);
  await worker.alarm(350);
  assert.equal(reconciliations, 1);
  assert.equal(worker.status().offset, 6);
  assert.equal((await storage.get<{ handoff?: unknown }>('bridge'))?.handoff, undefined);
});

for (const accepted of [false, true]) {
  test(`does a fresh history scan after the reconciliation deadline with an ${accepted ? 'accepted' : 'unsent'} input`, async t => {
    const clock = fastClock(t);
    const storage = inMemoryStorage();
    const time = Date.now();
    await storage.put('bridge', {
      startedAt: time, sessionId: 'session_fixture', sessionHasMentaInstructions: true, offset: 5,
      pollAfter: time + 30_000, sendAfter: time + 500,
      batch: { offset: 6, position: 0, messages: [
        { id: 'wamid.interrupted', type: 'text', from: 'user:1', text: { body: 'Check out this item' } },
        { id: 'wamid.next', type: 'text', from: 'user:1', text: { body: 'Hello' } },
      ] },
      handoff: { session: 'session_fixture', page: 'old-page', expiresAt: time - 1 },
    });
    const historyPages: (string | null)[] = [];
    const notices: { body: string; quotedId: string }[] = [];
    const inputs: string[] = [];
    const worker = createBridge(t, storage, settings, async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith('/statuses')) return Response.json({});
      if (url.pathname.endsWith('/messages')) {
        const reply = await request.json() as { text: { body: string }; context: { message_id: string } };
        assert.deepEqual(inputs, ['WhatsApp delivery reference: wamid.next']);
        notices.push({ body: reply.text.body, quotedId: reply.context.message_id });
        return Response.json({});
      }
      assert.equal(url.pathname, '/v1/sessions/session_fixture/events');
      if (request.method === 'POST') {
        const body = await request.json() as { events: { content: { text: string }[] }[] };
        inputs.push(body.events[0].content[0].text);
        return Response.json({ data: [{ type: 'user.message', id: 'next' }] });
      }
      if (url.searchParams.getAll('types[]').includes('user.message')) {
        historyPages.push(url.searchParams.get('page'));
        return Response.json({ next_page: null, data: accepted ? [{
          id: 'accepted', type: 'user.message',
          content: [{ type: 'text', text: 'WhatsApp delivery reference: wamid.interrupted' }],
        }] : [] });
      }
      return Response.json({ next_page: null, data: [] });
    }, clock);
    await worker.alarm(1500);
    assert.deepEqual(historyPages, [null]);
    assert.deepEqual(inputs, ['WhatsApp delivery reference: wamid.next']);
    assert.equal(worker.status().offset, 6);
    assert.equal(worker.status().sessionId, 'session_fixture');
    assert.equal(notices.length, accepted ? 0 : 1);
    if (!accepted) {
      assert.equal(notices[0].quotedId, 'wamid.interrupted');
      assert.match(notices[0].body, /couldn’t confirm that this request reached the assistant/);
    }
  });
}

for (const recoveryNoticeQueued of [false, true]) {
  test(`recovers an interrupted WhatsApp ${recoveryNoticeQueued ? 'delivery notice' : 'reply'} without replaying it`, async t => {
    const clock = fastClock(t);
    const storage = inMemoryStorage();
    const time = Date.now();
    await storage.put('bridge', {
      startedAt: time, sessionId: 'session_fixture', offset: 6, pollAfter: time + 30_000,
      recipient: { id: 'wamid.fixture', type: 'text', from: 'user:1', text: { body: 'Hello' } },
      outbox: { eventId: 'reply', chunks: ['Possibly delivered'], position: 0, sending: true, recoveryNoticeQueued },
    });
    const messages: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith('/messages')) {
        const reply = await request.json() as { to: string; text: { body: string } };
        assert.equal(reply.to, 'user:1');
        messages.push(reply.text.body);
        return Response.json({});
      }
      assert.equal(url.pathname, '/v1/sessions/session_fixture/events');
      return Response.json({ data: [], next_page: null });
    };
    await createBridge(t, storage, settings, fetcher, clock).alarm(250);
    await createBridge(t, storage, settings, fetcher, clock).alarm(250);
    const state = await storage.get<{ outbox?: unknown; lastRelayedEventId?: string }>('bridge');
    assert.equal(state?.outbox, undefined);
    assert.equal(state?.lastRelayedEventId, 'reply');
    assert.equal(messages.length, recoveryNoticeQueued ? 0 : 1);
    if (!recoveryNoticeQueued) assert.match(messages[0], /A reply may have been interrupted/);
  });
}

for (const historyGone of [false, true]) {
  test(`recovers an uncertain input when the old session history is ${historyGone ? 'unavailable' : 'missing its delivery reference'}`, async t => {
    const clock = fastClock(t);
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
    const worker = createBridge(t, storage, settings, fetcher, clock);
    await worker.alarm(250);
    const restarted = createBridge(t, storage, settings, fetcher, clock);
    await restarted.alarm(250);
    await restarted.alarm(250);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /could confirm delivery of this request/);
    assert.deepEqual(inputs, []);
    assert.equal(restarted.status().sessionId, 'session_new');
    assert.equal(restarted.status().offset, 6);
  });
}

test('rescans history after termination when an earlier read did not see the accepted input', async t => {
  const clock = fastClock(t);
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
  await createBridge(t, storage, settings, fetcher, clock).alarm(1000);
  const restarted = createBridge(t, storage, settings, fetcher, clock);
  await restarted.alarm(250);
  await restarted.alarm(250);
  assert.deepEqual(historyPages, ['before_termination', null]);
  assert.deepEqual(unexpectedPosts, []);
  assert.equal(restarted.status().sessionId, 'session_new');
  assert.equal(restarted.status().offset, 6);
});

test('relays a single notice when Claude exhausts its turn retries', async t => {
  const clock = fastClock(t);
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
  await createBridge(t, storage, settings, fetcher, clock).alarm(250);
  await createBridge(t, storage, settings, fetcher, clock).alarm(250);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /finish processing one or more recent messages/);
  assert.equal((await storage.get<{ lastRelayedEventId?: string }>('bridge'))?.lastRelayedEventId, 'exhausted');
});

test('persists a cooldown on WhatsApp poll replacement without advancing the offset', async t => {
  const clock = fastClock(t);
  const storage = inMemoryStorage();
  await storage.put('bridge', { startedAt: Date.now(), sessionId: 'session_fixture', offset: 11 });
  let polls = 0;
  const worker = createBridge(t, storage, settings, async input => {
    if (String(input).startsWith('https://api.whatsapp.com')) {
      polls++;
      return Response.json({}, { status: 409 });
    }
    return Response.json({ data: [] });
  }, clock);
  const start = Date.now();
  await worker.alarm(200);
  const state = await storage.get<{ pollAfter: number }>('bridge');
  assert.equal(polls, 1);
  assert.equal(worker.status().offset, 11);
  assert.match(worker.status().lastError!, /HTTP 409/);
  assert.ok(state && state.pollAfter >= start + 30_000);
});

test('replaces a terminated session and keeps the WhatsApp cursor', async t => {
  const clock = fastClock(t);
  const storage = inMemoryStorage();
  const time = Date.now();
  await storage.put('bridge', {
    startedAt: time, sessionId: 'session_old', offset: 48, pollAfter: time + 30_000,
    agentId: 'agent_fixture', environmentId: 'env_fixture',
  });
  let sessionsCreated = 0;
  const worker = createBridge(t, storage, settings, async (input, init) => {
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
  }, clock);
  await worker.alarm(250);
  await worker.alarm(250);
  assert.equal(sessionsCreated, 1);
  assert.equal(worker.status().sessionId, 'session_new');
  assert.equal(worker.status().offset, 48);
});

test('links Menta from a chat reply and waits for the latest input before switching sessions', { timeout: 10_000 }, async t => {
  const clock = fastClock(t);
  const storage = inMemoryStorage();
  const origin = 'https://agent.example';
  const callback = origin + '/menta/callback';
  const authorize = 'https://menta.crossmint.com/oauth/authorize';
  const registration = mentaIssuer + '/v1/oauth2/register';
  const time = Date.now();
  const processedAt = new Date(time).toISOString();
  const latestInputAt = new Date(time + 1000).toISOString();
  const finalReplyAt = new Date(time + 2000).toISOString();
  const finalIdleAt = new Date(time + 3000).toISOString();
  const sha256 = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('base64url');
  await storage.put('bridge', {
    startedAt: time, sessionId: 'session_old', offset: 42, pollAfter: time + 30_000,
    agentId: 'agent_fixture', environmentId: 'env_fixture', sessionHasMentaInstructions: true,
    lastInputEventId: 'latest-input', recipient: { id: 'wamid.shopping', from: 'user:1' },
  });
  const workersOrigin = 'https://agent.example.workers.dev';
  await recordSetupOrigin(storage, workersOrigin);
  assert.equal(await storage.get(setupOriginKey), workersOrigin);
  let invite = '';
  let verifierChallenge = '';
  let tokens = 0;
  let sessions = 0;
  let inputState: 'queued' | 'starting' | 'running' | 'finished' = 'queued';
  let finalReplies = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    switch (url.href) {
      case mentaResourceMetadata.href:
        return Response.json({ resource: mentaEndpoint, authorization_servers: [mentaIssuer] });
      case mentaIssuer + '/.well-known/oauth-authorization-server':
        return Response.json({
          issuer: mentaIssuer, authorization_endpoint: authorize, token_endpoint: mentaTokenEndpoint,
          registration_endpoint: registration, response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        });
      case registration: {
        const params = await request.json() as Record<string, unknown>;
        assert.deepEqual(params.redirect_uris, [callback]);
        assert.equal(params.token_endpoint_auth_method, 'none');
        return Response.json({ ...params, client_id: 'menta-client' });
      }
      case mentaTokenEndpoint: {
        const params = new URLSearchParams(await request.text());
        assert.equal(params.get('code'), 'menta-code');
        assert.equal(params.get('redirect_uri'), callback);
        assert.equal(await sha256(params.get('code_verifier')!), verifierChallenge);
        tokens++;
        return Response.json({
          access_token: 'menta-access-fixture', token_type: 'Bearer',
          refresh_token: 'menta-refresh-fixture', expires_in: 3600,
        });
      }
    }
    if (url.origin === 'https://api.whatsapp.com') {
      assert.ok(url.pathname.endsWith('/messages'));
      const message = await request.json() as { to: string; text: { body: string } };
      assert.equal(message.to, 'user:1');
      if (message.text.body === 'Here is the last reply from the old session.') {
        finalReplies++;
        return Response.json({});
      }
      const [text, link] = message.text.body.split('\n');
      assert.equal(text, 'Sign in to Menta to continue.');
      assert.match(link, /^https:\/\/agent\.example\/menta\/connect\/[a-f0-9]{32}$/);
      invite = link;
      return Response.json({});
    }
    switch (url.pathname) {
      case '/v1/vaults':
        return Response.json({ id: 'vlt_fixture' });
      case '/v1/vaults/vlt_fixture/credentials': {
        const params = await request.json() as { auth: Record<string, unknown> };
        assert.equal(params.auth.type, 'mcp_oauth');
        assert.equal(params.auth.mcp_server_url, mentaEndpoint);
        assert.equal(params.auth.access_token, 'menta-access-fixture');
        assert.deepEqual(params.auth.refresh, {
          token_endpoint: mentaTokenEndpoint, client_id: 'menta-client', refresh_token: 'menta-refresh-fixture',
          resource: mentaEndpoint, token_endpoint_auth: { type: 'none' },
        });
        return Response.json({ id: 'vcrd_fixture' });
      }
      case '/v1/sessions/session_old/events':
        if (url.searchParams.get('order') === 'desc') {
          if (inputState === 'starting') inputState = 'running';
          return Response.json({
            data: [{ id: 'latest-input', processed_at: inputState === 'queued' ? null : latestInputAt }],
          });
        }
        if (!invite) {
          await recordSetupOrigin(storage, origin);
          await recordSetupOrigin(storage, workersOrigin);
          assert.equal(await storage.get(setupOriginKey), origin);
        }
        return Response.json({ data: [{
          id: 'shopping-reply', type: 'agent.message', processed_at: processedAt,
          content: [{ type: 'text', text: 'Sign in to Menta to continue.\n[CONNECT_MENTA]' }],
        }, {
          id: 'previous-idle', type: 'session.status_idle', processed_at: processedAt,
          stop_reason: { type: 'end_turn' },
        }, ...(inputState === 'finished' ? [{
          id: 'final-reply', type: 'agent.message', processed_at: finalReplyAt,
          content: [{ type: 'text', text: 'Here is the last reply from the old session.' }],
        }, {
          id: 'final-idle', type: 'session.status_idle', processed_at: finalIdleAt,
          stop_reason: { type: 'end_turn' },
        }] : [])] });
      case '/v1/sessions': {
        sessions++;
        assert.equal(inputState, 'finished', 'wait for the idle event after the latest input');
        assert.equal(finalReplies, 1, 'relay the last reply before replacing the session');
        const params = await request.json() as { agent: { mcp_servers: unknown; system: string }; vault_ids: string[] };
        assert.deepEqual(params.vault_ids, ['vlt_fixture']);
        assert.deepEqual(params.agent.mcp_servers, [{ type: 'url', name: 'menta', url: mentaEndpoint }]);
        assert.match(params.agent.system, /Menta is the built-in shopping integration/);
        return Response.json({ id: 'session_new' });
      }
      case '/v1/sessions/session_new/events':
        return Response.json({ data: [] });
      default:
        assert.fail('Unexpected request ' + url.pathname);
    }
  };
  await createBridge(t, storage, settings, fetcher, clock).alarm(150);
  assert.ok(invite);
  const setup = new MentaSetup(storage, settings.ANTHROPIC_API_KEY, fetcher);
  const landing = await setup.handle(new Request(invite));
  assert.equal(landing.status, 200);
  assert.ok(landing.headers.get('Content-Security-Policy')?.includes("form-action 'self' " + new URL(authorize).origin + ';'));
  assert.equal((await setup.handle(new Request(invite))).status, 200, 'link previews cannot use up the invite');
  const cookie = landing.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await setup.handle(new Request(origin + '/menta/start', {
    method: 'POST', headers: { cookie, origin: 'https://other.example' },
  }))).status, 403);
  const start = await setup.handle(new Request(origin + '/menta/start', { method: 'POST', headers: { origin, cookie } }));
  assert.equal(start.status, 303);
  assert.equal((await setup.handle(new Request(invite))).status, 400, 'invitation is consumed after OAuth starts');
  const authUrl = new URL(start.headers.get('location')!);
  assert.equal(authUrl.searchParams.get('scope'), mentaScope);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  verifierChallenge = authUrl.searchParams.get('code_challenge')!;
  const request = new Request(callback + '?code=menta-code&state=' + authUrl.searchParams.get('state'), { headers: { cookie } });
  assert.equal((await setup.handle(new Request(request.url))).status, 400, 'callback requires the paired browser');
  assert.equal((await setup.handle(new Request(callback + '?code=menta-code&state=invalid', { headers: { cookie } }))).status, 400);
  assert.equal((await setup.handle(request)).status, 200);
  assert.equal((await setup.handle(request)).status, 400, 'callback cannot be replayed');
  assert.equal(tokens, 1);
  assert.equal(await storage.get(mentaVaultKey), 'vlt_fixture');
  const stored = await storage.get<Record<string, unknown>>('bridge');
  await storage.put('bridge', { ...stored, sendAfter: 0 });
  const bridge = createBridge(t, storage, settings, fetcher, clock);
  await bridge.alarm(150);
  assert.equal(bridge.status().sessionId, 'session_old');
  inputState = 'starting';
  await bridge.alarm(150);
  assert.equal(sessions, 0, 'processing the input is insufficient while the reply and idle event are still pending');
  assert.equal(bridge.status().sessionId, 'session_old');
  inputState = 'finished';
  await bridge.alarm(150);
  assert.equal(bridge.status().sessionId, 'session_new');
  assert.equal(bridge.status().offset, 42);
  await createBridge(t, storage, settings, fetcher, clock).alarm(150);
  assert.equal(sessions, 1, 'redeploy does not replace the new session again');
});
