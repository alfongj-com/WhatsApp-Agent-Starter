import Anthropic from '@anthropic-ai/sdk';
import type { BetaManagedAgentsSessionEventType } from '@anthropic-ai/sdk/resources/beta/sessions/events';
import { agentConfig } from './agent-config.ts';

export const replyEvents: BetaManagedAgentsSessionEventType[] = [
  'agent.message', 'session.error', 'session.status_running', 'session.status_idle', 'session.status_terminated',
];

export function managedAgents(apiKey: string, fetcher: typeof fetch) {
  const client = new Anthropic({
    apiKey, baseURL: 'https://api.anthropic.com', fetch: fetcher, maxRetries: 0, timeout: 20_000,
  });
  const { agents, environments, sessions } = client.beta;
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
    async createSession(agent: string, environment: string, vault?: string) {
      return (await sessions.create({
        agent, environment_id: environment, ...(vault ? { vault_ids: [vault] } : {}),
      })).id;
    },
    async send(session: string, reference: string, text: string) {
      await sessions.events.send(session, { events: [{
        type: 'user.message',
        content: [{ type: 'text', text: reference }, { type: 'text', text }],
      }] });
    },
    async events(session: string, types: BetaManagedAgentsSessionEventType[], since?: string, page?: string) {
      return sessions.events.list(session, {
        types, order: 'asc', limit: 30, page, 'created_at[gte]': since,
      });
    },
  };
}

export function anthropicStatus(error: unknown) {
  return error instanceof Anthropic.APIError ? error.status : undefined;
}
