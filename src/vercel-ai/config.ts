import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Env = Record<string, string | undefined>;

export const defaultAiModel = 'openai/gpt-5.4-mini';
export const defaultDataDirectory = '.data';

export function getOptionalWhatsAppApiKey(env: Env = process.env): string | undefined {
  return env.WHATSAPP_API_KEY?.trim() || env.WHATSAPP_AGENT_API_KEY?.trim() || undefined;
}

export function getWhatsAppApiKey(env: Env = process.env): string {
  const key = getOptionalWhatsAppApiKey(env);
  if (!key) {
    throw new Error('Set WHATSAPP_API_KEY (or legacy WHATSAPP_AGENT_API_KEY) before starting the poller.');
  }
  return key;
}

export function getOptionalAiGatewayApiKey(env: Env = process.env): string | undefined {
  return env.AI_GATEWAY_API_KEY?.trim() || undefined;
}

export function getAiGatewayApiKey(env: Env = process.env): string {
  const key = getOptionalAiGatewayApiKey(env);
  if (!key) {
    throw new Error('Set AI_GATEWAY_API_KEY before starting the poller.');
  }
  return key;
}

export function getAiModel(env: Env = process.env): string {
  return env.AI_MODEL?.trim() || defaultAiModel;
}

export function getDataDirectory(env: Env = process.env): string {
  return resolve(env.APP_DATA_DIR?.trim() || defaultDataDirectory);
}

export function getStorageKey(env: Env = process.env): Buffer {
  const key = env.APP_STORAGE_KEY?.trim();
  if (!key || !/^[0-9a-f]{64}$/i.test(key)) {
    throw new Error(
      'Set APP_STORAGE_KEY to a 64-character hex string (for example: node -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'hex\'))") before running setup or polling.',
    );
  }
  return Buffer.from(key, 'hex');
}

export function isMainModule(moduleUrl: string, argv: readonly string[] = process.argv): boolean {
  const entryArg = argv[1];
  if (!entryArg) return false;
  return fileURLToPath(moduleUrl) === resolve(entryArg);
}
