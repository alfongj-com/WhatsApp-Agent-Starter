import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { mentaEndpoint, mentaIssuer, mentaResourceMetadata, mentaScope, mentaTokenEndpoint } from '../menta-config.ts';
import { managedAgents } from './managed.ts';

export const pairingKey = 'menta:pair';
const invitationKey = 'menta:invitation';
export const mentaVaultKey = 'menta:vault';
export const setupOriginKey = 'menta:setup-origin';
const flowKey = 'menta:oauth';
export const pairingTimeout = 10 * 60_000;
const cookieName = '__Host-menta-pair';
const callbackPath = '/menta/callback';
const codePattern = '[a-f0-9]{32}';
const exactCode = new RegExp('^' + codePattern + '$');
export const pairingCommand = new RegExp('^connect menta (' + codePattern + ')$', 'i');

const invitationPath = '/menta/connect/';
export type Pairing = { code: string; expiresAt: number; origin?: string };
type Flow = Pairing & {
  origin: string;
  state: string;
  verifier?: string;
  client?: OAuthClientInformationMixed;
};
type SetupStorage = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
};

type CustomConfig = { AGENT_ID?: string; VAULT_ID?: string; MCP_SERVER_URL?: string };

export function supportsMentaSetup(config: CustomConfig) {
  return !config.AGENT_ID?.trim() && !config.VAULT_ID?.trim() && !config.MCP_SERVER_URL?.trim();
}

export async function recordSetupOrigin(storage: Pick<SetupStorage, 'get' | 'put'>, origin: string) {
  const previous = await storage.get<string>(setupOriginKey);
  if (previous === origin) return;
  // A later health check on workers.dev should not undo a custom domain migration.
  if (origin.endsWith('.workers.dev') && previous && !previous.endsWith('.workers.dev')) return;
  await storage.put(setupOriginKey, origin);
}

function randomCode() {
  return crypto.randomUUID().replaceAll('-', '');
}

export async function mentaInvitation(storage: Pick<SetupStorage, 'get' | 'put'>, origin: string) {
  let pair = await storage.get<Pairing>(invitationKey);
  if (pair?.origin !== origin || pair.expiresAt <= Date.now()) {
    pair = { code: randomCode(), expiresAt: Date.now() + pairingTimeout, origin };
    await storage.put(invitationKey, pair);
  }
  return origin + invitationPath + pair.code;
}

function pairingCookie(code: string) {
  return cookieName + '=' + code + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' +
    (code ? pairingTimeout / 1000 : 0);
}

function page(title: string, content: string, status = 200, cookie?: string) {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; " +
      "form-action 'self' " + mentaResourceMetadata.origin + "; style-src 'unsafe-inline'",
  });
  if (cookie !== undefined) {
    headers.set('Set-Cookie', pairingCookie(cookie));
  }
  return new Response('<!doctype html><html lang="en"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title>' +
    '<style>body{font:1rem/1.55 system-ui,sans-serif;color:#172a20;background:#f7faf8;margin:0}' +
    'main{max-width:34rem;margin:10vh auto;padding:0 1.5rem}h1{line-height:1.15}' +
    'code{overflow-wrap:anywhere}a{color:#176143}button{background:#176143;color:#fff;border:0;' +
    'border-radius:.4rem;padding:.65rem 1rem;font:inherit;cursor:pointer}</style>' +
    '<main><h1>' + title + '</h1>' + content + '</main></html>', { status, headers });
}

function instructions(code: string, notice = '') {
  return notice + '<p>Pair this browser with your agent. Copy this message into your personal WhatsApp agent chat:</p>' +
    '<p><code>connect menta ' + code + '</code></p>' +
    '<form method="post" action="/menta/start"><button>Continue to Menta</button></form>';
}

export class MentaSetup {
  private busy = false;
  private storage: SetupStorage;
  private apiKey: string;
  private fetcher: typeof fetch;
  onConnected?: () => void;

  constructor(
    storage: SetupStorage, apiKey: string, fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.storage = storage;
    this.apiKey = apiKey;
    this.fetcher = fetcher;
  }

  async handle(request: Request) {
    const url = new URL(request.url);
    if (url.protocol !== 'https:') return new Response('HTTPS required', { status: 400 });
    if (request.method === 'GET' && url.pathname === '/') {
      const code = randomCode();
      return page('Connect Menta', '<p>Connect your Menta account to securely shop through your WhatsApp agent.</p>' +
        instructions(code), 200, code);
    }
    if (request.method === 'GET' && url.pathname.startsWith(invitationPath)) {
      const code = url.pathname.slice(invitationPath.length);
      const pair = await this.storage.get<Pairing>(invitationKey);
      if (!exactCode.test(code) || pair?.code !== code || pair.origin !== url.origin || pair.expiresAt <= Date.now()) {
        return page('Menta link expired', '<p>Ask your WhatsApp agent for a new Menta link.</p>', 400);
      }
      // GET never consumes the invitation. Messaging apps may preview the URL.
      return page('Connect Menta', '<p>Sign in to Menta to securely shop through your WhatsApp agent.</p>' +
        '<form method="post" action="/menta/start"><button>Continue to Menta</button></form>', 200, code);
    }

    const code = request.headers.get('cookie')?.split(/; */)
      .find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    if (!code || !exactCode.test(code)) {
      return page('Start Menta setup', '<p><a href="/">Open setup</a> to pair this browser with WhatsApp.</p>', 400);
    }
    if (this.busy) return page('Setup in progress', '<p>Wait a moment and try again.</p>', 409);
    this.busy = true;
    try {
      if (request.method === 'POST' && url.pathname === '/menta/start') {
        if (request.headers.get('origin') !== url.origin) return new Response('Invalid origin', { status: 403 });
        return await this.start(code, url);
      }
      if (request.method === 'GET' && url.pathname === callbackPath) return await this.finish(code, url);
      return new Response('Not found', { status: 404 });
    } catch (error) {
      const rawName = error instanceof Error ? error.name : typeof error;
      const safeName = /^[A-Za-z0-9_.-]{1,64}$/.test(rawName) ? rawName : 'Error';
      console.warn('Menta setup failed:', safeName);
      return page('Could not connect Menta', '<p><a href="/">Start setup again</a> to retry.</p>', 502, '');
    } finally {
      this.busy = false;
    }
  }

  private async start(code: string, url: URL) {
    const invitation = await this.storage.get<Pairing>(invitationKey);
    const key = invitation?.code === code ? invitationKey : pairingKey;
    const pairing = key === invitationKey ? invitation : await this.storage.get<Pairing>(pairingKey);
    if (pairing?.code !== code || pairing.expiresAt <= Date.now() || (pairing.origin && pairing.origin !== url.origin)) {
      return page('Connect Menta', instructions(code,
        '<p>The bridge is still waiting for that WhatsApp message. Send it in the agent chat and try again.</p>'), 403);
    }
    const previous = await this.storage.get<Flow>(flowKey);
    if (previous && previous.expiresAt > Date.now()) {
      return page('Sign-in already started', '<p>Finish the open Menta sign-in, or wait ten minutes and try again.</p>', 409);
    }
    const flow: Flow = { code, origin: url.origin, state: randomCode(), expiresAt: Date.now() + pairingTimeout };
    const oauth = this.provider(flow);
    await auth(oauth.provider, this.options);
    const authorizationUrl = oauth.authorizationUrl();
    if (!authorizationUrl || !flow.client || !flow.verifier) throw new Error('Menta sign-in did not start');
    await this.storage.put(flowKey, flow);
    await this.storage.delete(key);
    return new Response(null, {
      status: 303,
      headers: {
        Location: authorizationUrl.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'Set-Cookie': pairingCookie(code),
      },
    });
  }

  private async finish(code: string, url: URL) {
    const flow = await this.storage.get<Flow>(flowKey);
    if (flow?.code !== code || flow.origin !== url.origin || flow.expiresAt <= Date.now() ||
        flow.state !== url.searchParams.get('state')) {
      return page('Menta sign-in expired', '<p><a href="/">Start setup again</a> in this browser.</p>', 400);
    }
    await this.storage.delete(flowKey);
    const authorizationCode = url.searchParams.get('code');
    if (!authorizationCode) {
      return page('Menta sign-in canceled', '<p><a href="/">Start setup again</a> when ready.</p>', 400, '');
    }
    const oauth = this.provider(flow);
    const result = await auth(oauth.provider, { ...this.options, authorizationCode });
    const tokens = oauth.tokens();
    if (result !== 'AUTHORIZED' || !tokens?.refresh_token || !flow.client) {
      throw new Error('Menta did not issue a renewable credential');
    }
    const vault = await managedAgents(this.apiKey, this.fetcher).createMentaVault({
      type: 'mcp_oauth',
      mcp_server_url: mentaEndpoint,
      access_token: tokens.access_token,
      ...(tokens.expires_in !== undefined
        ? { expires_at: new Date(Date.now() + tokens.expires_in * 1000).toISOString() } : {}),
      refresh: {
        token_endpoint: mentaTokenEndpoint, client_id: flow.client.client_id, refresh_token: tokens.refresh_token,
        resource: mentaEndpoint, token_endpoint_auth: { type: 'none' },
      },
    });
    await this.storage.put(mentaVaultKey, vault);
    this.onConnected?.();
    return page('Menta connected', '<p>Your WhatsApp agent will switch to Menta after it finishes the current conversation turn. ' +
      'Then try asking it to check your recent Menta orders.</p>', 200, '');
  }

  private get options() {
    const fetchFn: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== mentaResourceMetadata.origin && url.origin !== mentaIssuer) {
        throw new Error('Unexpected Menta OAuth origin');
      }
      return this.fetcher(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) });
    };
    return { serverUrl: mentaEndpoint, resourceMetadataUrl: mentaResourceMetadata, scope: mentaScope, fetchFn };
  }

  private provider(flow: Flow) {
    const redirectUrl = flow.origin + callbackPath;
    let redirect: URL | undefined;
    let tokens: OAuthTokens | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl,
      clientMetadata: {
        client_name: 'WhatsApp Agent Starter', redirect_uris: [redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        token_endpoint_auth_method: 'none', scope: mentaScope,
      },
      state: () => flow.state,
      clientInformation: () => flow.client,
      saveClientInformation(client) { flow.client = client; },
      tokens: () => tokens,
      saveTokens(value) { tokens = value; },
      redirectToAuthorization(url) {
        if (url.origin !== mentaResourceMetadata.origin) throw new Error('Unexpected Menta authorization URL');
        redirect = url;
      },
      saveCodeVerifier(verifier) { flow.verifier = verifier; },
      codeVerifier() {
        if (!flow.verifier) throw new Error('Menta PKCE verifier missing');
        return flow.verifier;
      },
    };
    return { provider, authorizationUrl: () => redirect, tokens: () => tokens };
  }
}
