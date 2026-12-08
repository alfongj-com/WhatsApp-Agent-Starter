import type { InboundMessage } from '../whatsapp.ts';

export type Settings = {
  WHATSAPP_API_KEY: string;
  ANTHROPIC_API_KEY: string;
  CLAUDE_MODEL?: string;
  AGENT_ID?: string;
  ENVIRONMENT_ID?: string;
  VAULT_ID?: string;
  MCP_SERVER_URL?: string;
};

export type Storage = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
};

export type MessageBatch = {
  offset: number;
  messages: InboundMessage[];
  position: number;
};

export type Handoff = {
  session: string;
  page?: string;
  expiresAt?: number;
  finalScan?: 'ended' | 'expired';
};

export type Outbox = {
  eventId?: string;
  quoteMessageId?: string;
  chunks: string[];
  position: number;
  sending?: boolean;
  failures?: number;
  recoveryNoticeQueued?: boolean;
};

export type State = {
  startedAt: number;
  offset: number;
  lastPollTime?: number;
  lastError?: string;
  pollAfter?: number;
  sendAfter?: number;
  typingAfter?: number;
  agent?: string;
  recipient?: InboundMessage;
  batch?: MessageBatch;
  handoff?: Handoff;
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
  outbox?: Outbox;
};

export type BridgeOptions = {
  sleep?: (ms: number) => Promise<void>;
};

export const POLL_INTERVAL = 4200;
export const SEND_INTERVAL = 5200;
export const TYPING_INTERVAL = 20_000;
export const HANDOFF_GRACE = 2 * 60_000;
export const CYCLE_LENGTH = 10 * 60_000;
export const MAX_SUBREQUESTS = 44;

export const referenceFor = (id: string) => 'WhatsApp delivery reference: ' + id;
