import { DurableObject } from 'cloudflare:workers';
import { Bridge, type Settings } from './bridge.ts';
import { MentaSetup, setupOriginKey, supportsMentaSetup } from './menta-setup.ts';

interface Env extends Settings {
  BRIDGE: DurableObjectNamespace<WhatsAppBridge>;
}

function singleton(env: Env) {
  return env.BRIDGE.get(env.BRIDGE.idFromName('main'));
}

export class WhatsAppBridge extends DurableObject<Env> {
  private bridge: Bridge;
  private menta: MentaSetup;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.bridge = new Bridge(ctx.storage, env);
    this.menta = new MentaSetup(ctx.storage, env.ANTHROPIC_API_KEY);
    this.menta.onConnected = () => this.bridge.requestMentaSwitch();
    void ctx.blockConcurrencyWhile(() => this.bridge.load());
  }

  async poke() {
    // Serialize check-and-set with other pokes and alarm entry.
    await this.ctx.blockConcurrencyWhile(() => this.bridge.arm());
  }

  status() {
    return this.bridge.status();
  }

  async rememberSetupOrigin(origin: string) {
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!await this.ctx.storage.get(setupOriginKey)) await this.ctx.storage.put(setupOriginKey, origin);
    });
  }

  async fetch(request: Request) {
    if (!supportsMentaSetup(this.env)) {
      return new Response('This Worker uses custom Claude or MCP settings. Use the custom configuration guide.', { status: 409 });
    }
    if (!this.env.WHATSAPP_API_KEY?.trim() || !this.env.ANTHROPIC_API_KEY?.trim()) {
      return new Response('Set WHATSAPP_API_KEY and ANTHROPIC_API_KEY in Cloudflare first.', { status: 503 });
    }
    await this.poke();
    return this.menta.handle(request);
  }

  async alarm() {
    await this.bridge.alarm();
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if ((request.method === 'GET' && (pathname === '/' || pathname === '/menta/callback' || pathname.startsWith('/menta/connect/'))) ||
        (request.method === 'POST' && pathname === '/menta/start')) {
      return singleton(env).fetch(request);
    }
    if (request.method !== 'GET' || pathname !== '/status') {
      return new Response('Not found', { status: 404 });
    }
    const object = singleton(env);
    const url = new URL(request.url);
    if (url.protocol === 'https:' && supportsMentaSetup(env)) await object.rememberSetupOrigin(url.origin);
    await object.poke();
    return Response.json(await object.status(), { headers: { 'Cache-Control': 'no-store' } });
  },

  async scheduled(_controller, env) {
    await singleton(env).poke();
  },
} satisfies ExportedHandler<Env>;
