import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mentaEndpoint, mentaIssuer } from '../src/menta-config.ts';
import {
  defaultAiModel,
  getAiGatewayApiKey,
  getAiModel,
  getDataDirectory,
  getOptionalAiGatewayApiKey,
  getOptionalWhatsAppApiKey,
  getStorageKey,
  getWhatsAppApiKey,
  isMainModule,
} from '../src/vercel-ai/config.ts';
import { setupOrigin } from '../src/vercel-ai/menta.ts';
import { runPoller } from '../src/vercel-ai/poll.ts';
import { buildSetupCsp, createSetupServer, setupContentSecurityPolicy } from '../src/vercel-ai/setup.ts';
import { readData, writeData } from '../src/vercel-ai/storage.ts';

test('WHATSAPP_API_KEY takes precedence over legacy WHATSAPP_AGENT_API_KEY', () => {
  const env = {
    WHATSAPP_API_KEY: '  primary-key  ',
    WHATSAPP_AGENT_API_KEY: 'legacy-key',
  };
  assert.equal(getWhatsAppApiKey(env), 'primary-key');
  assert.equal(getOptionalWhatsAppApiKey(env), 'primary-key');
});

test('WHATSAPP_AGENT_API_KEY is used as fallback when WHATSAPP_API_KEY is unset or blank', () => {
  assert.equal(getWhatsAppApiKey({ WHATSAPP_AGENT_API_KEY: ' legacy-key ' }), 'legacy-key');
  assert.equal(getWhatsAppApiKey({ WHATSAPP_API_KEY: '   ', WHATSAPP_AGENT_API_KEY: 'legacy-key' }), 'legacy-key');
  assert.equal(getOptionalWhatsAppApiKey({ WHATSAPP_API_KEY: '', WHATSAPP_AGENT_API_KEY: 'legacy-key' }), 'legacy-key');
});

test('missing WhatsApp key throws an actionable error naming both env vars', () => {
  assert.equal(getOptionalWhatsAppApiKey({}), undefined);
  assert.throws(
    () => getWhatsAppApiKey({ WHATSAPP_API_KEY: ' ', WHATSAPP_AGENT_API_KEY: '' }),
    /WHATSAPP_API_KEY.*WHATSAPP_AGENT_API_KEY/,
  );
});

test('AI_GATEWAY_API_KEY validation trims values and throws when missing', () => {
  assert.equal(getAiGatewayApiKey({ AI_GATEWAY_API_KEY: ' gw-key ' }), 'gw-key');
  assert.equal(getOptionalAiGatewayApiKey({}), undefined);
  assert.throws(() => getAiGatewayApiKey({}), /AI_GATEWAY_API_KEY/);
});

test('AI_MODEL defaults to openai/gpt-5.4-mini and respects trimmed overrides', () => {
  assert.equal(getAiModel({}), defaultAiModel);
  assert.equal(getAiModel({ AI_MODEL: '   ' }), 'openai/gpt-5.4-mini');
  assert.equal(getAiModel({ AI_MODEL: '  anthropic/claude-sonnet-4-6  ' }), 'anthropic/claude-sonnet-4-6');
});

test('APP_STORAGE_KEY validates 64-character hex strings and rejects missing or malformed values', () => {
  const hex = randomBytes(32).toString('hex');
  assert.deepEqual(getStorageKey({ APP_STORAGE_KEY: `  ${hex.toUpperCase()}  ` }), Buffer.from(hex, 'hex'));
  assert.throws(() => getStorageKey({}), /APP_STORAGE_KEY.*64-character hex/);
  assert.throws(() => getStorageKey({ APP_STORAGE_KEY: 'not-hex' }), /APP_STORAGE_KEY.*64-character hex/);
  assert.throws(() => getStorageKey({ APP_STORAGE_KEY: hex.slice(0, 62) }), /APP_STORAGE_KEY.*64-character hex/);
});

test('APP_DATA_DIR defaults to .data when unset, preserves empty/whitespace paths, and is read lazily by storage helpers after import', async t => {
  assert.equal(getDataDirectory({}), resolve('.data'));
  assert.equal(getDataDirectory({ APP_DATA_DIR: undefined }), resolve('.data'));
  assert.equal(getDataDirectory({ APP_DATA_DIR: '' }), resolve(''));
  assert.equal(getDataDirectory({ APP_DATA_DIR: '   ' }), resolve('   '));
  assert.equal(getDataDirectory({ APP_DATA_DIR: '  custom-data  ' }), resolve('  custom-data  '));

  const firstDir = await mkdtemp(join(tmpdir(), 'whatsapp-config-a-'));
  const secondDir = await mkdtemp(join(tmpdir(), 'whatsapp-config-b-'));
  const previousDataDir = process.env.APP_DATA_DIR;
  const previousStorageKey = process.env.APP_STORAGE_KEY;
  t.after(async () => {
    if (previousDataDir === undefined) delete process.env.APP_DATA_DIR;
    else process.env.APP_DATA_DIR = previousDataDir;
    if (previousStorageKey === undefined) delete process.env.APP_STORAGE_KEY;
    else process.env.APP_STORAGE_KEY = previousStorageKey;
    await rm(firstDir, { recursive: true, force: true });
    await rm(secondDir, { recursive: true, force: true });
  });

  process.env.APP_STORAGE_KEY = randomBytes(32).toString('hex');
  process.env.APP_DATA_DIR = firstDir;
  assert.equal(getDataDirectory(), resolve(firstDir));
  await writeData('state.enc', { dir: 'first' });

  process.env.APP_DATA_DIR = secondDir;
  assert.equal(getDataDirectory(), resolve(secondDir));
  assert.equal(await readData('state.enc'), undefined);
  await writeData('state.enc', { dir: 'second' });

  assert.deepEqual(await readData('state.enc'), { dir: 'second' });
  assert.ok((await readFile(join(firstDir, 'state.enc'))).length > 28);
  assert.ok((await readFile(join(secondDir, 'state.enc'))).length > 28);

  process.env.APP_DATA_DIR = firstDir;
  assert.deepEqual(await readData('state.enc'), { dir: 'first' });
});

test('isMainModule accurately guards direct CLI execution', () => {
  const thisFile = fileURLToPath(import.meta.url);
  assert.equal(isMainModule(import.meta.url, ['node', thisFile]), true);
  assert.equal(isMainModule(import.meta.url, ['node', '/tmp/other-script.ts']), false);
  assert.equal(isMainModule(import.meta.url, ['node']), false);
});

test('importing poll.ts and setup.ts has no side effects and runPoller validates env before locking', async () => {
  assert.equal(typeof runPoller, 'function');
  assert.equal(typeof createSetupServer, 'function');
  await assert.rejects(() => runPoller({}), /WHATSAPP_API_KEY/);
  await assert.rejects(() => runPoller({ WHATSAPP_API_KEY: 'key' }), /AI_GATEWAY_API_KEY/);
  await assert.rejects(() => runPoller({ WHATSAPP_API_KEY: 'key', AI_GATEWAY_API_KEY: 'gw' }), /APP_STORAGE_KEY/);
});

test('setup CSP derives form-action origins from menta-config.ts and setup page recognizes both WhatsApp key names', async t => {
  const expectedOrigins = [new URL(mentaEndpoint).origin, new URL(mentaIssuer).origin].join(' ');
  assert.equal(
    setupContentSecurityPolicy,
    `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${expectedOrigins}`,
  );
  assert.equal(
    buildSetupCsp('https://custom.example/mcp', 'https://auth.example/oauth'),
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://custom.example https://auth.example",
  );
  assert.equal(
    buildSetupCsp('https://same.example/mcp', 'https://same.example/oauth'),
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://same.example",
  );

  const directory = await mkdtemp(join(tmpdir(), 'whatsapp-setup-test-'));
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

  async function requestHome(env: Record<string, string | undefined>) {
    const { server } = createSetupServer({ env, setupCode: 'fixed-code' });
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const { port } = server.address() as AddressInfo;
    try {
      return await new Promise<{ status: number | undefined; csp: string | string[] | undefined; body: string }>((res, rej) => {
        const req = httpRequest(
          { hostname: '127.0.0.1', port, path: '/', method: 'GET', headers: { host: new URL(setupOrigin).host } },
          response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => res({
              status: response.statusCode,
              csp: response.headers['content-security-policy'],
              body,
            }));
          },
        );
        req.on('error', rej);
        req.end();
      });
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
  }

  const withPrimary = await requestHome({ WHATSAPP_API_KEY: 'new-key', AI_GATEWAY_API_KEY: 'gw-key' });
  assert.equal(withPrimary.status, 200);
  assert.equal(withPrimary.csp, setupContentSecurityPolicy);
  assert.match(withPrimary.body, /<dt>WhatsApp API key<\/dt><dd>Configured<\/dd>/);
  assert.match(withPrimary.body, /<dt>AI Gateway API key<\/dt><dd>Configured<\/dd>/);

  const withLegacy = await requestHome({ WHATSAPP_AGENT_API_KEY: 'legacy-key' });
  assert.equal(withLegacy.status, 200);
  assert.match(withLegacy.body, /<dt>WhatsApp API key<\/dt><dd>Configured<\/dd>/);
  assert.match(withLegacy.body, /<dt>AI Gateway API key<\/dt><dd>Missing<\/dd>/);

  const withMissing = await requestHome({});
  assert.equal(withMissing.status, 200);
  assert.match(withMissing.body, /<dt>WhatsApp API key<\/dt><dd>Missing<\/dd>/);
});
