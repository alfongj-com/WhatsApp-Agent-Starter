import { randomBytes } from 'node:crypto';
import { experimental_createMCPClient as createMCPClient } from '@ai-sdk/mcp';
import { auth, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { readData, writeData } from './storage.ts';

const endpoint = 'https://menta.crossmint.com/mcp';
const resourceMetadataUrl = new URL('https://menta.crossmint.com/.well-known/oauth-protected-resource/mcp');
const mentaOrigins = new Set(['https://menta.crossmint.com', 'https://login.menta.crossmint.com']);
const credentialFile = 'menta.enc';
export const setupOrigin = 'http://127.0.0.1:4147';
const scope = 'commerce:invoke offline_access';

type Credentials = {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  expiresAt?: number;
};

export class MentaSignInRequired extends Error {}

function mentaFetch(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!mentaOrigins.has(url.origin)) throw new Error('Unexpected Menta URL');
  const timeout = AbortSignal.timeout(75_000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, signal, redirect: 'error' });
}

async function makeProvider(interactive: boolean) {
  const credentials = (await readData<Credentials>(credentialFile)) ?? {};
  const state = randomBytes(32).toString('base64url');
  let verifier: string | undefined;
  let authorizationUrl: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: setupOrigin + '/oauth/callback',
    clientMetadata: {
      client_name: 'WhatsApp Agent Starter',
      redirect_uris: [setupOrigin + '/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope,
    } satisfies OAuthClientMetadata,
    state: () => state,
    clientInformation: () => credentials.client,
    async saveClientInformation(client) {
      credentials.client = client;
      if (!interactive) await writeData(credentialFile, credentials);
    },
    tokens: () => interactive ? undefined : credentials.tokens,
    async saveTokens(tokens) {
      credentials.tokens = {
        ...tokens,
        refresh_token: tokens.refresh_token ?? (interactive ? undefined : credentials.tokens?.refresh_token),
      };
      credentials.expiresAt = tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000;
      await writeData(credentialFile, credentials);
    },
    async invalidateCredentials(part) {
      if (part === 'all' || part === 'verifier') verifier = undefined;
      if (part === 'all' || part === 'client') delete credentials.client;
      if (part === 'all' || part === 'tokens') {
        delete credentials.tokens;
        delete credentials.expiresAt;
      }
      if (!interactive) await writeData(credentialFile, credentials);
    },
    redirectToAuthorization(url) {
      if (!interactive) throw new MentaSignInRequired();
      if (!mentaOrigins.has(url.origin)) throw new Error('Unexpected Menta authorization URL');
      authorizationUrl = url;
    },
    saveCodeVerifier(value) {
      verifier = value;
    },
    codeVerifier() {
      if (!verifier) throw new Error('Menta sign-in has expired');
      return verifier;
    },
  };
  return { provider, credentials, state, getAuthorizationUrl: () => authorizationUrl };
}

export async function beginMentaSignIn() {
  const flow = await makeProvider(true);
  await auth(flow.provider, { serverUrl: endpoint, resourceMetadataUrl, scope, fetchFn: mentaFetch });
  const url = flow.getAuthorizationUrl();
  if (!url) throw new Error('Menta did not return an authorization URL');
  return {
    url,
    state: flow.state,
    async finish(code: string) {
      const result = await auth(flow.provider, {
        serverUrl: endpoint, authorizationCode: code, resourceMetadataUrl, scope, fetchFn: mentaFetch,
      });
      if (result !== 'AUTHORIZED') throw new Error('Menta did not authorize this connection');
    },
  };
}

export async function isMentaConnected() {
  const credentials = await readData<Credentials>(credentialFile);
  return Boolean(credentials?.tokens?.refresh_token || (credentials?.tokens &&
    (credentials.expiresAt === undefined || credentials.expiresAt > Date.now())));
}

export async function connectToMenta() {
  const { provider, credentials } = await makeProvider(false);
  if (!credentials.tokens) throw new MentaSignInRequired();
  async function refresh() {
    try {
      await auth(provider, { serverUrl: endpoint, resourceMetadataUrl, scope, fetchFn: mentaFetch });
    } catch (error) {
      if (!(error instanceof InvalidGrantError)) throw error;
      await provider.invalidateCredentials?.('tokens');
      throw new MentaSignInRequired();
    }
  }
  if (credentials.expiresAt !== undefined && credentials.expiresAt < Date.now() + 60_000) {
    await refresh();
  }
  let unauthorized = false;
  function initialize() {
    const token = credentials.tokens?.access_token;
    if (!token) throw new MentaSignInRequired();
    return createMCPClient({
      transport: {
        type: 'http',
        url: endpoint,
        headers: { Authorization: 'Bearer ' + token },
        async fetch(input, init) {
          const response = await mentaFetch(input, init);
          if (response.status === 401) unauthorized = true;
          return response;
        },
      },
      maxRetries: 0,
      clientName: 'whatsapp-agent-starter',
      protocolVersionDiscovery: false,
    });
  }
  try {
    return await initialize();
  } catch (error) {
    if (!unauthorized) throw error;
  }
  // Only reinitialize before handing the client to the agent. Tool calls are never replayed.
  await refresh();
  unauthorized = false;
  try {
    return await initialize();
  } catch (error) {
    if (!unauthorized) throw error;
    await provider.invalidateCredentials?.('tokens');
    throw new MentaSignInRequired();
  }
}
