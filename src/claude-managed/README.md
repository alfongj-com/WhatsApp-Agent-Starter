# Cloudflare Worker and Claude Managed Agents

This Worker connects a personal WhatsApp agent to a long-lived [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) session that can securely shop for you through [Menta](https://menta.crossmint.com/). One SQLite-backed Durable Object (`WhatsAppBridge`) long-polls the WhatsApp Agent Platform, queues messages in Claude, and sends Claude’s text replies back to the chat. A five-minute cron trigger re-arms the Durable Object if its alarm stops.

> Looking for the architecture overview, backend comparison, or self-hosted Node.js + Vercel AI SDK option? See the [root README](../../README.md).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alfongj-com/WhatsApp-Agent-Starter)

## Table of Contents

- [Getting Started](#getting-started)
- [Deploy](#deploy)
- [Usage](#usage)
- [Configure Claude or MCP](#configure-claude-or-mcp)
- [Verification](#verification)
- [Costs](#costs)
- [License](#license)

## Getting Started

### Prerequisites

- A Cloudflare account with Workers enabled. The Workers Free plan is sufficient for one poller.
- Node.js 24 or newer for CLI deployment (`npm run deploy`).
- A personal WhatsApp agent ([About third-party agents](https://faq.whatsapp.com/1050934623978152) · [Add & manage agents](https://faq.whatsapp.com/1022679690578731)) and access to Claude Managed Agents.

### Create the API keys

| Worker secret | Where to get it |
| --- | --- |
| `WHATSAPP_API_KEY` | Create a personal agent under **WhatsApp → Settings → Agents**. Open the agent chat and copy the key from **Chat info → API key**. [WhatsApp Developer Manual (PDF)](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf) |
| `ANTHROPIC_API_KEY` | Create a standard API key in a Claude Console workspace with billing and Managed Agents access. [Claude Console API keys](https://platform.claude.com/settings/keys) · [Managed Agents quickstart](https://platform.claude.com/docs/en/managed-agents/quickstart) |

Cloudflare injects both keys into the Worker at runtime. Stop any other poller (such as a local `npm run poll`) using the same WhatsApp key before starting this Worker.

## Deploy

### Deploy to Cloudflare button

Use the button at the top of this guide, sign in to Cloudflare, and enter both keys in the deployment form. Keep the suggested `npm run deploy` command so the Worker learns its public URL for Menta links. The button requires a public repository and deploys its default branch. [Cloudflare deploy button docs](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

### Deploy with Wrangler

From the repository root, install dependencies, sign in, and create a local secrets file:

```sh
npm ci
npx wrangler login
cp .dev.vars.example .dev.vars
```

Fill in `WHATSAPP_API_KEY` and `ANTHROPIC_API_KEY` in `.dev.vars` (which Git ignores), then upload them with the first deployment:

```sh
npm run deploy -- --secrets-file .dev.vars
```

Remove the local `.dev.vars` file after deployment. Use `npm run deploy` for subsequent releases. If you deploy directly with `npx wrangler deploy`, open `GET /status` on the Worker once afterward so it records its public HTTPS origin for Menta links. Keep the Worker name, `BRIDGE` Durable Object binding, and `v1` SQLite migration in `wrangler.jsonc` intact to preserve the conversation and WhatsApp offset.

The Wrangler config applies Durable Object code updates immediately (`code_update_strategy.mode = "immediate"`) so the Worker can call new Durable Object methods as soon as it deploys. A redeploy can restart the active alarm; the bridge resumes with the stored WhatsApp offset and Claude session.

### Add or rotate secrets in Cloudflare

1. Open **Workers & Pages** in the Cloudflare dashboard and select your Worker. [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages)
2. Open **Settings → Variables and Secrets → Add**. Select **Secret** as the type and enter the key under its exact name (`WHATSAPP_API_KEY` or `ANTHROPIC_API_KEY`). Repeat for the second key.
3. Select **Deploy** to activate your changes.

With Wrangler, rotate a key using:

```sh
npx wrangler secret put WHATSAPP_API_KEY
npx wrangler secret put ANTHROPIC_API_KEY
```

See [Cloudflare Worker secrets docs](https://developers.cloudflare.com/workers/configuration/secrets/).

### Use a custom domain

For a domain with an active Cloudflare zone, open the Worker's **Settings → Domains & Routes → Add → Custom domain** and enter the hostname. Cloudflare creates the DNS record and TLS certificate. You can also declare your hostname in `wrangler.jsonc` under `routes` with `custom_domain: true`. [Cloudflare custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

Open `/status` on the new domain so future Menta sign-in links use that origin. `npm run deploy` does this automatically when Wrangler reports a custom domain.

## Usage

### Connect Menta

1. Ask your agent in WhatsApp to buy something or check your recent Menta orders. It replies with a short-lived setup link.
2. Open the link, select **Continue to Menta**, and sign in to your Menta account.
3. Once setup confirms the connection, ask your agent to check your recent orders or resend your shopping request. Menta handles payment and checkout approvals on its own secure site.

The Worker provisions Claude with the shopping prompt and Menta MCP configuration, stores your renewable OAuth credential in a Claude Vault, and automatically opens a Menta-enabled session after the previous one finishes. That new session starts with fresh conversation context; a regular code redeploy keeps the existing session. If a setup link is missing or expired, open the Worker’s home page (`/`) and follow **Connect Menta**, or ask again after opening `/status`.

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

- `offset` advances after every text message in a WhatsApp batch has reached Claude or has a saved failure notice for the chat.
- `sessionId` persists through redeploys and changes when Claude terminates the session (or after switching to a Menta-enabled session).
- `lastPollTime` records the start of the latest update request.
- `lastError` holds the most recently recorded error, even after recovery.

> `/status` exposes operational metadata; restrict access to it through Cloudflare if you need that metadata to be private.

#### Delivery & restart guarantees

- If an inbound request to Claude has an uncertain outcome, the bridge checks Claude session history for the WhatsApp delivery reference. After a two-minute grace period or when the session ends, it makes one final history pass; if delivery still cannot be confirmed, it queues a WhatsApp notice quoting the affected message and moves on, starting a new session if the old one ended.
- On restart, the bridge skips any reply chunk that may already have been accepted by WhatsApp and queues at most one WhatsApp notice per reply after the remaining chunks.

### Verify a redeploy

1. Send a WhatsApp message asking Claude to remember a phrase. Wait for its reply and record `sessionId` from `GET /status`.
2. Redeploy the same Worker (`npm run deploy`). Confirm that `sessionId` stays the same and `lastPollTime` keeps advancing.
3. Ask Claude in WhatsApp to repeat the phrase.

## Configure Claude or MCP

To customize an installation, add optional text variables under **Settings → Variables and Secrets** on your Worker. `wrangler.jsonc` sets `"keep_vars": true`, so Wrangler preserves these values on redeploy.

| Variable | Default | When it applies |
| --- | --- | --- |
| `CLAUDE_MODEL` | `claude-sonnet-4-6` | Overrides the Claude model when opening a new session (for both auto-provisioned agents and existing `AGENT_ID`s). |
| `AGENT_ID` | *(auto-provisioned)* | Selects an existing Claude agent when opening a new session. |
| `ENVIRONMENT_ID` | *(auto-provisioned)* | Selects an existing Claude environment when opening a new session. |
| `VAULT_ID` | *(auto-provisioned)* | Attaches an existing Claude Vault when opening a new session. |
| `MCP_SERVER_URL` | `https://menta.crossmint.com/mcp` | Adds a public HTTPS Streamable HTTP MCP server when the Worker first provisions its own Claude agent. |

The default shopping setup uses `https://menta.crossmint.com/mcp`. Setting `AGENT_ID`, `VAULT_ID`, or `MCP_SERVER_URL` disables the built-in `/menta/*` onboarding flow in favor of your custom Claude or MCP configuration. For a custom authenticated MCP server, configure it on the agent, attach a matching Vault, and terminate the current session so the bridge picks up the changes. [Claude MCP connector](https://platform.claude.com/docs/en/managed-agents/mcp-connector) · [Claude Vaults](https://platform.claude.com/docs/en/managed-agents/vaults)

## Verification

Before deploying local changes, run the offline checks from the repository root:

```sh
npm run verify        # Typecheck (Node + Worker tsconfig) and run offline unit tests
npm run check:worker  # Bundle and validate wrangler.jsonc via wrangler deploy --dry-run
```

## Costs

- **Cloudflare**: The Workers Free plan includes 100,000 Durable Object requests and 13,000 GB-s of Durable Object duration per day, plus 5 GB of SQLite storage. A 128 MB object active all day uses about 10,800 GB-s, so one poller fits within the Free plan allowance on its own. Busy alarm cycles re-arm early to stay under the Free plan’s subrequest cap. [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
- **Anthropic**: Model tokens are billed at the selected model’s rates. Managed Agents runtime costs $0.08 per session-hour while the session is running. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing)

## License

Released under the [MIT License](../../LICENSE).
