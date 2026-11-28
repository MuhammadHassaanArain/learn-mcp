import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const SERVER_INFO = {
	name: "learn-mcp-step-01",
	version: "0.1.0",
} as const;

/**
 * Build a fresh MCP server for one request.
 *
 * The handler calls this factory on every request. Tools are registered here,
 * not once globally, and nothing request-specific is stored in module scope.
 */
function createServer(): McpServer {
	const server = new McpServer(SERVER_INFO);

	server.registerTool(
		"greet",
		{
			description: "Return a friendly greeting for the given name.",
			inputSchema: z.object({
				name: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.describe("Name to greet, e.g. 'Ada'."),
			}),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ name }) => ({
			content: [{ type: "text", text: `Hello, ${name}!` }],
		}),
	);

	server.registerTool(
		"get_time",
		{
			description:
				"Return the current time. Optionally pass an IANA time zone like 'America/New_York' or 'UTC'; defaults to UTC.",
			inputSchema: z.object({
				timezone: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.optional()
					.describe("IANA time zone name, e.g. 'America/New_York'. Defaults to 'UTC'."),
			}),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ timezone }) => {
			const zone = timezone ?? "UTC";
			const now = new Date();

			try {
				const local = new Intl.DateTimeFormat("en-US", {
					timeZone: zone,
					dateStyle: "full",
					timeStyle: "long",
				}).format(now);
				const iso = now.toISOString();

				return {
					content: [
						{
							type: "text",
							text: `Current time in ${zone}: ${local} (UTC ISO: ${iso})`,
						},
					],
				};
			} catch {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Invalid IANA time zone: "${zone}". Use a zone like "America/New_York" or "UTC".`,
						},
					],
				};
			}
		},
	);

	return server;
}

// Create the stateless handler once at module scope. It still calls
// `createServer()` afresh for every request. `/mcp` is the default route.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		// No auth yet. Request data is passed to the handler for this call only;
		// it is not stored in module scope.
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
