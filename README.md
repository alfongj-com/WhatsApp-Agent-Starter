# WhatsApp Agent Starter

A sample personal WhatsApp agent. It uses Claude under the hood and it can respond to any query, do searches, and connect to external plug-ins. This sample includes [Menta](https://menta.crossmint.com/) as a plug-in to allow you to buy things with the agent.

The sample runs in Cloudflare and includes support for two agent harnesses: Claude Managed Agents and Vercel EVE. 

Give this README to your agent and it can walk you through setting up.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/alfongj-com/WhatsApp-Agent-Starter)

## Table of Contents

- [About the Project](#about-the-project)
- [Choose a Deployment](#choose-a-deployment)
- [Getting Started](#getting-started)
- [Usage](#usage)
- [Development](#development)
- [License](#license)

## About the Project

Both backends use the same WhatsApp API client to long-poll the WhatsApp Agent Platform and reply to text messages in your agent’s chat. Use one poller per WhatsApp agent key.

### Built With

- [Claude Managed Agents](https://platform.claude.com/docs/en/managed-agents/quickstart) or [Vercel AI SDK](https://ai-sdk.dev/) for the agent
- [WhatsApp Agent Platform](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf) for text messages
- [Menta MCP](https://menta.crossmint.com/help) for orders and checkout

## Choose a Deployment

| Poller host | Agent backend | Menta setup | Guide |
| --- | --- | --- | --- |
| **Cloudflare Workers** with a Durable Object | **Claude Managed Agents**, with the conversation stored by Claude | Deploy with two API keys, then ask to shop in WhatsApp and follow the Menta sign-in link. | [Deploy to Cloudflare](src/claude-managed/README.md) |
| **Local machine or always-on Node.js host** with persistent disk | **Vercel AI SDK** using Vercel AI Gateway, with state on the Node host | Required. Connect Menta through the local OAuth setup page. | [Run the Node.js starter](#getting-started) |

These are the two integrations shipped here. The Node.js starter uses Vercel AI SDK as a library and needs a long-running process. A Vercel deployment would need a Daemon and durable state, which this starter does not configure. Claude Managed Agents runs the agent session, while Cloudflare runs its WhatsApp poller.

The [Cloudflare and Claude code](src/claude-managed/) and the [Node.js and Vercel AI SDK code](src/vercel-ai/) have separate entry points. Both use the [WhatsApp API client](src/whatsapp.ts). Set keys and account-specific values in the selected host’s environment.

## Getting Started

Follow these steps for the Node.js starter.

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

On a remote Node.js host, run the setup process on that host and access its loopback port from your machine with an SSH tunnel such as `ssh -L 4147:127.0.0.1:4147 user@host`. Open the same local setup URL, then run `npm run poll` on the host under a process supervisor.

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
