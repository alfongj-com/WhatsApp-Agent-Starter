import { z } from 'zod';

const api = 'https://api.whatsapp.com/agent/v1';
const messageSchema = z.object({
  id: z.string().min(1),
  from: z.string().startsWith('user:'),
  type: z.string(),
  timestamp: z.string().optional(),
  text: z.object({ body: z.string() }).optional(),
}).refine(message => message.type !== 'text' || message.text !== undefined);

const updatesSchema = z.object({
  next_offset: z.number().int().nonnegative(),
  entry: z.tuple([z.object({
    id: z.string(),
    changes: z.tuple([z.object({ value: z.object({ messages: z.array(messageSchema) }) })]),
  })]),
});

export type InboundMessage = z.infer<typeof messageSchema>;

export class WhatsAppRequestNotStarted extends Error {}

export class WhatsAppError extends Error {
  readonly status: number;
  readonly apiCode: number | undefined;
  readonly retryAfter: number | undefined;
  readonly canRetrySend: boolean;

  constructor(status: number, code: number | undefined, retryAfter: string | null) {
    super('WhatsApp HTTP ' + status);
    this.status = status;
    this.apiCode = code;
    if (retryAfter !== null) {
      const seconds = Number(retryAfter);
      const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(milliseconds)) this.retryAfter = Math.max(0, milliseconds);
    }
    this.canRetrySend = status === 429 || (status === 503 && code === 131016);
  }
}

export const WHATSAPP_MAX_TEXT_LENGTH = 4096;

export function splitWhatsAppText(text: string) {
  const chunks: string[] = [];
  const limit = WHATSAPP_MAX_TEXT_LENGTH;
  while (text.length > limit) {
    let end = limit;
    const previous = text.charCodeAt(end - 1);
    if (previous >= 0xd800 && previous <= 0xdbff) end--;
    // Prefer whitespace near the boundary so links and words usually stay intact.
    const window = text.slice(0, end);
    const boundary = Math.max(window.lastIndexOf('\n'), window.lastIndexOf(' '));
    if (boundary > end - 512) end = boundary + 1;
    chunks.push(text.slice(0, end));
    text = text.slice(end);
  }
  if (text) chunks.push(text);
  return chunks;
}

export function whatsapp(key: string, fetcher = fetch) {
  async function request(path: string, signal: AbortSignal, body?: object) {
    if (signal.aborted) throw new WhatsAppRequestNotStarted('WhatsApp request aborted before fetch');
    const response = await fetcher(api + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
      redirect: 'error',
    });
    if (response.ok) return response;
    const payload = await response.json().catch(() => null) as { error?: { code?: number } } | null;
    throw new WhatsAppError(response.status, payload?.error?.code, response.headers.get('Retry-After'));
  }

  return {
    async updates(offset: number | undefined, signal: AbortSignal, limit = 10) {
      const query = new URLSearchParams({ timeout: '25', limit: String(limit) });
      if (offset !== undefined) query.set('offset', String(offset));
      const response = await request('/updates?' + query, signal);
      if (response.status === 204) return;
      const result = updatesSchema.parse(await response.json());
      const [entry] = result.entry;
      return { offset: result.next_offset, agent: entry.id, messages: entry.changes[0].value.messages };
    },
    async read(message: InboundMessage, signal: AbortSignal) {
      await request('/statuses', signal, {
        messaging_product: 'whatsapp', status: 'read', message_id: message.id,
        typing_indicator: { type: 'text' },
      });
    },
    reply(message: InboundMessage, text: string, signal: AbortSignal) {
      return send(message.from, text, signal, message.id);
    },
    send,
  };

  async function send(to: string, text: string, signal: AbortSignal, quote?: string) {
    await request('/messages', signal, {
      messaging_product: 'whatsapp', to, type: 'text', text: { body: text },
      ...(quote ? { context: { message_id: quote } } : {}),
    });
  }
}
