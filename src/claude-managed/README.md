# Cloudflare Worker and Claude Managed Agents

This Worker connects a personal WhatsApp agent to a long-lived Claude Managed Agents session. One SQLite-backed Durable Object long-polls WhatsApp, queues messages in Claude, and sends Claude’s text replies to the chat. A five-minute cron trigger re-arms the Durable Object if its alarm stops.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alfongj-com/WhatsApp-Agent-Starter)

## Get your keys

- **WhatsApp**. Open WhatsApp → Settings → Agents → Create an agent. In the agent’s chat, open Chat info → API key. Set the key as `WHATSAPP_API_KEY`. [Meta developer manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf)
- **Anthropic**. Create a key for a Claude Console workspace with billing and Managed Agents access. Set the key as `ANTHROPIC_API_KEY`. [Claude Console API keys](https://platform.claude.com/settings/keys) · [Managed Agents quickstart](https://platform.claude.com/docs/en/managed-agents/quickstart)

## Deploy

The button asks for both keys during setup and deploys the repository’s default branch. Run one installation per WhatsApp key. Stop any local poller using the same key before starting the Worker.

For CLI deployment from a clean clone, use Node.js 24 and run the following from the repository root.

```sh
npm ci
npx wrangler login
```

For the first deploy, create a local ignored `.dev.vars` from `.dev.vars.example`, fill in the two values, and upload both as Worker secrets with the first version.

```sh
npx wrangler deploy --secrets-file .dev.vars
```

Remove the local secrets file after deployment. Subsequent releases use `npx wrangler deploy`. To rotate a key, use `npx wrangler secret put WHATSAPP_API_KEY` or `npx wrangler secret put ANTHROPIC_API_KEY`. Keep the Worker name and Durable Object binding and migration in place to preserve the conversation.

## Check the bridge

Open `GET /status` on the Worker’s URL to arm the poller immediately, then send a new text message to the WhatsApp agent. The first run provisions the Claude agent and cloud environment if needed, then opens a session. The initial installation starts processing messages from the time the Durable Object first runs.

```json
{
  "offset": 42,
  "sessionId": "session_...",
  "lastPollTime": "2026-12-07T12:00:00.000Z",
  "lastError": null
}
```

The offset advances after every text message in a WhatsApp batch has reached Claude. The session ID persists through redeploys and changes when Claude terminates the session. The poll time records the start of the latest update request. The error field holds the most recently recorded error, even after recovery. The endpoint exposes operational metadata, so restrict access to it through Cloudflare if you need that metadata to be private.

The bridge checks Claude history for the delivery reference if an input request has an uncertain outcome. If it cannot confirm acceptance, it holds that batch and reports the problem in status. WhatsApp reply chunks that may have been accepted before an interruption are skipped to avoid sending duplicates. Check the chat if status reports uncertain reply delivery.

## Configure Claude or MCP

Set `AGENT_ID` and `ENVIRONMENT_ID` in `wrangler.jsonc` to use existing resources. These values apply when the bridge creates a session. To switch an existing conversation to another agent or environment, terminate the current session in Claude so the bridge can open a new one with the configured IDs.

Set the public HTTPS Streamable HTTP MCP URL in [the agent config](agent-config.ts) before initial provisioning. The agent config attaches the server via `mcp_servers` and allows the MCP toolset to run. With the URL blank, the starter deploys as a text assistant. To change the MCP server on an existing installation, create or update an agent in Claude and start a new session with that configuration.

The hosted [Menta endpoint](https://menta.crossmint.com/mcp) requires OAuth. To use it with Managed Agents, configure the endpoint on a Claude agent and provide a matching Claude Vault credential. Set `VAULT_ID` in `wrangler.jsonc` to attach that vault when creating a session. Menta handles user approval for checkout. The [Vercel AI SDK starter](../../README.md#vercel-ai-sdk-starter) includes a local Menta OAuth setup page. [Claude MCP connector](https://platform.claude.com/docs/en/managed-agents/mcp-connector) · [Claude Vaults](https://platform.claude.com/docs/en/managed-agents/vaults)

## Costs

- **Cloudflare**. The Workers Free plan includes 100,000 Durable Object requests and 13,000 GB-s of Durable Object duration per day, plus 5 GB of SQLite storage. A 128 MB object active all day uses about 10,800 GB-s. One poller fits within the duration allowance on its own. Busy alarm cycles can re-arm early to stay under the Free plan’s subrequest cap. [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- **Anthropic**. Model tokens are billed at the selected model’s rates. Managed Agents runtime costs $0.08 per session-hour while the session is running. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)
