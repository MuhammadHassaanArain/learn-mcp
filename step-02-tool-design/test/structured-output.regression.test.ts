import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// REGRESSION (bug report): create_note persisted a full note
//   { id, title, body, createdAt, updatedAt }
// but, per the report, get_note returned "only the note ID" and list_notes
// "reported 1 note but returned no note details."
//
// Root cause was NOT missing data (KV holds the full note; structuredContent
// is complete) — it was the CONTENT TEXT layer: `content[0].text` was a short
// summary with no data and there was NO serialized-JSON TextContent fallback.
// These tests pin the fixed contract for BOTH get_note and list_notes:
//   - KV serialization round-trip is lossless
//   - structuredContent is complete + matches outputSchema
//   - content[0].text = short human summary
//   - content[1].text = serialized JSON fallback (MCP "SHOULD"; the SDK does
//     NOT auto-append for object structuredContent) so a TEXT-ONLY client can
//     recover id/title/body/timestamps. NOTHING is dropped.
// ---------------------------------------------------------------------------

const MCP_URL = "http://localhost/mcp";

// Exact id + fields from the bug report.
const NOTE_ID = "note_0da5a40a-a823-4e53-93f2-34b2c2e9510c";
const NOTE = {
	id: NOTE_ID,
	title: "Weekly shop",
	body: "milk, eggs, bread, coffee",
	createdAt: "2026-11-29T13:05:22.346Z",
	updatedAt: "2026-11-29T13:05:22.346Z",
} as const;

type TextBlock = { type?: string; text?: string };
type ToolResult = { isError?: boolean; content?: TextBlock[]; structuredContent?: unknown };
type JsonRpcResponse = { jsonrpc?: string; id?: string | number | null; result?: ToolResult; error?: unknown };

function callTool(name: string, args: Record<string, unknown>, id: number): Promise<Response> {
	return exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Host: "localhost" },
		body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
	});
}

async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
	const text = await response.text();
	if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
		const data = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).at(-1);
		if (data === undefined) throw new Error(`No SSE data event: ${text}`);
		return JSON.parse(data.slice(5).trim()) as JsonRpcResponse;
	}
	return JSON.parse(text) as JsonRpcResponse;
}

async function callToolOk(name: string, args: Record<string, unknown>, id: number): Promise<ToolResult> {
	const response = await callTool(name, args, id);
	expect(response.status, await response.clone().text()).toBe(200);
	const rpc = await readJsonRpcResponse(response);
	expect(rpc.error, JSON.stringify(rpc)).toBeUndefined(); // not a protocol error
	expect(rpc.result?.isError, JSON.stringify(rpc)).not.toBe(true); // not a tool error
	expect(rpc.result?.structuredContent, JSON.stringify(rpc)).toBeDefined();
	return rpc.result ?? {};
}

/** All `type:"text"` content blocks (a text-only client sees only these). */
function textBlocks(result: ToolResult): string[] {
	return (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "");
}

/** The serialized-JSON text fallback block -> parsed value. */
function jsonTextBlock(result: ToolResult): unknown {
	for (const text of textBlocks(result)) {
		try {
			const value: unknown = JSON.parse(text);
			if (value !== null && typeof value === "object") return value;
		} catch {
			/* not the JSON block */
		}
	}
	throw new Error(`No serialized-JSON text block in content: ${JSON.stringify(result.content)}`);
}

describe("regression: full note data reaches the model (get_note + list_notes)", () => {
	it("get_note: lossless KV round-trip + full structuredContent + short summary + JSON text fallback", async () => {
		const kv = env.NOTES;

		// --- Storage / serialization on the way in (exactly what create_note writes) ---
		await kv.put(`note:${NOTE_ID}`, JSON.stringify(NOTE));

		// RAW KV value really contains everything — data is NOT missing.
		const rawStored = await kv.get(`note:${NOTE_ID}`, "text");
		expect(rawStored, "raw KV value").not.toBeNull();
		expect(JSON.parse(rawStored ?? "null")).toEqual(NOTE);

		// --- get_note output ---
		const result = await callToolOk("get_note", { id: NOTE_ID }, 1);

		// (1) structuredContent complete + matches outputSchema { note: Note }
		expect(result.structuredContent).toEqual({ note: NOTE });
		const note = (result.structuredContent as { note: typeof NOTE }).note;
		expect(note.id).toBe(NOTE_ID);
		expect(note.title).toBe("Weekly shop"); // not id-only!
		expect(note.body).toBe("milk, eggs, bread, coffee");
		expect(note.createdAt).toBe(NOTE.createdAt);
		expect(note.updatedAt).toBe(NOTE.updatedAt);

		// (2) content text blocks: short human summary FIRST + serialized-JSON fallback SECOND
		const texts = textBlocks(result);
		expect(texts.length).toBe(2);
		expect(texts[0]).toBe(`Note "${NOTE_ID}".`); // short human-readable summary
		// (3) a TEXT-ONLY client (reads only content[].text, ignores structuredContent)
		//     can still recover title/body/timestamps from the JSON block:
		expect(jsonTextBlock(result)).toEqual({ note: NOTE });
		const textOnlyNote = (jsonTextBlock(result) as { note: typeof NOTE }).note;
		expect(textOnlyNote.title).toBe("Weekly shop");
		expect(textOnlyNote.body).toBe("milk, eggs, bread, coffee");
		expect(textOnlyNote.createdAt).toBe(NOTE.createdAt);
		expect(textOnlyNote.updatedAt).toBe(NOTE.updatedAt);

		// no silent drop / no error
		expect(result.isError).not.toBe(true);
	}, 15_000);

	it("list_notes: 1 note -> full note in structuredContent AND JSON text fallback (not just a count)", async () => {
		const kv = env.NOTES;
		await kv.put(`note:${NOTE_ID}`, JSON.stringify(NOTE));

		const result = await callToolOk("list_notes", {}, 2);

		// (1) structuredContent complete + matches outputSchema { notes, cursor }
		expect(result.structuredContent).toEqual({ notes: [NOTE], cursor: null });
		const notes = (result.structuredContent as { notes: Array<typeof NOTE>; cursor: string | null }).notes;
		expect(notes).toHaveLength(1); // reported count...
		expect(notes[0]).toEqual(NOTE); // ...AND full note details
		expect(notes[0].title).toBe("Weekly shop");
		expect(notes[0].body).toBe("milk, eggs, bread, coffee");
		expect(notes[0].createdAt).toBe(NOTE.createdAt);
		expect(notes[0].updatedAt).toBe(NOTE.updatedAt);

		// (2) text blocks: short summary FIRST + serialized-JSON fallback SECOND
		const texts = textBlocks(result);
		expect(texts.length).toBe(2);
		expect(texts[0]).toMatch(/Found 1 note\(s\)/); // short human-readable summary
		// (3) TEXT-ONLY client recovers full note(s) from the JSON block:
		expect(jsonTextBlock(result)).toEqual({ notes: [NOTE], cursor: null });
		const textOnlyNotes = (jsonTextBlock(result) as { notes: Array<typeof NOTE> }).notes;
		expect(textOnlyNotes).toHaveLength(1);
		expect(textOnlyNotes[0].title).toBe("Weekly shop");
		expect(textOnlyNotes[0].body).toBe("milk, eggs, bread, coffee");

		expect(result.isError).not.toBe(true);
	}, 15_000);
});
