# WhatsApp Agent Starter

A starter for connecting a personal WhatsApp agent to an AI assistant.

- **Cloudflare Worker + Claude Managed Agents** runs continuously and keeps the conversation across deploys. It supports an optional MCP server. [Cloudflare deployment guide](src/claude-managed/README.md)
- **Vercel AI SDK + Menta** runs locally with an OAuth setup page and a standalone WhatsApp poller. [Local setup](#getting-started)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alfongj-com/WhatsApp-Agent-Starter)

## Table of Contents

- [About the Project](#about-the-project)
- [Getting Started](#getting-started)
- [Usage](#usage)
- [Development](#development)
- [License](#license)

## About the Project

Both backends long-poll the WhatsApp Agent Platform and reply in your agent's chat. The Cloudflare guide covers hosted deployment, Worker secrets, custom domains, and the status endpoint. The rest of this guide covers running the Vercel AI SDK starter with Menta locally.

### Built With

- [Vercel AI SDK](https://ai-sdk.dev/) for the agent and MCP client
- [WhatsApp Agent Platform](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf) for text messages
- [Menta MCP](https://menta.crossmint.com/help) for orders and checkout

## Getting Started

### Prerequisites

- Node.js 24 or newer
- A personal WhatsApp agent. Create it under **WhatsApp → Settings → Agents**, then copy the key from the agent chat's **Chat info → API key**.
- A Menta account and a Vercel AI Gateway API key. [Vercel AI Gateway authentication](https://vercel.com/docs/ai-gateway/authentication-and-byok)

### Installation

Clone the repo, then run these commands from the project root.

```sh
npm ci
cp .env.example .env
```

Fill in your local `.env` file.

| Variable | Value |
| --- | --- |
| `WHATSAPP_AGENT_API_KEY` | The key from your WhatsApp agent's chat info |
| `AI_GATEWAY_API_KEY` | Your Vercel AI Gateway key |
| `APP_STORAGE_KEY` | Generate once with the command below and keep it across restarts |

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

1. Run `npm run setup` and open <http://127.0.0.1:4147> on the same machine. Paste the temporary setup code printed in the terminal, then connect your Menta account. The two API keys stay in `.env`.
2. Once the page shows **Connected**, close the setup process and run `npm run poll` from the same directory.
3. Send a new text message in your personal WhatsApp agent's chat.

## Usage

Try “Check the status of my recent Menta orders.” To start a checkout, send an item or a product link, the store, and your maximum total spend. Follow Menta’s secure approval links in the chat if checkout pauses. Send a follow-up text to check progress. Use Menta’s secure forms for card details, passwords, and verification codes.

### State and scope

This starter runs with one personal WhatsApp agent and one Menta account on one machine. The worker must have sole use of the WhatsApp API key for polling. On first launch it scans retained updates in batches and skips messages older than startup. A large backlog can delay the first reply. Later restarts resume from the persisted offset.

Keep `APP_DATA_DIR` on local persistent storage. The setup server and poller share it, and the poller holds a SQLite process lock in that directory. OAuth credentials, queued messages, and recent chat context are encrypted using `APP_STORAGE_KEY`. Stop the poller before reconnecting a Menta account. If you switch accounts or WhatsApp agents, use a fresh data directory.

If a process stops during a checkout tool call, the worker asks the user to check status before trying again. If WhatsApp may have accepted a reply before a timeout or restart, the worker skips resending that reply. Menta controls payment approvals. The setup site binds to loopback for local use.

## Development

Run `npm run check` for TypeScript and `npm test` for the offline tests.

## License

Released under the [MIT License](LICENSE).
