# WhatsApp Agent Starter

A starter repository for running a **personal WhatsApp AI agent** connected to [**Menta**](https://menta.crossmint.com/) (an open-source MCP server for online shopping and order tracking), and extensible to custom MCP servers.

It ships with **two independent agent backends** sharing a common WhatsApp Agent Platform client:

- **Option A — Cloudflare Workers + Claude Managed Agents (Recommended)** (`src/claude-managed/`): Deploy to Cloudflare Workers with a SQLite-backed Durable Object poller and a long-lived Claude Managed Agents session. Connect Menta directly from WhatsApp chat.
- **Option B — Node.js + Vercel AI SDK** (`src/vercel-ai/`): Self-host on any always-on Node.js 24+ machine with persistent disk, using the Vercel AI SDK (`ToolLoopAgent`) via Vercel AI Gateway and local encrypted state.

> **Using a coding agent to set this up?** Hand it this `README.md` and [`AGENTS.md`](AGENTS.md) for a step-by-step setup and verification workflow.

## Table of Contents

- [WhatsApp Agents & Menta](#whatsapp-agents--menta)
- [Architecture & Flow](#architecture--flow)
- [Choose Your Backend](#choose-your-backend)
- [Option A: Cloudflare Workers + Claude Managed Agents (Recommended)](#option-a-cloudflare-workers--claude-managed-agents-recommended)
- [Option B: Node.js + Vercel AI SDK](#option-b-nodejs--vercel-ai-sdk)
- [Environment Variables](#environment-variables)
- [Project Structure & Customization](#project-structure--customization)
- [Commands, Verification & Troubleshooting](#commands-verification--troubleshooting)
- [License](#license)

## WhatsApp Agents & Menta

### Personal WhatsApp Agents

This starter uses Meta's **WhatsApp Agent Platform** (`https://api.whatsapp.com/agent/v1`) for personal third-party agents. Unlike the WhatsApp Business API, you do not need a Meta business account or an inbound webhook: you create an agent inside your own WhatsApp app under **WhatsApp → Settings → Agents**, copy its API key from **Chat info → API key**, and long-poll for incoming messages.

- [About adding and chatting with third-party agents](https://faq.whatsapp.com/1050934623978152) (WhatsApp Help Center)
- [How to add, remove, and manage third-party agents](https://faq.whatsapp.com/1022679690578731) (WhatsApp Help Center)
- [WhatsApp Agent Platform Developer Manual (PDF)](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf)
- [WhatsApp Third-Party Agents Terms](https://www.whatsapp.com/legal/third-party-agents-terms)

**Important notes:**

- **Limit**: Each WhatsApp account can add up to **5 personal 1:1 agents**.
- **Availability**: Third-party agents are subject to WhatsApp's regional rollout.
- **Privacy (Non-E2EE relay)**: Messages with third-party agents are relayed through WhatsApp's Agent Platform API and are not end-to-end encrypted like standard WhatsApp chats.
- **Single poller per key**: Run only **one** poller (either Cloudflare or Node.js, never both) for a given WhatsApp agent API key.

### Menta MCP (Shopping & Orders)

[**Menta**](https://menta.crossmint.com/) by Crossmint is an open-source MCP server (`https://menta.crossmint.com/mcp`) that lets your agent check order status and initiate online checkouts. Sensitive steps (payment details, passwords, verification codes, and spending approvals) happen on Menta's secure web pages rather than in WhatsApp chat.

- [Menta](https://menta.crossmint.com/) · [Menta Help](https://menta.crossmint.com/help) · [Crossmint/menta on GitHub](https://github.com/Crossmint/menta)

## Architecture & Flow

Both backends long-poll the WhatsApp Agent Platform for text messages and connect to Menta via OAuth 2.1 + PKCE and Streamable HTTP MCP.

```mermaid
flowchart LR
  User["WhatsApp Chat<br/>(Personal 1:1 Agent)"] <-->|"Text & replies"| WA["WhatsApp Agent Platform<br/>api.whatsapp.com/agent/v1"]

  subgraph OptionA["Option A: Cloudflare Workers + Claude Managed Agents"]
    direction TB
    DO["Cloudflare Worker +<br/>WhatsAppBridge Durable Object<br/>(5-min cron safety net)"]
    Claude["Claude Managed Agents<br/>(Session + Vault)"]
    DO <-->|"Events & replies"| Claude
    DO -.->|"In-chat /menta/* OAuth<br/>stores token in Vault"| Claude
  end

  subgraph OptionB["Option B: Node.js 24+ + Vercel AI SDK"]
    direction TB
    Poller["Node.js Poller (poll.ts)<br/>+ Encrypted .data/ & SQLite lock"]
    AISDK["Vercel AI SDK ToolLoopAgent<br/>(via Vercel AI Gateway)"]
    Setup["Local OAuth Setup<br/>(127.0.0.1:4147)"]
    Poller <-->|"Turns & history"| AISDK
    Setup -.->|"Writes encrypted<br/>Menta OAuth token"| Poller
  end

  Menta["Menta MCP Server<br/>menta.crossmint.com/mcp<br/>(or custom MCP)"]

  WA <-->|"Long-poll + send<br/>(WHATSAPP_API_KEY)"| DO
  WA <-->|"Long-poll + send<br/>(WHATSAPP_API_KEY)"| Poller
  Claude <-->|"MCP tools +<br/>Vault OAuth"| Menta
  AISDK <-->|"MCP tools +<br/>local OAuth"| Menta
```

## Choose Your Backend

| | Option A: Cloudflare Workers + Claude Managed Agents *(Recommended)* | Option B: Node.js + Vercel AI SDK |
| --- | --- | --- |
| **Host** | Cloudflare Workers + SQLite Durable Object (Free plan fits one poller) | Local machine or always-on Node.js 24+ server with persistent disk |
| **Agent runtime** | [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) | [Vercel AI SDK](https://ai-sdk.dev/) (`ToolLoopAgent`) via [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) |
| **Default model** | `claude-sonnet-4-6` (configurable via `CLAUDE_MODEL`) | `openai/gpt-5.4-mini` (configurable via `AI_MODEL`) |
| **State & secrets** | Durable Object SQLite + Claude session & Vault + Worker secrets | Local AES-256-GCM encrypted `.data/` + SQLite process lock + `.env` |
| **Menta onboarding** | Zero local setup: ask to shop in WhatsApp and follow the sign-in link | Run `npm run setup` and sign in at `http://127.0.0.1:4147` |
| **Custom MCP** | `MCP_SERVER_URL` (+ `AGENT_ID` / `VAULT_ID`) or `src/claude-managed/agent-config.ts` | Edit `src/vercel-ai/menta.ts` and `src/vercel-ai/agent.ts` |
| **Code & guide** | [`src/claude-managed/`](src/claude-managed/) · [Full Cloudflare Guide](src/claude-managed/README.md) | [`src/vercel-ai/`](src/vercel-ai/) · [Node.js Quickstart below](#option-b-nodejs--vercel-ai-sdk) |

> **Why doesn't Option B deploy to Cloudflare or serverless Vercel?** Option B uses the Vercel AI SDK as a library inside a long-running Node.js polling loop (`src/vercel-ai/poll.ts`) backed by a local SQLite lock and encrypted disk state. Only Option A (`src/claude-managed/`) targets Cloudflare Workers.

## Option A: Cloudflare Workers + Claude Managed Agents (Recommended)

Deploy the Worker, supply two API keys, and connect Menta directly from your WhatsApp chat.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alfongj-com/WhatsApp-Agent-Starter)

### Prerequisites

- A Cloudflare account with Workers enabled (the Workers Free plan is sufficient for one poller).
- A personal WhatsApp agent API key (**WhatsApp → Settings → Agents → Chat info → API key**).
- An Anthropic API key from a Claude Console workspace with billing and Managed Agents access ([Claude Console API keys](https://platform.claude.com/settings/keys) · [Managed Agents quickstart](https://platform.claude.com/docs/en/managed-agents/quickstart)).
- Node.js 24+ (only needed if deploying via Wrangler CLI).

### Quickstart

1. **One-click deploy**: Click **Deploy to Cloudflare** above, enter `WHATSAPP_API_KEY` and `ANTHROPIC_API_KEY`, and keep the default `npm run deploy` command so the Worker automatically registers its public URL for Menta links. ([Cloudflare Deploy Buttons docs](https://developers.cloudflare.com/workers/platform/deploy-buttons/))
2. **Or deploy with Wrangler CLI**:
   ```sh
   npm ci
   npx wrangler login
   cp .dev.vars.example .dev.vars
   # Fill in WHATSAPP_API_KEY and ANTHROPIC_API_KEY in .dev.vars
   npm run deploy -- --secrets-file .dev.vars
   rm .dev.vars
   ```
3. **Connect Menta & test**:
   - Send a text message to your WhatsApp agent (for example, *"Check my recent Menta orders"* or *"Buy me..."*).
   - Tap the short-lived Menta sign-in link it replies with, sign in to Menta, and the Worker stores your OAuth token in a Claude Vault and opens a Menta-enabled session.
   - Check `GET /status` on your Worker URL anytime to confirm `offset`, `sessionId`, `lastPollTime`, and `lastError`.

For custom domains, rotating secrets, attaching custom Claude agents/Vaults/MCP servers, redeploy verification, and Cloudflare/Anthropic cost details, see the [**Cloudflare & Claude Managed Agents Guide**](src/claude-managed/README.md).

## Option B: Node.js + Vercel AI SDK

Run the poller and [Vercel AI SDK `ToolLoopAgent`](https://ai-sdk.dev/docs/agents/overview) on your own machine or an always-on Node.js server with persistent disk.

### Prerequisites

- **Node.js 24 or newer** (uses native TypeScript stripping and `node:sqlite`).
- A personal WhatsApp agent API key (**WhatsApp → Settings → Agents → Chat info → API key**).
- A [Menta](https://menta.crossmint.com/) account.
- A [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) API key ([Authentication & BYOK](https://vercel.com/docs/ai-gateway/authentication-and-byok)).

### Quickstart

1. **Install dependencies and create `.env`**:
   ```sh
   npm ci
   cp .env.example .env
   ```
2. **Generate `APP_STORAGE_KEY`** (generate once and keep it across restarts):
   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```
3. **Fill in `.env`** with `WHATSAPP_API_KEY`, `AI_GATEWAY_API_KEY`, and `APP_STORAGE_KEY` (optionally set `AI_MODEL` or `APP_DATA_DIR`).
4. **Connect Menta locally**:
   ```sh
   npm run setup
   ```
   Open <http://127.0.0.1:4147> on the same machine, paste the one-time setup code printed in your terminal, and sign in to Menta.
5. **Start the poller**:
   Once the setup page shows **Connected**, stop the setup process (`Ctrl+C`) and start polling from the same directory:
   ```sh
   npm run poll
   ```
6. **Send a message** in your personal WhatsApp agent chat (e.g., *"Check the status of my recent Menta orders."*).

> **Running on a remote Node.js host?** Run `npm run setup` on the remote host and forward its loopback port over SSH:
> ```sh
> ssh -L 4147:127.0.0.1:4147 user@host
> ```
> Open <http://127.0.0.1:4147> locally to complete Menta OAuth, stop the setup server, and run `npm run poll` on the host under a process supervisor (such as `systemd`, `pm2`, or `tmux`).

### Usage & Safety Notes

- **Shopping flow**: Send an item or product link, the store, and your maximum total spend (budget ceiling including taxes, fees, and delivery). Follow Menta's secure HTTPS approval links in chat when checkout pauses, and send a follow-up text to check progress. Never type card numbers, passwords, or verification codes into WhatsApp.
- **State & encryption (Option B)**: `APP_DATA_DIR` (default `.data`) stores encrypted OAuth tokens, queued messages, and up to 8 recent turns per user using AES-256-GCM (`APP_STORAGE_KEY`), guarded by a SQLite process lock (`worker.lock.db`). Stop the poller before reconnecting Menta, and use a fresh data directory if you switch WhatsApp agents or Menta accounts.
- **Crash-safe delivery**: Both backends avoid replaying interrupted checkout tool calls (asking you to check status first) and skip resending replies whose delivery to WhatsApp was uncertain after a timeout or restart.

## Environment Variables

Both backends accept **`WHATSAPP_API_KEY`**. For backward compatibility, the Node.js backend (`src/vercel-ai/`) also falls back to **`WHATSAPP_AGENT_API_KEY`** if `WHATSAPP_API_KEY` is unset.

### Option A — Cloudflare Workers + Claude Managed Agents (`.dev.vars` / Worker Secrets & Variables)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `WHATSAPP_API_KEY` | Yes (Secret) | — | Personal WhatsApp agent API key from **Chat info → API key**. |
| `ANTHROPIC_API_KEY` | Yes (Secret) | — | Anthropic API key with billing and Managed Agents access. |
| `CLAUDE_MODEL` | No | `claude-sonnet-4-6` | Claude model override applied when opening a new session (auto-provisioned agent or existing `AGENT_ID`). |
| `AGENT_ID` | No | *(auto-provisioned)* | Existing Claude Managed Agent ID to use when opening a new session. |
| `ENVIRONMENT_ID` | No | *(auto-provisioned)* | Existing Claude cloud environment ID to use when opening a new session. |
| `VAULT_ID` | No | *(auto-provisioned)* | Existing Claude Vault ID to attach when opening a new session. |
| `MCP_SERVER_URL` | No | `https://menta.crossmint.com/mcp` | Custom public HTTPS Streamable HTTP MCP server URL for a newly provisioned agent. |

### Option B — Node.js + Vercel AI SDK (`.env`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `WHATSAPP_API_KEY` | Yes | — | Personal WhatsApp agent API key (falls back to legacy `WHATSAPP_AGENT_API_KEY` if unset). |
| `AI_GATEWAY_API_KEY` | Yes | — | Vercel AI Gateway API key ([Auth & BYOK docs](https://vercel.com/docs/ai-gateway/authentication-and-byok)). |
| `APP_STORAGE_KEY` | Yes | — | 64-character hex key for AES-256-GCM encryption of local state and Menta OAuth tokens. Keep constant across restarts. |
| `AI_MODEL` | No | `openai/gpt-5.4-mini` | Model identifier routed through Vercel AI Gateway. |
| `APP_DATA_DIR` | No | `.data` | Local persistent directory for encrypted state and SQLite worker lock. |

## Project Structure & Customization

```text
.
├── src/
│   ├── whatsapp.ts              # Shared WhatsApp Agent Platform v1 client & 4096-char text splitter
│   ├── menta-config.ts          # Shared Menta MCP & OAuth endpoint constants
│   ├── claude-managed/          # Option A: Cloudflare Workers + Claude Managed Agents
│   │   ├── worker.ts            #   Worker HTTP routes (/, /menta/*, /status), cron trigger, WhatsAppBridge DO
│   │   ├── bridge.ts            #   Durable Object alarm loop, polling, reconciliation & outbox state machine
│   │   ├── bridge-types.ts      #   Bridge settings, storage, and persisted state types
│   │   ├── bridge-errors.ts     #   Error classification & retry/backoff helpers
│   │   ├── managed.ts           #   @anthropic-ai/sdk beta wrapper (agents, environments, sessions, vaults)
│   │   ├── agent-config.ts      #   Default Claude prompt, model (CLAUDE_MODEL), and MCP toolset config
│   │   ├── menta-setup.ts       #   In-chat & web OAuth 2.1 + PKCE flow storing credentials in a Claude Vault
│   │   ├── deploy.ts            #   Wrangler deploy wrapper that arms /status automatically
│   │   └── README.md            #   Deep-dive Cloudflare & Claude operations guide
│   └── vercel-ai/               # Option B: Node.js 24+ + Vercel AI SDK
│       ├── config.ts            #   Validated env loading (WHATSAPP_API_KEY / legacy fallback, AI Gateway, storage)
│       ├── poll.ts              #   Long-running Node poller with SQLite process lock & backoff
│       ├── inbox.ts             #   4-phase crash-safe inbox state machine & 8-turn per-user history
│       ├── agent.ts             #   Vercel AI SDK ToolLoopAgent, system prompt, model (AI_MODEL) & Menta tools
│       ├── menta.ts             #   Local OAuth 2.1 + PKCE client & @ai-sdk/mcp connector
│       ├── setup.ts             #   Loopback OAuth setup server (127.0.0.1:4147) gated by terminal setup code
│       └── storage.ts           #   AES-256-GCM atomic file store & node:sqlite exclusive lock
├── test/                        # Offline node:test unit & round-trip tests
├── .github/workflows/ci.yml     # CI workflow (typechecks, offline tests, wrangler dry-run)
├── AGENTS.md                    # Concise architecture, invariants & setup guide for AI coding agents
├── wrangler.jsonc               # Cloudflare Worker, Durable Object & cron configuration
├── .dev.vars.example            # Option A secrets/vars template
└── .env.example                 # Option B environment template
```

### Where to Customize

- **System prompt & behavior**:
  - Option A: Edit `agentConfig()` in [`src/claude-managed/agent-config.ts`](src/claude-managed/agent-config.ts).
  - Option B: Edit `instructions` in [`src/vercel-ai/agent.ts`](src/vercel-ai/agent.ts).
- **Model**:
  - Option A: Set `CLAUDE_MODEL` (applied when opening a new session) or edit `DEFAULT_CLAUDE_MODEL` in [`src/claude-managed/agent-config.ts`](src/claude-managed/agent-config.ts).
  - Option B: Set `AI_MODEL` in `.env` or edit `defaultAiModel` in [`src/vercel-ai/config.ts`](src/vercel-ai/config.ts).
- **MCP servers & tools**:
  - Option A: Set `MCP_SERVER_URL` (for public Streamable HTTP servers) or configure `AGENT_ID` + `VAULT_ID` for authenticated servers ([Claude MCP connector](https://platform.claude.com/docs/en/managed-agents/mcp-connector) · [Claude Vaults](https://platform.claude.com/docs/en/managed-agents/vaults)).
  - Option B: Replace or add MCP clients in [`src/vercel-ai/menta.ts`](src/vercel-ai/menta.ts) and pass their tools into `ToolLoopAgent` in [`src/vercel-ai/agent.ts`](src/vercel-ai/agent.ts).
- **WhatsApp transport & chunking**:
  - Edit [`src/whatsapp.ts`](src/whatsapp.ts) (used by both backends).

## Commands, Verification & Troubleshooting

### npm Scripts

| Script | Backend | Purpose |
| --- | --- | --- |
| `npm run deploy` | Option A (Cloudflare) | Deploy Worker via Wrangler and automatically call `GET /status` to arm polling and record origin. |
| `npm run check:worker` | Option A (Cloudflare) | Run `wrangler deploy --dry-run` to validate the Worker bundle and bindings offline. |
| `npm run setup` | Option B (Node.js) | Start the loopback Menta OAuth setup server on `http://127.0.0.1:4147`. |
| `npm run poll` | Option B (Node.js) | Run the long-polling WhatsApp agent loop using `.env` and `APP_DATA_DIR`. |
| `npm run check` | Both | Typecheck Node/tests (`tsconfig.json`) and Cloudflare Worker (`tsconfig.worker.json`). |
| `npm test` | Both | Run the offline `node --test` suite (no external network calls). |
| `npm run verify` | Both | Run `npm run check && npm test`. |

### Troubleshooting

- **Missing or conflicting replies / duplicate pollers**: Only one process can poll a given WhatsApp agent API key. Stop your local `npm run poll` before deploying to Cloudflare (or vice versa).
- **Non-text messages**: This starter processes text messages. Media, voice notes, and reactions are skipped or answered with a short text prompt.
- **First-run delay**: On initial startup, the poller scans retained updates in batches and skips messages older than startup. A large existing chat backlog can briefly delay the first reply; later restarts resume from the persisted offset.
- **Node.js `Another poller or Menta setup request is using this data directory`**: `npm run poll` holds an exclusive SQLite lock in `APP_DATA_DIR`. Stop the poller before running `npm run setup` to reconnect Menta.
- **Node.js `This data directory belongs to a different WhatsApp agent`**: Each `APP_DATA_DIR` is bound to one WhatsApp agent and Menta account. Point `APP_DATA_DIR` to a fresh directory when switching accounts.
- **Env var name (`WHATSAPP_API_KEY` vs `WHATSAPP_AGENT_API_KEY`)**: Use `WHATSAPP_API_KEY` everywhere. Existing Node.js setups using `WHATSAPP_AGENT_API_KEY` continue to work via automatic fallback.
- **Cloudflare Menta setup link missing or expired**: Open `GET /status` on your Worker URL (to record the Worker's HTTPS origin) or open the Worker's home page (`/`) and click **Connect Menta**.

## License

Released under the [MIT License](LICENSE).
