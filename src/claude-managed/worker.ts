import { DurableObject } from 'cloudflare:workers';
import { Bridge, type Settings } from './bridge.ts';

interface Env extends Settings {
  BRIDGE: DurableObjectNamespace<WhatsAppBridge>;
}

function singleton(env: Env) {
  return env.BRIDGE.get(env.BRIDGE.idFromName('main'));
}

export class WhatsAppBridge extends DurableObject<Env> {
  private bridge: Bridge;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.bridge = new Bridge(ctx.storage, env);
    void ctx.blockConcurrencyWhile(() => this.bridge.load());
  }

  async poke() {
    // Serialize check-and-set with other pokes and alarm entry.
    await this.ctx.blockConcurrencyWhile(() => this.bridge.arm());
  }

  status() {
    return this.bridge.status();
  }

  async alarm() {
    await this.bridge.alarm();
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' || new URL(request.url).pathname !== '/status') {
      return new Response('Not found', { status: 404 });
    }
    const object = singleton(env);
    await object.poke();
    return Response.json(await object.status(), { headers: { 'Cache-Control': 'no-store' } });
  },

  async scheduled(_controller, env) {
    await singleton(env).poke();
  },
} satisfies ExportedHandler<Env>;
