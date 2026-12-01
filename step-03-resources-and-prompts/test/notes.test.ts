import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type TextContent = {
	type?: string;
	text?: string;
};

type JsonRpcResponse = {
	jsonrpc?: string;
	id?: string | number | null;
	result?: {
		isError?: boolean;
		content?: TextContent[];
		structuredContent?: unknown;
	};
	error?: unknown;
};

type Note = {
	id: string;
	title: string;
	body: string;
	createdAt: string;
	updatedAt: string;
};

const MCP_URL = "http://localhost/mcp";
const CONCURRENT_CALLS = 20;

function callTool(name: string, args: Record<string, unknown>, id: number): Promise<Response> {
	return exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
}

async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
	const text = await response.text();
	const contentType = response.headers.get("content-type") ?? "";

	if (contentType.includes("text/event-stream")) {
		const dataLines: string[] = [];

		for (const line of text.split(/\r?\n/)) {
			if (line.startsWith("data:")) {
				dataLines.push(line.slice("data:".length).trim());
			}
		}

		const payload = dataLines.at(-1);
		if (payload === undefined || payload === "" || payload === "[DONE]") {
			throw new Error(`No JSON-RPC data event in SSE response: ${text}`);
		}

		return JSON.parse(payload) as JsonRpcResponse;
	}

	return JSON.parse(text) as JsonRpcResponse;
}

/** Short human-readable text summary in `content`. */
function getTextContent(response: JsonRpcResponse): string {
	const text = response.result?.content?.find((block) => block.type === "text")?.text;

	if (typeof text !== "string") {
		throw new Error(`No text content in tools/call response: ${JSON.stringify(response)}`);
	}

	return text;
}

/** Machine-readable structured output in `structuredContent`. */
function getStructuredContent<T>(response: JsonRpcResponse): T {
	if (response.result?.structuredContent === undefined) {
		throw new Error(`No structuredContent in tools/call response: ${JSON.stringify(response)}`);
	}
	return response.result.structuredContent as T;
}

async function callToolOk(name: string, args: Record<string, unknown>, id: number): Promise<JsonRpcResponse> {
	const response = await callTool(name, args, id);
	expect(response.status, await response.clone().text()).toBe(200);
	const rpc = await readJsonRpcResponse(response);
	expect(rpc.error, JSON.stringify(rpc)).toBeUndefined();
	expect(rpc.result?.isError, getTextContent(rpc)).not.toBe(true);
	return rpc;
}

describe("notes toolset (Workers KV, stateless, structured output)", () => {
	it("creates, reads, lists, and deletes a note, returning structured content + short summary", async () => {
		// create_note
		const created = await callToolOk("create_note", { title: "Groceries", body: "milk, eggs" }, 1);
		// short human-readable text summary is present alongside structuredContent
		expect(getTextContent(created)).toBe(`Created note "${getStructuredContent<{ note: Note }>(created).note.id}".`);
		const note = getStructuredContent<{ note: Note }>(created).note;
		expect(note.id).toBeTruthy();
		expect(note.title).toBe("Groceries");
		expect(note.body).toBe("milk, eggs");
		expect(note.createdAt).toBe(note.updatedAt);

		// get_note
		const got = await callToolOk("get_note", { id: note.id }, 2);
		expect(getStructuredContent<{ note: Note }>(got).note.id).toBe(note.id);

		// list_notes
		const listed = await callToolOk("list_notes", {}, 3);
		const list = getStructuredContent<{ notes: Note[]; cursor: string | null }>(listed);
		expect(list.notes.some((n) => n.id === note.id)).toBe(true);
		expect(list.cursor).toBeNull();

		// delete_note
		const deleted = await callToolOk("delete_note", { id: note.id }, 4);
		expect(getStructuredContent<{ id: string; deleted: boolean }>(deleted)).toEqual({ id: note.id, deleted: true });

		// get_note after delete -> recoverable error, not a crash; no structuredContent on error
		const missing = await callTool("get_note", { id: note.id }, 5);
		expect(missing.status).toBe(200);
		const missingRpc = await readJsonRpcResponse(missing);
		expect(missingRpc.result?.isError).toBe(true);
	}, 15_000);

	it("sends 20 concurrent list_notes calls and keeps each response well-formed and scoped", async () => {
		const results = await Promise.all(
			Array.from({ length: CONCURRENT_CALLS }, (_, index) => callTool("list_notes", {}, index + 1)).map(
				async (promise, index) => {
					const response = await promise;
					expect(response.status, await response.clone().text()).toBe(200);
					const rpc = await readJsonRpcResponse(response);
					expect(rpc.id).toBe(index + 1);
					expect(rpc.error, JSON.stringify(rpc)).toBeUndefined();
					expect(rpc.result?.isError, JSON.stringify(rpc)).not.toBe(true);
					const payload = getStructuredContent<{ notes: Note[]; cursor: string | null }>(rpc);
					expect(Array.isArray(payload.notes)).toBe(true);
					expect(typeof getTextContent(rpc)).toBe("string");
					return payload;
				},
			),
		);

		expect(results).toHaveLength(CONCURRENT_CALLS);
	});
});

// ---------------------------------------------------------------------------
// Error handling: note-not-found + invalid input must be CLEAR, RECOVERABLE
// `isError` results — never thrown, never an opaque transport crash, never a
// JSON-RPC `error` for note problems, and never accompanied by structuredContent.
// ---------------------------------------------------------------------------

/** Like callToolOk but asserts a *tool-level* recoverable error (isError:true), not a JSON-RPC `error`. */
async function callToolExpectError(name: string, args: Record<string, unknown>, id: number): Promise<string> {
	const response = await callTool(name, args, id);
	expect(response.status, await response.clone().text()).toBe(200); // transport still 200
	const rpc = await readJsonRpcResponse(response);
	expect(rpc.error, `should not be a JSON-RPC error: ${JSON.stringify(rpc)}`).toBeUndefined(); // not a protocol error
	expect(rpc.result?.isError, `should be a tool error: ${JSON.stringify(rpc)}`).toBe(true);
	expect(rpc.result?.structuredContent, `error results omit structuredContent: ${JSON.stringify(rpc)}`).toBeUndefined();
	const text = getTextContent(rpc);
	expect(text.length, "recoverable message").toBeGreaterThan(0);
	return text;
}

describe("error handling", () => {
	it("returns a clear recoverable error when a note is not found (get_note / delete_note)", async () => {
		const missingId = "note_does_not_exist";

		const getMsg = await callToolExpectError("get_note", { id: missingId }, 101);
		expect(getMsg).toContain(missingId);
		expect(getMsg).toMatch(/not found/i);
		expect(getMsg).toMatch(/list_notes/); // tells the model how to recover

		const delMsg = await callToolExpectError("delete_note", { id: missingId }, 102);
		expect(delMsg).toContain(missingId);
		expect(delMsg).toMatch(/not found/i);
		expect(delMsg).toMatch(/list_notes/);
	});

	it("returns a clear recoverable error for invalid input (never throws / never a protocol error)", async () => {
		// Each case: [tool, args, substring expected in the message]
		const cases: Array<[string, Record<string, unknown>, RegExp]> = [
			// create_note
			["create_note", { body: "no title" }, /title/],                                   // missing required field
			["create_note", { title: "", body: "x" }, /title/],                               // empty string (min 1)
			["create_note", { title: "x".repeat(201), body: "x" }, /title/],                  // string too long (max 200)
			["create_note", { title: "ok", body: "x".repeat(10_001) }, /body/],               // body too long (max 10000)
			["create_note", { title: 123, body: "x" }, /title/],                              // wrong type
			["create_note", { title: "ok", body: "x", id: "bad id!" }, /id/],                 // id fails pattern
			["create_note", { title: "ok", body: "x", id: "" }, /id/],                        // id empty
			["create_note", { title: "ok", body: "x", extra: 1 }, /extra/],                   // unknown key (strict)
			// get_note
			["get_note", {}, /id/],                                                           // missing required id
			["get_note", { id: "" }, /id/],                                                   // empty id
			["get_note", { id: "note_x", extra: true }, /extra/],                             // unknown key (strict)
			// list_notes
			["list_notes", { limit: 0 }, /limit/],                                            // below min
			["list_notes", { limit: 999 }, /limit/],                                          // above max
			["list_notes", { limit: 1.5 }, /limit/],                                          // not int
			["list_notes", { order: "newest" }, /order|asc|desc/],                            // invalid enum
			["list_notes", { cursor: "abc" }, /cursor/],                                      // cursor pattern
			["list_notes", { cursor: "-1" }, /cursor/],                                       // cursor pattern
			["list_notes", { bogus: 1 }, /bogus/],                                            // unknown key (strict)
			// delete_note
			["delete_note", {}, /id/],                                                        // missing id
			["delete_note", { id: "note_x", extra: 1 }, /extra/],                             // unknown key (strict)
		];

		for (const [name, args, match] of cases) {
			const msg = await callToolExpectError(name, args, 200);
			expect(msg, `${name} ${JSON.stringify(args)} -> ${msg}`).toMatch(/invalid|too|expected|option|pattern|unknown|key/i);
			expect(msg, `${name} ${JSON.stringify(args)} -> ${msg}`).toMatch(match);
		}
	}, 15_000);

	it("does not silently drop unknown input keys", async () => {
		const msg = await callToolExpectError("create_note", { title: "ok", body: "x", idd: "typo" }, 301);
		expect(msg).toMatch(/idd/); // caught rather than creating a note with a random id
	});

	it("treats a corrupt stored value as not-found, hides it from lists, and still allows delete to clean it up", async () => {
		const kv = env.NOTES;
		const key = "note:note_corrupt";
		await kv.put(key, "this is not valid json");

		// get_note -> recoverable not-found (corrupt reads as null), no throw
		const getMsg = await callToolExpectError("get_note", { id: "note_corrupt" }, 401);
		expect(getMsg).toMatch(/not found/i);

		// list_notes -> corrupt entry filtered out, no throw
		const listed = await callToolOk("list_notes", {}, 402);
		const list = getStructuredContent<{ notes: Note[]; cursor: string | null }>(listed);
		expect(list.notes.some((n) => n.id === "note_corrupt")).toBe(false);

		// delete_note -> checks raw presence, deletes the corrupt key, no throw
		const deleted = await callToolOk("delete_note", { id: "note_corrupt" }, 403);
		expect(getStructuredContent<{ id: string; deleted: boolean }>(deleted)).toEqual({ id: "note_corrupt", deleted: true });
		expect(await kv.get(key)).toBeNull();
	});

	it("unknown tool name is a JSON-RPC protocol error, not a thrown exception or note error", async () => {
		const response = await callTool("definitely_not_a_tool", {}, 501);
		expect(response.status).toBe(200);
		const rpc = await readJsonRpcResponse(response);
		expect(rpc.error, JSON.stringify(rpc)).toBeDefined(); // protocol-level, NOT isError
		expect(rpc.result?.isError).not.toBe(true);
		expect(JSON.stringify(rpc.error)).toMatch(/not found|unknown/i);
	});
});

