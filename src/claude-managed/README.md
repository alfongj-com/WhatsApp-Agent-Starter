# Cloudflare Worker and Claude Managed Agents

This Worker connects a personal WhatsApp agent to a long-lived Claude Managed Agents session that can securely shop for you through Menta. One SQLite-backed Durable Object long-polls WhatsApp, queues messages in Claude, and sends Claude’s text replies to the chat. A five-minute cron trigger re-arms the Durable Object if its alarm stops.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alfongj-com/WhatsApp-Agent-Starter)

## Table of Contents

- [Getting Started](#getting-started)
- [Deploy](#deploy)
- [Usage](#usage)
- [Configure Claude or MCP](#configure-claude-or-mcp)
- [Costs](#costs)
- [License](#license)

## Getting Started

### Prerequisites

- A Cloudflare account with Workers enabled. The Free plan is sufficient for one poller.
- Node.js 24 or newer for CLI deployment.
- A personal WhatsApp agent and access to Claude Managed Agents.

### Create the API keys

| Worker secret | Where to get it |
| --- | --- |
| `WHATSAPP_API_KEY` | Create a personal agent under **WhatsApp → Settings → Agents**. Open the agent chat and copy the key from **Chat info → API key**. [WhatsApp developer manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf) |
| `ANTHROPIC_API_KEY` | Create a standard API key in a Claude Console workspace with billing and Managed Agents access. [Claude Console API keys](https://platform.claude.com/settings/keys) · [Managed Agents quickstart](https://platform.claude.com/docs/en/managed-agents/quickstart) |

Cloudflare injects both keys into the Worker at runtime. Stop any other poller using the same WhatsApp key before starting this Worker.

## Deploy

### Deploy to Cloudflare button

Use the button at the top of this guide, sign in to Cloudflare, and enter both keys in the deployment form. Keep the suggested `npm run deploy` command so the Worker learns its public URL for Menta links. The button requires a public repository and deploys its default branch. [Cloudflare deploy button docs](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

### Deploy with Wrangler

From the repository root, install dependencies, sign in, and create a local secrets file.

```sh
npm ci
npx wrangler login
cp .dev.vars.example .dev.vars
```

Fill in the two values in `.dev.vars`, which Git ignores, then upload them with the first deployment.

```sh
npm run deploy -- --secrets-file .dev.vars
```

Remove the local secrets file after deployment. Use `npm run deploy` for subsequent releases. To deploy directly with `npx wrangler deploy`, open `/status` on the Worker once after deployment to enable links from WhatsApp. Keep the Worker name and Durable Object binding and migration in place to preserve the conversation.

The Wrangler config applies Durable Object code updates immediately so the Worker can call new Durable Object methods as soon as it deploys. A redeploy can restart the active alarm. The bridge resumes with the stored WhatsApp offset and Claude session.

### Add or rotate secrets in Cloudflare

1. Open **Workers & Pages** in the Cloudflare dashboard and select your Worker. [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages)
2. Open **Settings → Variables and Secrets → Add**. Select **Secret** as the type and enter the key under its exact name from the table above. Repeat for the second key.
3. Select **Deploy** to activate your changes.

With Wrangler, rotate a key using `npx wrangler secret put WHATSAPP_API_KEY` or `npx wrangler secret put ANTHROPIC_API_KEY`. [Worker secrets docs](https://developers.cloudflare.com/workers/configuration/secrets/)

### Use a custom domain

For a domain with an active Cloudflare zone, open the Worker's **Settings → Domains & Routes → Add → Custom domain**. Enter the hostname. Cloudflare creates the DNS record and TLS certificate. You can also declare your hostname in Wrangler under `routes` with `custom_domain: true`. [Cloudflare custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

Open `/status` on the new domain to use it for future Menta sign-in links. The deploy script does this automatically when Wrangler reports a custom domain.

## Usage

### Connect Menta

1. Ask your agent to buy something or check your recent Menta orders. It replies with a short-lived setup link.
2. Open the link, select **Continue to Menta**, and sign in to your Menta account.
3. Once setup confirms the connection, ask your agent to check your recent orders or send your shopping request again. Menta handles any checkout approvals on its site.

The Worker provisions Claude with the shopping prompt and Menta MCP configuration. It stores your OAuth credential in a Claude Vault and automatically opens a Menta-enabled session after the old one finishes. That session starts with fresh conversation context. A regular redeploy keeps the existing session. If a setup link is missing or expired, open the Worker’s home page and follow **Connect Menta**, or ask again after opening `/status`.

### Check the bridge

Open `GET /status` on the Worker’s URL to arm the poller immediately, then send a new text message to the WhatsApp agent. The first run provisions the Claude agent and cloud environment if needed, then opens a session. The initial installation starts processing messages from the time the Durable Object first runs.

```json
{
  "offset": 42,
  "sessionId": "sesn_...",
  "lastPollTime": "2026-12-07T12:00:00.000Z",
  "lastError": null
}
```

The offset advances after every text message in a WhatsApp batch has reached Claude or has a saved failure notice for the chat. The session ID persists through redeploys and changes when Claude terminates the session. The poll time records the start of the latest update request. The error field holds the most recently recorded error, even after recovery. The endpoint exposes operational metadata, so restrict access to it through Cloudflare if you need that metadata to be private.

The bridge checks Claude history for the delivery reference if an input request has an uncertain outcome. After a two-minute grace period or when the session ends, it makes one final pass through the history. If it still cannot confirm delivery, it queues a WhatsApp notice that quotes the affected message and continues with the remaining messages. It starts a new Claude session if the old one ended.

On restart, the bridge skips any reply chunk that may already have been accepted and queues a WhatsApp notice after the remaining chunks. It queues at most one notice per reply.

### Verify a redeploy

1. Send a WhatsApp message asking Claude to remember a phrase. Wait for its reply and record the `sessionId` from `/status`.
2. Redeploy the same Worker. Check that `sessionId` stays the same and `lastPollTime` keeps advancing.
3. Ask Claude in WhatsApp to repeat the phrase.

## Configure Claude or MCP

To customize an installation, add optional text variables under **Settings → Variables and Secrets** on your Worker. Wrangler preserves these values on redeploy.

| Variable | When it applies |
| --- | --- |
| `AGENT_ID` | Selects an existing Claude agent when opening a new session. |
| `ENVIRONMENT_ID` | Selects an existing Claude environment when opening a new session. |
| `VAULT_ID` | Attaches a Claude Vault when opening a new session. |
| `MCP_SERVER_URL` | Adds a public HTTPS Streamable HTTP MCP server when the Worker first provisions its own Claude agent. |

The default shopping setup uses `https://menta.crossmint.com/mcp`. Setting `AGENT_ID`, `VAULT_ID`, or `MCP_SERVER_URL` selects custom Claude or MCP configuration. For a custom authenticated server, configure it on the agent, attach a matching Vault, and terminate the current session so the bridge can pick up the changes. [Claude MCP connector](https://platform.claude.com/docs/en/managed-agents/mcp-connector) · [Claude Vaults](https://platform.claude.com/docs/en/managed-agents/vaults)

## Costs

- **Cloudflare**. The Workers Free plan includes 100,000 Durable Object requests and 13,000 GB-s of Durable Object duration per day, plus 5 GB of SQLite storage. A 128 MB object active all day uses about 10,800 GB-s. One poller fits within the duration allowance on its own. Busy alarm cycles can re-arm early to stay under the Free plan’s subrequest cap. [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- **Anthropic**. Model tokens are billed at the selected model’s rates. Managed Agents runtime costs $0.08 per session-hour while the session is running. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)

## License

Released under the [MIT License](../../LICENSE).
