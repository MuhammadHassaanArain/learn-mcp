# Step 01 notes

Minimal no-auth remote MCP server, TypeScript on Cloudflare Workers, Streamable HTTP at `/mcp`. Worker name: `learn-mcp-step-01`. The stateless `createMcpHandler` is created once at module scope; each request gets a fresh `McpServer` and re-registers `greet` and `get_time`. `greet(name)` returns `Hello, name!`; `get_time(timezone?)` returns current time, default `UTC`. Existing `README.md` is bootcamp-owned and untouched.

## Run locally

```bash
cd step-01-hello-world
npm install
npm run dev
```

Local MCP endpoint: `http://localhost:8787/mcp` (use the port printed by Wrangler if different; no auth). Stop with `Ctrl+C`.

Optional Inspector: run `npx @modelcontextprotocol/inspector@latest`, choose **Streamable HTTP**, URL `http://localhost:8787/mcp`, **Connect**, then **Tools**. CLI list: `npx @modelcontextprotocol/inspector@latest --cli http://localhost:8787/mcp --transport http --method tools/list`.

## Test and typecheck

```bash
npm run typecheck   # wrangler types && tsc
npm test            # vitest run
```

`npm test` uses `@cloudflare/vitest-plugin` (`cloudflareTest`, Workers runtime; formerly `@cloudflare/vitest-pool-workers`) and `test/greet.concurrency.test.ts`: 20 concurrent `tools/call` `greet` requests, different `name`s, each checked for its own `Hello, user-N!`. Run `npm run typecheck` first to regenerate `worker-configuration.d.ts`; test types are in `test/tsconfig.json`.

## Deploy to Cloudflare

```bash
npx wrangler login   # once; sign in to your Cloudflare account
npx wrangler whoami  # verify
npm run typecheck
npm test
npm run deploy       # wrangler deploy
```

No secrets, `.dev.vars`, OAuth, `nodejs_compat`, Durable Objects, or migrations are needed. `wrangler.jsonc` uses `compatibility_date` `2026-11-28`. `wrangler deploy` prints the deployed base URL; the MCP URL is that URL plus `/mcp`.

Deployed MCP URL for this project:

```text
https://learn-mcp-step-01.hassaan-mcp-project.workers.dev/mcp
```

Use `/mcp`, not the Worker root, in claude.ai, Claude Desktop, ChatGPT, or MCP Inspector. **No authentication.** Do not commit secrets; this project has none. Not committed by me.
