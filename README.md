# WhatsApp Agent Starter

Choose between the [local Vercel AI SDK starter](#vercel-ai-sdk-starter) and the [always-on Cloudflare Worker with Claude Managed Agents](src/claude-managed/README.md).

## Vercel AI SDK starter

A text-first shopping assistant for a personal WhatsApp agent. It uses the Vercel AI SDK's ToolLoopAgent and MCP client to talk to Menta over Streamable HTTP. The setup page handles Menta OAuth, and a separate Node process long-polls the WhatsApp Agent Platform.

### Run locally

1. Install Node.js 24 or newer and run `npm ci`.
2. Set the variables in [the environment template](.env.example) in your shell or a private `.env` file. Get the WhatsApp API key from your agent's chat info in WhatsApp and create a Vercel AI Gateway API key. Generate the storage key once with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` and keep it across restarts.
3. Run `npm run setup` and open http://127.0.0.1:4147 on the same machine. Paste the temporary setup code printed in the terminal, then connect your Menta account. Once the page shows **Connected**, you can close the setup process.
4. From the same directory and with the same environment, run `npm run poll` in a terminal or supervise it as a standalone process. Send a new text message in the chat with your personal WhatsApp agent.

Try “Check the status of my recent Menta orders.” To start a checkout, send an item or a product link, the store, and your maximum total spend. Follow Menta’s secure approval links in the chat if checkout pauses. Send a follow-up text to check progress. Use Menta’s secure forms for card details, passwords, and verification codes.

### State and scope

This starter runs with one personal WhatsApp agent and one Menta account on one machine. The worker must have sole use of the WhatsApp API key for polling. On first launch it scans retained updates in batches and skips messages older than startup. A large backlog can delay the first reply. Later restarts resume from the persisted offset.

Keep `APP_DATA_DIR` on local persistent storage. The setup server and poller share it, and the poller holds a SQLite process lock in that directory. OAuth credentials, queued messages, and recent chat context are encrypted using `APP_STORAGE_KEY`. Stop the poller before reconnecting a Menta account. If you switch accounts or WhatsApp agents, use a fresh data directory.

If a process stops during a checkout tool call, the worker asks the user to check status before trying again. If WhatsApp may have accepted a reply before a timeout or restart, the worker skips resending that reply. Menta controls payment approvals. The setup site binds to loopback for local use.

## Checks

Run `npm run check` for TypeScript and `npm test` for the offline tests.

- [WhatsApp Agent Platform manual](https://www.whatsapp.com/developer/WhatsApp-Agent-Platform-Developer-Manual.pdf)
- [Menta help](https://menta.crossmint.com/help)
