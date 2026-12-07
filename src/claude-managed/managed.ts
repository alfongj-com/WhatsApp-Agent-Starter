import Anthropic from '@anthropic-ai/sdk';
import type { BetaManagedAgentsSessionEventType } from '@anthropic-ai/sdk/resources/beta/sessions/events';
import type { CredentialCreateParams } from '@anthropic-ai/sdk/resources/beta/vaults/credentials';
import type { SessionCreateParams } from '@anthropic-ai/sdk/resources/beta/sessions/sessions';
import { agentConfig } from './agent-config.ts';

export const replyEvents: BetaManagedAgentsSessionEventType[] = [
  'agent.message', 'session.error', 'session.status_running', 'session.status_idle', 'session.status_terminated',
];

export function managedAgents(apiKey: string, fetcher: typeof fetch) {
  const client = new Anthropic({
    apiKey, baseURL: 'https://api.anthropic.com', fetch: fetcher, maxRetries: 0, timeout: 20_000,
  });
  const { agents, environments, sessions, vaults } = client.beta;
  return {
    async createAgent(mcpServerUrl?: string) {
      return (await agents.create(agentConfig(mcpServerUrl))).id;
    },
    async createEnvironment() {
      return (await environments.create({
        name: 'WhatsApp MCP',
        config: { type: 'cloud', networking: { type: 'limited', allow_mcp_servers: true } },
      })).id;
    },
    async createSession(agent: SessionCreateParams['agent'], environment: string, vault?: string) {
      return (await sessions.create({
        agent, environment_id: environment, ...(vault ? { vault_ids: [vault] } : {}),
      })).id;
    },
    async createMentaVault(auth: CredentialCreateParams['auth']) {
      const vault = await vaults.create({ display_name: 'WhatsApp Agent Starter · Menta' });
      try {
        await vaults.credentials.create(vault.id, { display_name: 'Menta', auth });
      } catch (error) {
        await vaults.delete(vault.id).catch(() => undefined);
        throw error;
      }
      return vault.id;
    },
    async send(session: string, reference: string, text: string, bridgeInstructions?: string) {
      const input = await sessions.events.send(session, { events: [{
        type: 'user.message',
        content: [
          { type: 'text', text: reference },
          ...(bridgeInstructions ? [{ type: 'text' as const, text: bridgeInstructions }] : []),
          { type: 'text', text },
        ],
      }] });
      return input.data?.find(event => event.type === 'user.message')?.id;
    },
    async events(session: string, types: BetaManagedAgentsSessionEventType[], since?: string, page?: string,
      order: 'asc' | 'desc' = 'asc') {
      return sessions.events.list(session, {
        types, order, limit: 30, page, 'created_at[gte]': since,
      });
    },
  };
}

export function anthropicStatus(error: unknown) {
  return error instanceof Anthropic.APIError ? error.status : undefined;
}
