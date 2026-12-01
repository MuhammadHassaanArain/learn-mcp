import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * ⚠️ DELIBERATELY BAD TOOL DESIGN — for comparison only.
 *
 * NOT registered on the server (not imported by src/index.ts) and NOT part of
 * the shipped toolset. It compiles, but it would work poorly. Contrast with
 * the well-designed `create_note` in src/index.ts. See
 * `bad-tool-design.md` for the side-by-side explanation.
 *
 * Everything here is intentionally wrong:
 *  - VAGUE NAME: "note" instead of verb-led "create_note"; no `title`.
 *  - NO `description` at all — the model has nothing to know *when* to call it.
 *  - LOOSE SCHEMA: `z.object({}).passthrough()` — no required fields, no
 *    types, no `.trim()`, no `.min()/.max()`, no `.int()`, no `.regex()`, no
 *    `z.enum`, no `.optional()/.default()`, no `.describe()`, no `.strict()`
 *    (unknown keys accepted); nothing constrains or explains arguments.
 *  - NO `outputSchema`, returns no `structuredContent`, bare "ok" text.
 *  - NO `annotations` (no readOnlyHint/destructiveHint/idempotentHint/
 *    openWorldHint) — host can't tell read-only vs destructive.
 *  - NO VALIDATION in the handler, NO not-found / duplicate-id checks.
 *  - NO try/catch — KV failures THROW (opaque protocol error), not a clear
 *    recoverable `isError`.
 *  - NO recoverable hints; nothing tells the model how to fix a bad call.
 */
export function registerBadCreateNote(server: McpServer): void {
	server.registerTool(
		"note", // vague name; doesn't say it *creates* a note, nor read vs write
		{
			// no `description`
			inputSchema: z.object({}).passthrough(), // loose schema: anything in
			// no `outputSchema`
			// no `annotations`
		},
		async (args) => {
			// no validation; trust whatever the model sent
			const a = (args ?? {}) as Record<string, unknown>;

			// no duplicate-id check, no existence check, no title/body validation
			const id = typeof a.id === "string" ? a.id : `note_${crypto.randomUUID()}`;

			// no try/catch — a KV error throws across the transport
			await env.NOTES.put(`note:${id}`, JSON.stringify({ id, ...a }));

			// bare "ok": no id returned, no structuredContent, no human summary
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	);
}
