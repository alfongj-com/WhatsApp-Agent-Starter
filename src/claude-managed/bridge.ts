import { whatsapp, WhatsAppError, type InboundMessage } from '../whatsapp.ts';
import { anthropicStatus, managedAgents, replyEvents } from './managed.ts';
import { agentConfig, mentaLinkMarker, mentaSignInInstructions } from './agent-config.ts';
import { mentaEndpoint } from '../menta-config.ts';
import {
  mentaInvitation, mentaVaultKey, pairingCommand, pairingKey, pairingTimeout, setupOriginKey, supportsMentaSetup, type Pairing,
} from './menta-setup.ts';

export type Settings = {
  WHATSAPP_API_KEY: string;
  ANTHROPIC_API_KEY: string;
  AGENT_ID?: string;
  ENVIRONMENT_ID?: string;
  VAULT_ID?: string;
  MCP_SERVER_URL?: string;
};

type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
};

type State = {
  startedAt: number;
  offset: number;
  lastPollTime?: number;
  lastError?: string;
  pollAfter?: number;
  sendAfter?: number;
  typingAfter?: number;
  agent?: string;
  recipient?: InboundMessage;
  batch?: { offset: number; messages: InboundMessage[]; position: number };
  handoff?: { session: string; page?: string; expiresAt?: number; finalScan?: 'ended' | 'expired' };
  agentId?: string;
  environmentId?: string;
  sessionId?: string;
  sessionMentaVault?: string;
  sessionHasMentaInstructions?: boolean;
  sessionEnded?: boolean;
  running?: boolean;
  lastHandoffAt?: number;
  lastInputEventId?: string;
  cursor?: { time: string; ids: string[] };
  lastRelayedEventId?: string;
  outbox?: {
    eventId?: string;
    quoteMessageId?: string;
    chunks: string[];
    position: number;
    sending?: boolean;
    failures?: number;
    recoveryNoticeQueued?: boolean;
  };
};

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const referenceFor = (id: string) => 'WhatsApp delivery reference: ' + id;
const POLL_INTERVAL = 4200;
const SEND_INTERVAL = 5200;
const TYPING_INTERVAL = 20_000;
const HANDOFF_GRACE = 2 * 60_000;
const CYCLE_LENGTH = 10 * 60_000;
const MAX_SUBREQUESTS = 44;
const pollSignal = new AbortController().signal;
class CycleEnded extends Error {}
class StorageFailure extends Error {}

export function splitWhatsAppText(text: string) {
  const chunks: string[] = [];
  const limit = 4096;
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

export class Bridge {
  private state!: State;
  private active = false;
  private switchRequested = false;
  private wakeEventsAt = 0;
  private storage: Storage;
  private settings: Settings;
  private fetcher: typeof fetch;

  constructor(storage: Storage, settings: Settings, fetcher: typeof fetch = (input, init) => fetch(input, init)) {
    this.storage = storage;
    this.settings = settings;
    this.fetcher = fetcher;
  }

  async load() {
    const stored = await this.storage.get<State>('bridge');
    this.state = stored ?? { offset: 0, startedAt: Date.now() };
    // Keep messages sent between the first poke and the first alarm.
    if (!stored) await this.save();
  }

  private async save() {
    try {
      await this.storage.put('bridge', this.state);
    } catch (cause) {
      throw new StorageFailure('Durable storage write failed', { cause });
    }
  }

  status() {
    return {
      offset: this.state.offset,
      sessionId: this.state.sessionId ?? null,
      lastPollTime: this.state.lastPollTime ? new Date(this.state.lastPollTime).toISOString() : null,
      lastError: this.state.lastError ?? null,
    };
  }

  async arm() {
    if (!this.active && await this.storage.getAlarm() === null) {
      await this.storage.setAlarm(Date.now());
    }
  }

  requestMentaSwitch() {
    this.switchRequested = true;
  }

  private async record(message: string) {
    if (message !== this.state.lastError) console.warn(message);
    this.state.lastError = message;
    await this.save();
  }

  async alarm(length = CYCLE_LENGTH) {
    if (this.active) return;
    this.active = true;
    let rearmIn = 0;
    try {
      await this.load();
      if (!this.settings.WHATSAPP_API_KEY?.trim() || !this.settings.ANTHROPIC_API_KEY?.trim()) {
        await this.record('Set WHATSAPP_API_KEY and ANTHROPIC_API_KEY.');
        rearmIn = 60_000;
        return;
      }
      const until = Date.now() + length;
      let requestsLeft = MAX_SUBREQUESTS;
      let stop = false;
      this.switchRequested = false;
      const canRun = () => !stop && !this.switchRequested && requestsLeft > 0 && Date.now() < until;
      const fetcher: typeof fetch = (input, init) => {
        if (!canRun()) throw new CycleEnded();
        requestsLeft--;
        return this.fetcher(input, { ...init, redirect: 'error' });
      };
      const wa = whatsapp(this.settings.WHATSAPP_API_KEY, fetcher);
      const claude = managedAgents(this.settings.ANTHROPIC_API_KEY, fetcher);
      const automatedSetup = supportsMentaSetup(this.settings);
      const mentaVault = automatedSetup ? await this.storage.get<string>(mentaVaultKey) : undefined;
      const switching = Boolean(mentaVault && this.state.sessionMentaVault !== mentaVault);
      let drained = false;
      if (switching && this.state.sessionId && !this.state.sessionEnded && !this.state.handoff) {
        this.wakeEventsAt = 0;
        drained = await this.relay(wa, claude, canRun, true);
        if (!drained || !canRun()) return;
      }
      await this.ensureSession(claude, mentaVault, drained);

      const run = async (lane: () => Promise<unknown>) => {
        try {
          await lane();
        } catch (error) {
          stop = true;
          if (error instanceof StorageFailure) throw error;
          if (!budgetEnded(error)) {
            rearmIn = 30_000;
            await this.record(serviceError('Bridge', error));
          }
        }
      };

      // Both lanes share the subrequest budget, but a long poll never delays relaying replies.
      const settled = await Promise.allSettled([
        run(() => this.receive(wa, claude, canRun, switching && Boolean(this.state.handoff))),
        run(() => this.relay(wa, claude, canRun)),
      ]);
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason;
      }
    } catch (error) {
      if (error instanceof StorageFailure) throw error;
      if (!budgetEnded(error)) {
        rearmIn = 60_000;
        await this.record(serviceError('Managed Agents setup', error));
      }
    } finally {
      try {
        await this.storage.setAlarm(Date.now() + rearmIn);
      } finally {
        this.active = false;
      }
    }
  }

  private async ensureSession(claude: ReturnType<typeof managedAgents>, mentaVault?: string, drained = false) {
    const s = this.state;
    if (s.handoff || s.outbox || (s.sessionId && !s.sessionEnded && !drained)) return;
    const automatic = supportsMentaSetup(this.settings);
    const agent = this.settings.AGENT_ID?.trim() || s.agentId;
    if (!agent) {
      s.agentId = await claude.createAgent(automatic ? mentaEndpoint : this.settings.MCP_SERVER_URL?.trim());
      await this.save();
    }
    const environment = this.settings.ENVIRONMENT_ID?.trim() || s.environmentId;
    if (!environment) {
      s.environmentId = await claude.createEnvironment();
      await this.save();
    }
    const agentId = agent ?? s.agentId!;
    const config = agentConfig(mentaVault ? mentaEndpoint : undefined);
    // Unlinked sessions receive Menta's instructions but do not open an unauthenticated MCP connection.
    s.sessionId = await claude.createSession(
      automatic ? {
        type: 'agent_with_overrides', id: agentId,
        system: config.system, mcp_servers: config.mcp_servers, tools: config.tools,
      } : agentId,
      environment ?? s.environmentId!, mentaVault ?? this.settings.VAULT_ID?.trim(),
    );
    s.sessionMentaVault = mentaVault;
    s.sessionHasMentaInstructions = automatic;
    s.sessionEnded = false;
    s.running = false;
    delete s.lastInputEventId;
    delete s.cursor;
    delete s.lastRelayedEventId;
    await this.save();
  }

  private async receive(wa: ReturnType<typeof whatsapp>, claude: ReturnType<typeof managedAgents>,
    canRun: () => boolean, reconcileOnly = false) {
    const s = this.state;
    let failures = 0;
    while (canRun() && (!s.sessionEnded || s.handoff)) {
      if (reconcileOnly && !s.handoff) return;
      if (s.batch) {
        try {
          const message = s.batch.messages[s.batch.position];
          if (message) {
            const pairing = pairingCommand.exec(message.text!.body.trim());
            if (pairing && !s.handoff && supportsMentaSetup(this.settings)) {
              await this.storage.put<Pairing>(pairingKey, {
                code: pairing[1].toLowerCase(), expiresAt: Date.now() + pairingTimeout,
              });
              s.batch.position++;
              await this.save();
              continue;
            }
            const reference = referenceFor(message.id);
            let uncertain: 'ended' | 'expired' | undefined;
            // Claude can finish before the send or reconciliation returns.
            s.recipient = message;
            if (s.handoff) {
              if (s.sessionEnded && s.outbox) {
                await pause(1000);
                continue;
              }
              const result = await this.reconcile(claude, reference);
              if (result === 'pending') {
                if (!s.sessionEnded) await pause(5000);
                continue;
              }
              if (result !== 'accepted') uncertain = result;
              if (uncertain && s.outbox) {
                await pause(1000);
                continue;
              }
            } else {
              s.handoff = { session: s.sessionId!, expiresAt: Date.now() + HANDOFF_GRACE };
              await this.save();
              if (!canRun()) {
                delete s.handoff;
                await this.save();
                return;
              }
              try {
                // Existing sessions keep their original prompt and history on code-only redeploys.
                const instructions = supportsMentaSetup(this.settings) && !s.sessionHasMentaInstructions
                  ? 'WhatsApp bridge instructions for this deployment. ' + mentaSignInInstructions : undefined;
                s.lastInputEventId = await claude.send(s.sessionId!, reference, message.text!.body, instructions);
              } catch (error) {
                const status = anthropicStatus(error);
                if (status === 404 || status === 410) s.sessionEnded = true;
                // A 4xx rejection (except timeout) confirms no input was accepted.
                if (status && status >= 400 && status < 500 && status !== 408) delete s.handoff;
                else if (budgetEnded(error)) delete s.handoff;
                throw error;
              }
            }
            s.batch.position++;
            delete s.handoff;
            if (uncertain) {
              const reason = uncertain === 'ended' ? 'the session ended' : 'the verification window expired';
              const notice = uncertain === 'ended'
                ? 'The previous session ended before I could confirm delivery of this request.'
                : 'I couldn’t confirm that this request reached the assistant.';
              s.outbox = {
                quoteMessageId: message.id,
                chunks: [notice + ' If it involved a checkout, ask me to check its status before trying again.'],
                position: 0,
              };
              await this.record('Unconfirmed Managed Agents input: ' + reason + ' before delivery could be confirmed.');
            } else {
              s.running = !s.sessionEnded;
              s.lastHandoffAt = Date.now();
              this.wakeEventsAt = 0;
              await this.save();
            }
          } else {
            // Advance only when every input is accepted or has a durable failure notice.
            s.offset = s.batch.offset;
            delete s.batch;
            await this.save();
          }
          failures = 0;
        } catch (error) {
          if (error instanceof StorageFailure) throw error;
          if (budgetEnded(error)) {
            await this.save();
            return;
          }
          failures++;
          await this.record(serviceError(s.handoff ? 'Unconfirmed Managed Agents input' : 'Managed Agents input', error));
          await pause(backoff(failures));
        }
        continue;
      }

      if (Date.now() < (s.pollAfter ?? 0)) {
        await pause(Math.min(1000, s.pollAfter! - Date.now()));
        continue;
      }
      s.lastPollTime = Date.now();
      // If a redeploy interrupts fetch, allow the old request to expire before opening another.
      s.pollAfter = s.lastPollTime + 42_000;
      await this.save();
      if (!canRun()) return;
      try {
        const batch = await wa.updates(s.offset, pollSignal);
        s.pollAfter = s.lastPollTime + POLL_INTERVAL;
        if (batch) {
          if (s.agent && s.agent !== batch.agent) {
            await this.record('This Worker belongs to a different WhatsApp agent.');
            return;
          }
          s.agent = batch.agent;
          const messages = batch.messages.filter(message =>
            message.type === 'text' && message.text?.body.trim() &&
            Number(message.timestamp) >= Math.floor(s.startedAt / 1000),
          );
          if (messages.length) s.batch = { offset: batch.offset, messages, position: 0 };
          else s.offset = batch.offset;
        }
        await this.save();
        failures = 0;
      } catch (error) {
        if (error instanceof StorageFailure) throw error;
        if (budgetEnded(error)) return;
        failures++;
        const retryAfter = error instanceof WhatsAppError
          ? Math.max(error.retryAfter ?? 0, error.status === 409 ? 30_000 : 0) : 42_000;
        s.pollAfter = Date.now() + Math.max(backoff(failures), retryAfter);
        await this.record(serviceError('WhatsApp polls', error));
      }
    }
  }

  private async reconcile(claude: ReturnType<typeof managedAgents>, reference: string): Promise<'accepted' | 'pending' | 'ended' | 'expired'> {
    const attempt = this.state.handoff!;
    attempt.expiresAt ??= Date.now() + HANDOFF_GRACE;
    const expired = Date.now() >= attempt.expiresAt;
    const finalScan = this.state.sessionEnded ? 'ended' : expired ? 'expired' : undefined;
    if (finalScan && attempt.finalScan !== finalScan) {
      // Earlier pages may predate acceptance. Check the full history again before giving up.
      delete attempt.page;
      attempt.finalScan = finalScan;
    }
    // Queued inputs have no processed_at timestamp, so a time filter could hide them.
    let page;
    try {
      page = await claude.events(attempt.session, ['user.message'], undefined, attempt.page);
    } catch (error) {
      const status = anthropicStatus(error);
      if (status === 404 || status === 410) {
        this.state.sessionEnded = true;
        return 'ended';
      }
      if (expired && finalScan && !budgetEnded(error)) return finalScan;
      throw error;
    }
    const accepted = page.data.find(event => event.type === 'user.message' &&
        event.content[0]?.type === 'text' && event.content[0].text === reference);
    if (accepted) {
      this.state.lastInputEventId = accepted.id;
      return 'accepted';
    }
    attempt.page = page.next_page ?? undefined;
    if (finalScan && !attempt.page) return finalScan;
    await this.record('Unconfirmed Managed Agents input: waiting for the delivery reference in session history.');
    return 'pending';
  }

  private async relay(wa: ReturnType<typeof whatsapp>, claude: ReturnType<typeof managedAgents>,
    canRun: () => boolean, drain = false): Promise<boolean> {
    const s = this.state;
    while (canRun() && (!s.sessionEnded || s.outbox)) {
      if (s.running && s.recipient && Date.now() >= (s.typingAfter ?? 0)) {
        s.typingAfter = Date.now() + TYPING_INTERVAL;
        await this.save();
        try {
          await wa.read(s.recipient, pollSignal);
        } catch (error) {
          if (budgetEnded(error)) return false;
          const retryAfter = error instanceof WhatsAppError ? error.retryAfter ?? 0 : 0;
          s.typingAfter = Math.max(s.typingAfter, Date.now() + retryAfter);
          await this.save();
        }
      }
      if (s.outbox) {
        await this.sendChunk(wa, canRun);
        continue;
      }
      if (Date.now() < this.wakeEventsAt) {
        await pause(1000);
        continue;
      }
      let pageToken: string | undefined;
      let scanned = false;
      let scanSince = s.cursor?.time;
      let latestInputAt: string | null | undefined;
      let idleAfterInput = false;
      do {
        let page;
        try {
          if (drain && !pageToken) {
            // Check the input before scanning replies. A prior scan could still see the preceding turn's idle event.
            const inputs = await claude.events(s.sessionId!, ['user.message'], undefined, undefined, 'desc');
            const latest = s.lastInputEventId
              ? inputs.data.find(event => event.id === s.lastInputEventId)
              : inputs.data[0];
            if (latest || s.lastInputEventId) latestInputAt = latest?.processed_at ?? null;
            // Re-read the idle event even if it was already relayed in an earlier alarm.
            if (latestInputAt && scanSince && latestInputAt < scanSince) scanSince = latestInputAt;
          }
          page = await claude.events(s.sessionId!, replyEvents, scanSince, pageToken);
        } catch (error) {
          if (budgetEnded(error)) return false;
          const status = anthropicStatus(error);
          if (status === 404 || status === 410) {
            s.sessionEnded = true;
            s.running = false;
          }
          await this.record(serviceError('Managed Agents events', error));
          break;
        }
        for (const event of page.data) {
          if (!canRun()) return false;
          if (latestInputAt && event.processed_at && event.processed_at > latestInputAt) {
            if (event.type === 'session.status_idle') idleAfterInput = event.stop_reason.type !== 'requires_action';
            else if (event.type === 'session.status_running') idleAfterInput = false;
          }
          if (s.cursor && (event.processed_at! < s.cursor.time ||
              (event.processed_at === s.cursor.time && s.cursor.ids.includes(event.id)))) continue;
          let chunks: string[] | undefined;
          if (event.type === 'agent.message' && s.recipient) {
            let text = event.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
            if (text.includes(mentaLinkMarker) && supportsMentaSetup(this.settings)) {
              const setupOrigin = await this.storage.get<string>(setupOriginKey);
              const link = setupOrigin
                ? await mentaInvitation(this.storage, setupOrigin)
                : 'Open your Cloudflare Worker’s home page and follow Connect Menta.';
              text = text.replaceAll(mentaLinkMarker, link);
            }
            if (text) chunks = splitWhatsAppText(text);
          } else if (event.type === 'session.status_running') {
            s.running = true;
          } else if (event.type === 'session.status_idle' || event.type === 'session.status_terminated') {
            s.running = false;
            s.sessionEnded = event.type === 'session.status_terminated';
            if (event.type === 'session.status_idle') {
              if (event.stop_reason.type === 'requires_action') {
                await this.record('Managed Agents requires_action: check MCP tool permissions and the pending confirmation.');
              } else if (event.stop_reason.type === 'retries_exhausted' && s.recipient) {
                chunks = [
                  'I couldn’t finish processing one or more recent messages. If any involved a checkout, ask me to check its status before trying again.',
                ];
              }
            }
          } else if (event.type === 'session.error') {
            await this.record('Managed Agents session error: ' + event.error.type);
          }
          if (chunks) {
            // The receive loop can queue a delivery notice while event history is being read.
            while (s.outbox && canRun()) await this.sendChunk(wa, canRun);
            if (!canRun()) return false;
            s.outbox = { eventId: event.id, chunks, position: 0 };
          }
          if (event.processed_at) {
            if (s.cursor?.time === event.processed_at) s.cursor.ids.push(event.id);
            else s.cursor = { time: event.processed_at, ids: [event.id] };
          }
          if (s.outbox) {
            // Commit the event cursor and its unsent text together before any external send.
            await this.save();
            while (s.outbox && canRun()) await this.sendChunk(wa, canRun);
            if (!canRun()) return false;
          }
          await this.save();
        }
        pageToken = page.next_page ?? undefined;
        scanned = !pageToken;
      } while (pageToken && canRun() && !s.sessionEnded);
      if (drain && scanned && !s.outbox && (idleAfterInput || (latestInputAt === undefined && !s.running))) return true;
      const recentInput = Date.now() - (s.lastHandoffAt ?? 0) < 60_000;
      this.wakeEventsAt = Date.now() + (drain || s.running || s.handoff || recentInput ? 4000 : 40_000);
    }
    return Boolean(s.sessionEnded && !s.outbox);
  }

  private async sendChunk(wa: ReturnType<typeof whatsapp>, canRun: () => boolean) {
    const s = this.state;
    const outbox = s.outbox!;
    if (outbox.sending) {
      outbox.sending = false;
      outbox.position++;
      outbox.failures = 0;
      if (!outbox.recoveryNoticeQueued) {
        outbox.chunks.push(
          'A reply may have been interrupted. If something is missing, ask me again. For checkout, ask me to check the order status before trying again.',
        );
        outbox.recoveryNoticeQueued = true;
      }
      await this.record('WhatsApp reply delivery unknown after restart. That chunk was not replayed.');
    }
    if (outbox.position >= outbox.chunks.length) {
      if (outbox.eventId) s.lastRelayedEventId = outbox.eventId;
      delete s.outbox;
      await this.save();
      return;
    }
    if (Date.now() < (s.sendAfter ?? 0)) {
      await pause(Math.min(1000, s.sendAfter! - Date.now()));
      return;
    }
    outbox.sending = true;
    s.sendAfter = Date.now() + SEND_INTERVAL;
    await this.save();
    if (!canRun()) {
      outbox.sending = false;
      await this.save();
      return;
    }
    try {
      await wa.send(s.recipient!.from, outbox.chunks[outbox.position], pollSignal, outbox.quoteMessageId);
      outbox.position++;
      outbox.failures = 0;
      await this.saveSendOutcome();
    } catch (error) {
      if (error instanceof StorageFailure) throw error;
      if (budgetEnded(error)) {
        await this.saveSendOutcome();
        return;
      }
      if (error instanceof WhatsAppError && (error.canRetrySend || error.status === 401 ||
          (error.status === 400 && error.apiCode === 100))) {
        outbox.failures = (outbox.failures ?? 0) + 1;
        s.sendAfter = Date.now() + Math.max(backoff(outbox.failures), SEND_INTERVAL, error.retryAfter ?? 0);
      } else {
        outbox.position++;
        outbox.failures = 0;
      }
      outbox.sending = false;
      await this.record(serviceError('WhatsApp reply', error));
    }
  }

  private async saveSendOutcome() {
    this.state.outbox!.sending = false;
    await this.save();
  }
}

function backoff(failures: number) {
  return Math.min(5000 * 2 ** Math.min(failures - 1, 4), 60_000);
}

function serviceError(operation: string, error: unknown) {
  const status = error instanceof WhatsAppError ? error.status : anthropicStatus(error);
  return operation + ': ' + (status ? 'HTTP ' + status : 'request failed');
}

function budgetEnded(error: unknown) {
  // Anthropic wraps a fetch rejection in APIConnectionError.
  return error instanceof CycleEnded || (error instanceof Error && error.cause instanceof CycleEnded);
}
