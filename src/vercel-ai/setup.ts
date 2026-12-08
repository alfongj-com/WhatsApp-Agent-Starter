import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mentaEndpoint, mentaIssuer } from '../menta-config.ts';
import {
  getOptionalAiGatewayApiKey,
  getOptionalWhatsAppApiKey,
  getStorageKey,
  isMainModule,
  type Env,
} from './config.ts';
import { beginMentaSignIn, isMentaConnected, setupOrigin } from './menta.ts';
import { lockWorker } from './storage.ts';

type Flow = Awaited<ReturnType<typeof beginMentaSignIn>>;

export function buildSetupCsp(endpoint = mentaEndpoint, issuer = mentaIssuer): string {
  const formActionOrigins = [...new Set([new URL(endpoint).origin, new URL(issuer).origin])];
  return (
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' " +
    formActionOrigins.join(' ')
  );
}

export const setupContentSecurityPolicy = buildSetupCsp();

async function isSetupAuthorized(request: IncomingMessage, setupCode: string) {
  if (request.headers['content-type'] !== 'application/x-www-form-urlencoded') return false;
  let body = '';
  for await (const chunk of request) {
    body += String(chunk);
    if (body.length > 256) return false;
  }
  const supplied = Buffer.from(new URLSearchParams(body).get('setup_code') ?? '');
  const expected = Buffer.from(setupCode);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function display(response: ServerResponse, status: number, body: string) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><html lang="en"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>WhatsApp Agent Starter</title>' +
    '<style>body{font:1rem/1.6 system-ui,sans-serif;color:#172a20;background:#f7faf8;margin:0}' +
    'main{max-width:34rem;margin:10vh auto;padding:0 1.5rem}h1{line-height:1.15}' +
    'dl{display:grid;grid-template-columns:1fr auto;gap:.5rem 1rem;border-top:1px solid #ccd8d0;' +
    'border-bottom:1px solid #ccd8d0;padding:1rem 0}dd{margin:0}a{color:#176143}' +
    'button{background:#176143;color:white;border:0;border-radius:.4rem;padding:.65rem 1rem;font:inherit;cursor:pointer}</style>' +
    '<main><h1>WhatsApp Agent Starter</h1>' + body + '</main></html>');
}

export function createSetupServer(options: { env?: Env; setupCode?: string } = {}) {
  const env = options.env ?? process.env;
  const setupCode = options.setupCode ?? randomBytes(16).toString('hex');
  const origin = new URL(setupOrigin);
  let pending: { flow: Flow; expiresAt: number } | undefined;
  let starting = false;

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', setupContentSecurityPolicy);
    if (request.headers.host !== origin.host || !request.url?.startsWith('/')) {
      response.writeHead(400).end();
      return;
    }
    try {
      const url = new URL(request.url, origin);
      if (url.origin !== setupOrigin) {
        response.writeHead(400).end();
        return;
      }
      if (request.method === 'GET' && url.pathname === '/') {
        const keyStatus = getOptionalWhatsAppApiKey(env) ? 'Configured' : 'Missing';
        const modelStatus = getOptionalAiGatewayApiKey(env) ? 'Configured' : 'Missing';
        const connected = await isMentaConnected();
        display(response, 200,
          '<p>Connect Menta to shop from your personal WhatsApp agent.</p>' +
          '<dl><dt>WhatsApp API key</dt><dd>' + keyStatus + '</dd>' +
          '<dt>AI Gateway API key</dt><dd>' + modelStatus + '</dd>' +
          '<dt>Menta</dt><dd>' + (connected ? 'Connected' : 'Sign-in required') + '</dd></dl>' +
          '<p>Set API keys in the server environment. Stop the poller before reconnecting Menta.</p>' +
          '<form method="post" action="/oauth/start"><p><label>Setup code from your terminal ' +
          '<input type="password" name="setup_code" autocomplete="off" required></label></p><button>' +
          (connected ? 'Reconnect Menta' : 'Connect Menta') + '</button></form>');
        return;
      }
      if (request.method === 'POST' && url.pathname === '/oauth/start') {
        if (request.headers.origin !== setupOrigin || !await isSetupAuthorized(request, setupCode)) {
          display(response, 403, '<p>Enter the setup code from the terminal. <a href="/">Try again</a>.</p>');
          return;
        }
        if (starting) {
          response.writeHead(409).end();
          return;
        }
        starting = true;
        try {
          const flow = await beginMentaSignIn();
          pending = { flow, expiresAt: Date.now() + 10 * 60_000 };
          // A GET redirect lets the browser leave the local form after the POST.
          response.writeHead(303, { Location: flow.url.href }).end();
        } finally {
          starting = false;
        }
        return;
      }
      if (request.method === 'GET' && url.pathname === '/oauth/callback') {
        const state = Buffer.from(url.searchParams.get('state') ?? '');
        const expected = Buffer.from(pending?.flow.state ?? '');
        if (!pending || pending.expiresAt < Date.now() || state.length !== expected.length ||
            !timingSafeEqual(state, expected)) {
          display(response, 400, '<p>Sign-in expired or could not be verified. <a href="/">Start again</a>.</p>');
          return;
        }
        const { flow } = pending;
        pending = undefined;
        const code = url.searchParams.get('code');
        if (!code) {
          display(response, 400, '<p>Menta sign-in was declined or interrupted. <a href="/">Try again</a>.</p>');
          return;
        }
        const lock = await lockWorker();
        if (!lock) {
          display(response, 409, '<p>Stop the WhatsApp poller, then <a href="/">start sign-in again</a>.</p>');
          return;
        }
        try {
          await flow.finish(code);
        } finally {
          lock.close();
        }
        response.writeHead(303, { Location: '/' }).end();
        return;
      }
      response.writeHead(404).end();
    } catch (error) {
      console.error('Setup request failed', error instanceof Error ? error.name : 'Unknown error');
      display(response, 502, '<p>Setup could not complete. Check the setup process and <a href="/">try again</a>.</p>');
    }
  });

  return { server, setupCode };
}

export function runSetup(env: Env = process.env) {
  getStorageKey(env);
  const origin = new URL(setupOrigin);
  const { server, setupCode } = createSetupServer({ env });
  server.listen(Number(origin.port), origin.hostname, () => {
    console.log('Open ' + setupOrigin);
    console.log('Setup code: ' + setupCode);
  });
  return server;
}

if (isMainModule(import.meta.url)) {
  runSetup();
}
