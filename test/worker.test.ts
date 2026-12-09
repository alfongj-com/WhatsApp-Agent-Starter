import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { Settings } from '../src/claude-managed/bridge.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    return nextResolve(specifier, context);
  },
});

type BridgeStub = {
  fetch(request: Request): Promise<Response>;
  poke(): Promise<void>;
  status(): Promise<{ offset: number; sessionId: string | null; lastPollTime: string | null; lastError: string | null }>;
  rememberSetupOrigin(origin: string): Promise<void>;
};

type WorkerEnv = Settings & {
  BRIDGE: {
    idFromName(name: string): string;
    get(id: string): BridgeStub;
  };
};

type MockDurableObjectState = {
  storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    getAlarm(): Promise<number | null>;
    setAlarm(time: number): Promise<void>;
  };
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
};

type WorkerModule = {
  default: {
    fetch(request: Request, env: WorkerEnv): Promise<Response>;
    scheduled(controller: unknown, env: WorkerEnv): Promise<void>;
  };
  WhatsAppBridge: new (ctx: MockDurableObjectState, env: WorkerEnv) => {
    fetch(request: Request): Promise<Response>;
    poke(): Promise<void>;
    status(): { offset: number; sessionId: string | null; lastPollTime: string | null; lastError: string | null };
    rememberSetupOrigin(origin: string): Promise<void>;
    alarm(): Promise<void>;
  };
};

const workerUrl = new URL('../src/claude-managed/worker.ts', import.meta.url).href;
const { default: worker, WhatsAppBridge } = await import(workerUrl) as WorkerModule;

function createMockEnv(overrides: Partial<Settings> = {}) {
  const calls = {
    idNames: [] as string[],
    fetchedPaths: [] as string[],
    pokes: 0,
    origins: [] as string[],
  };
  const stub: BridgeStub = {
    async fetch(request: Request) {
      calls.fetchedPaths.push(request.method + ' ' + new URL(request.url).pathname);
      return new Response('forwarded', { status: 200 });
    },
    async poke() {
      calls.pokes++;
    },
    async status() {
      return { offset: 12, sessionId: 'ses_1', lastPollTime: null, lastError: null };
    },
    async rememberSetupOrigin(origin: string) {
      calls.origins.push(origin);
    },
  };
  const env: WorkerEnv = {
    WHATSAPP_API_KEY: 'wa-key',
    ANTHROPIC_API_KEY: 'anthropic-key',
    ...overrides,
    BRIDGE: {
      idFromName(name: string) {
        calls.idNames.push(name);
        return 'id:' + name;
      },
      get() {
        return stub;
      },
    },
  };
  return { env, calls };
}

function createMockDurableObjectState() {
  const values = new Map<string, unknown>();
  const alarms: number[] = [];
  const ctx: MockDurableObjectState = {
    storage: {
      async get<T>(key: string) { return structuredClone(values.get(key)) as T | undefined; },
      async put<T>(key: string, value: T) { values.set(key, structuredClone(value)); },
      async delete(key: string) { return values.delete(key); },
      async getAlarm() { return alarms.at(-1) ?? null; },
      async setAlarm(time: number) { alarms.push(time); },
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      return fn();
    },
  };
  return { ctx, alarms };
}

test('worker routes Menta setup endpoints to the singleton Durable Object', async () => {
  const { env, calls } = createMockEnv();
  const requests = [
    new Request('https://agent.example/'),
    new Request('https://agent.example/menta/connect/0123456789abcdef0123456789abcdef'),
    new Request('https://agent.example/menta/callback?code=abc&state=xyz'),
    new Request('https://agent.example/menta/start', { method: 'POST' }),
  ];
  for (const request of requests) {
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'forwarded');
  }
  assert.deepEqual(calls.idNames, ['main', 'main', 'main', 'main']);
  assert.deepEqual(calls.fetchedPaths, [
    'GET /',
    'GET /menta/connect/0123456789abcdef0123456789abcdef',
    'GET /menta/callback',
    'POST /menta/start',
  ]);
});

test('worker handles /status with no-store, setup origin capture, and rejects unknown routes', async () => {
  const { env, calls } = createMockEnv();
  const statusRes = await worker.fetch(new Request('https://agent.example/status'), env);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await statusRes.json(), { offset: 12, sessionId: 'ses_1', lastPollTime: null, lastError: null });
  assert.deepEqual(calls.origins, ['https://agent.example']);
  assert.equal(calls.pokes, 1);

  const httpRes = await worker.fetch(new Request('http://agent.example/status'), env);
  assert.equal(httpRes.status, 200);
  assert.deepEqual(calls.origins, ['https://agent.example']);

  const custom = createMockEnv({ MCP_SERVER_URL: 'https://custom.example/mcp' });
  const customStatus = await worker.fetch(new Request('https://agent.example/status'), custom.env);
  assert.equal(customStatus.status, 200);
  assert.deepEqual(custom.calls.origins, []);

  for (const request of [
    new Request('https://agent.example/unknown'),
    new Request('https://agent.example/status', { method: 'POST' }),
    new Request('https://agent.example/', { method: 'POST' }),
    new Request('https://agent.example/menta/start', { method: 'GET' }),
  ]) {
    const res = await worker.fetch(request, env);
    assert.equal(res.status, 404);
  }
});

test('worker scheduled trigger pokes the singleton Durable Object', async () => {
  const { env, calls } = createMockEnv();
  await worker.scheduled({}, env);
  assert.deepEqual(calls.idNames, ['main']);
  assert.equal(calls.pokes, 1);
});

test('WhatsAppBridge enforces setup preconditions and serves Menta landing page', async () => {
  const customState = createMockDurableObjectState();
  const customDo = new WhatsAppBridge(customState.ctx, createMockEnv({ MCP_SERVER_URL: 'https://mcp.example' }).env);
  const customRes = await customDo.fetch(new Request('https://agent.example/'));
  assert.equal(customRes.status, 409);

  const missingKeyState = createMockDurableObjectState();
  const missingKeyDo = new WhatsAppBridge(missingKeyState.ctx, createMockEnv({ ANTHROPIC_API_KEY: '  ' }).env);
  const missingKeyRes = await missingKeyDo.fetch(new Request('https://agent.example/'));
  assert.equal(missingKeyRes.status, 503);

  const okState = createMockDurableObjectState();
  const okDo = new WhatsAppBridge(okState.ctx, createMockEnv({ CLAUDE_MODEL: 'claude-opus-4-6' }).env);
  const okRes = await okDo.fetch(new Request('https://agent.example/'));
  assert.equal(okRes.status, 200);
  assert.match(await okRes.text(), /Connect Menta/);
  assert.equal(okState.alarms.length, 1);
});
