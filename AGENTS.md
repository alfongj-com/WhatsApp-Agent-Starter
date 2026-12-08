# AGENTS.md

Concise operating guide for AI coding agents working on or walking a user through **WhatsApp Agent Starter**.

## Repository Map

Two independent agent backends share the WhatsApp Agent Platform client and Menta endpoint config:

- **Shared (`src/`)**
  - `src/whatsapp.ts` — Zod-validated WhatsApp Agent Platform v1 client (`updates`, `read`, `reply`, `send`), `WhatsAppError`, `WhatsAppRequestNotStarted`, and `splitWhatsAppText` (4096-char surrogate-pair-safe chunking).
  - `src/menta-config.ts` — Shared Menta MCP & OAuth endpoint constants (`menta.crossmint.com/mcp`).
- **Option A — Cloudflare Workers + Claude Managed Agents (`src/claude-managed/`)**
  - `worker.ts` — Worker HTTP router (`/`, `/menta/*`, `/status`), 5-minute cron trigger, `WhatsAppBridge` Durable Object wrapper.
  - `bridge.ts` — Durable Object alarm loop, long-polling, Claude event relay, delivery reconciliation, outbox, and Menta vault switch drain.
  - `bridge-types.ts` — Bridge settings, storage, and state interfaces.
  - `bridge-errors.ts` — Error classification and retry/backoff helpers.
  - `managed.ts` — `@anthropic-ai/sdk` beta wrapper (agents, environments, sessions, vaults, events).
  - `agent-config.ts` — Default system prompt, `CLAUDE_MODEL` (default `claude-sonnet-4-6`), `[CONNECT_MENTA]` marker, and MCP toolset config.
  - `menta-setup.ts` — HTTPS OAuth 2.1 + PKCE flow storing renewable credentials in a Claude Vault.
  - `deploy.ts` — Node.js CLI wrapper around `wrangler deploy` that auto-hits `GET /status` to arm the poller and record origin.
  - `README.md` — Deep-dive Cloudflare & Claude operations guide.
- **Option B — Node.js 24+ + Vercel AI SDK (`src/vercel-ai/`)**
  - `config.ts` — Validated env loading (`WHATSAPP_API_KEY` with fallback to legacy `WHATSAPP_AGENT_API_KEY`, `AI_GATEWAY_API_KEY`, `AI_MODEL`, `APP_STORAGE_KEY`, `APP_DATA_DIR`).
  - `poll.ts` — Long-running Node poller with SQLite exclusive lock and backoff.
  - `inbox.ts` — 4-phase (`new` → `processing` → `ready` → `sending`) crash-safe state machine and 8-turn per-user history.
  - `agent.ts` — Vercel AI SDK (`ai`) `ToolLoopAgent` (default model `openai/gpt-5.4-mini` via Vercel AI Gateway) + Menta MCP tools.
  - `menta.ts` — Local OAuth 2.1 + PKCE client (`127.0.0.1:4147/oauth/callback`) and `@ai-sdk/mcp` client.
  - `setup.ts` — Loopback setup web server gated by per-run terminal `setup_code`.
  - `storage.ts` — AES-256-GCM atomic file store (`APP_STORAGE_KEY`) and `node:sqlite` (`DatabaseSync`) process lock.
- **Verification & CI**
  - `test/` — Offline `node --test` unit and round-trip tests.
  - `.github/workflows/ci.yml` — CI workflow running typechecks, offline tests, and Wrangler dry-run.

## Runtime Boundaries (Strict)

1. **Cloudflare Worker boundary (`tsconfig.worker.json`)**:
   - Covers `src/claude-managed/**/*.ts` (excluding `deploy.ts`), `src/whatsapp.ts`, and `src/menta-config.ts`.
   - Compiled against `lib: ["es2024"]` and `@cloudflare/workers-types`.
   - **Never import Node-only modules** (`node:fs`, `node:http`, `node:sqlite`, `node:crypto`, `process.env`, etc.) in Worker code or shared files (`src/whatsapp.ts`, `src/menta-config.ts`). Use Web APIs (`fetch`, `crypto`, `URL`, `AbortSignal`) and Cloudflare `env`/Durable Object storage.
2. **Node.js 24+ boundary (`tsconfig.json`)**:
   - Covers `src/vercel-ai/**/*.ts`, `src/claude-managed/deploy.ts`, shared files, and `test/**/*.ts` (excludes `src/claude-managed/worker.ts`).
   - Runs directly on Node.js 24+ with native TypeScript type-stripping (`erasableSyntaxOnly: true`, `allowImportingTsExtensions: true`, `"type": "module"`).
   - Always use explicit `.ts` extensions in relative imports, and avoid non-erasable TS syntax (`enum`, `namespace`, parameter properties).

## Offline Verification Commands

All verification commands run offline with zero external API calls:

```sh
npm run verify        # Runs `npm run check && npm test`
npm run check         # Runs `tsc --noEmit` (Node+tests) AND `tsc --noEmit -p tsconfig.worker.json` (CF Worker)
npm test              # Runs `node --test`
npm run check:worker  # Runs `wrangler deploy --dry-run` to verify the CF Worker bundle & DO bindings
```

Run `npm run verify` after any code change, and also run `npm run check:worker` whenever touching `wrangler.jsonc`, `src/claude-managed/*`, `src/whatsapp.ts`, or `src/menta-config.ts`.

## Non-Negotiable Invariants

- **One poller per WhatsApp API key**: Never run two pollers concurrently against the same key (e.g., local `npm run poll` alongside a deployed Cloudflare Worker).
- **Never replay checkout tool calls or uncertain replies**:
  - In `src/claude-managed/bridge.ts`, preserve delivery-reference reconciliation before marking messages failed and skip reply chunks whose delivery to WhatsApp may already have succeeded on restart.
  - In `src/vercel-ai/inbox.ts`, preserve the 4-phase state machine (`processing` recovery asks the user to check checkout status rather than re-running tools; `sending` recovery skips resending uncertain replies).
- **Keep `wrangler.jsonc` Durable Object identity intact**: Do not rename the `BRIDGE` binding, `WhatsAppBridge` class name, or alter/remove the `v1` `new_sqlite_classes` migration without a deliberate migration plan, or deployed users will lose conversation state and offsets.
- **Preserve env var backward compatibility**: Both backends accept `WHATSAPP_API_KEY`; `src/vercel-ai/config.ts` must continue falling back to `WHATSAPP_AGENT_API_KEY` when `WHATSAPP_API_KEY` is unset.
- **No secret leakage**: Never commit, print, or log `WHATSAPP_API_KEY`, `WHATSAPP_AGENT_API_KEY`, `ANTHROPIC_API_KEY`, `AI_GATEWAY_API_KEY`, `APP_STORAGE_KEY`, `.env`, `.dev.vars`, `.data/`, or OAuth tokens. Keep `src/vercel-ai/setup.ts` bound to loopback (`127.0.0.1`).

## Extension Points

| Task | Where to edit |
| --- | --- |
| Change agent prompt (Option A) | `src/claude-managed/agent-config.ts` (`agentConfig`) |
| Change agent model (Option A) | Set `CLAUDE_MODEL` env var (applied when opening a new session), or edit `DEFAULT_CLAUDE_MODEL` in `src/claude-managed/agent-config.ts` |
| Connect custom MCP / Vault (Option A) | Set `MCP_SERVER_URL` (+ `AGENT_ID` / `VAULT_ID`) Worker vars, or edit `src/claude-managed/agent-config.ts` |
| Change agent prompt (Option B) | `src/vercel-ai/agent.ts` (`instructions`) |
| Change agent model (Option B) | Set `AI_MODEL` env var, or edit `defaultAiModel` in `src/vercel-ai/config.ts` |
| Add/replace MCP tools (Option B) | `src/vercel-ai/menta.ts` & `src/vercel-ai/agent.ts` |
| Modify WhatsApp API or 4096-char splitting | `src/whatsapp.ts` (shared by both backends) |
| Update Menta OAuth/MCP URLs | `src/menta-config.ts` (shared by both backends) |
| Add offline tests | `test/*.test.ts` (use injectable fetch/storage/sleep; never call live APIs) |

## Guided Setup Checklists (When Assisting a User)

First ask which backend the user wants (**Option A: Cloudflare Workers + Claude Managed Agents** is recommended; **Option B: Node.js + Vercel AI SDK** for self-hosting). Confirm they have created a personal WhatsApp agent under **WhatsApp → Settings → Agents** and copied the key from **Chat info → API key**, and remind them not to run another poller with the same key.

### Option A Checklist — Cloudflare Workers + Claude Managed Agents

1. **Choose deploy method**:
   - *1-click*: Have the user click the **Deploy to Cloudflare** button in `README.md` / `src/claude-managed/README.md`, enter `WHATSAPP_API_KEY` and `ANTHROPIC_API_KEY`, and keep `npm run deploy` as the deploy command.
   - *CLI*: Verify Node 24+, run `npm ci` and `npx wrangler login`, copy `.dev.vars.example` to `.dev.vars`, have the user populate `WHATSAPP_API_KEY` and `ANTHROPIC_API_KEY`, run `npm run deploy -- --secrets-file .dev.vars`, then delete `.dev.vars`.
2. **Verify deployment**: Open `GET /status` on the Worker URL and confirm a JSON response with `offset`, `sessionId`, `lastPollTime`, and `lastError`.
3. **Connect Menta**: Have the user send a shopping or order-status message in WhatsApp, open the returned sign-in link, sign in to Menta, and resend their request once connected.

### Option B Checklist — Node.js + Vercel AI SDK

1. **Verify environment**: Confirm `node -v` is `>= 24` and run `npm ci`.
2. **Configure `.env`**:
   - Copy `.env.example` to `.env`.
   - Generate `APP_STORAGE_KEY` once via `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
   - Have the user set `WHATSAPP_API_KEY`, `AI_GATEWAY_API_KEY`, and `APP_STORAGE_KEY` in `.env` (plus optional `AI_MODEL` / `APP_DATA_DIR`).
3. **Connect Menta**:
   - Run `npm run setup`.
   - If on a remote host, instruct the user to forward `ssh -L 4147:127.0.0.1:4147 user@host`.
   - Have the user open `http://127.0.0.1:4147`, enter the printed terminal setup code, and complete Menta sign-in until the page shows **Connected**.
   - Stop the setup server (`Ctrl+C`) so it releases `APP_DATA_DIR`.
4. **Start polling & verify**:
   - Run `npm run poll` (under a process supervisor if on a server).
   - Have the user send a text message in their WhatsApp agent chat (e.g., *"Check the status of my recent Menta orders."*) and confirm a reply arrives.
