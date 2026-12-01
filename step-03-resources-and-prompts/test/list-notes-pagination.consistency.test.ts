import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Regression tests for the two confirmed `list_notes` issues. NO real
// Cloudflare KV timing is used; `kv.list` is MOCKED. KV `kv.get`/`kv.put`
// stay real on the local test namespace.
//
//  (1) Pagination bug: `kv.list()` returns one page; an EMPTY first page can
//      have `list_complete === false`. `list_notes` must page to completion
//      (cursor + `list_complete`, `prefix` repeated, `keys:[] !== done`,
//      tombstones skipped by KV), no skipped/duplicated notes, respect
//      limit/order/existing output cursor.
//  (2) KV eventual consistency: a note just written with `kv.put` is
//      immediately readable via `kv.get(noteKey(id))` (`get_note`) but may be
//      temporarily absent from `kv.list()`. `list_notes` uses BOUNDED retry
//      (KV_LIST_MAX_ATTEMPTS + short delay), never claims a note is missing,
//      never loops forever, keeps MCP output identical. `get_note` unaffected.
// ---------------------------------------------------------------------------

const MCP_URL = "http://localhost/mcp";
const NOTE_PREFIX = "note:";
// Mirrors src/index.ts bounds (kept as literals so tests pin the contract).
const KV_LIST_MAX_ATTEMPTS = 3;

type Note = { id: string; title: string; body: string; createdAt: string; updatedAt: string };
type KvListResult = { keys: { name: string }[]; list_complete: boolean; cursor?: string };
type ToolResult = { isError?: boolean; content?: { type?: string; text?: string }[]; structuredContent?: unknown };
type JsonRpcResponse = { result?: ToolResult; error?: unknown };
type ListOut = { notes: Note[]; cursor: string | null };

function note(id: string, over: Partial<Note> = {}): Note {
	return { id, title: `title-${id}`, body: `body-${id}`, createdAt: "2026-11-29T13:00:00.000Z", updatedAt: "2026-11-29T13:00:00.000Z", ...over };
}

async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<JsonRpcResponse> {
	const response = await exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Host: "localhost" },
		body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
	});
	expect(response.status, await response.clone().text()).toBe(200);
	const text = await response.text();
	const data = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).at(-1);
	const rpc = (data ? JSON.parse(data.slice(5).trim()) : JSON.parse(text)) as JsonRpcResponse;
	expect(rpc.error, JSON.stringify(rpc)).toBeUndefined();
	expect(rpc.result?.isError, JSON.stringify(rpc)).not.toBe(true);
	return rpc;
}

function listOut(rpc: JsonRpcResponse): ListOut {
	return rpc.result?.structuredContent as ListOut;
}

afterEach(() => vi.restoreAllMocks());

describe("list_notes KV pagination (mocked kv.list)", () => {
	it("REGRESSION: empty first page with list_complete=false, note on next page -> not zero notes", async () => {
		const kv = env.NOTES;
		const n = note("note_alpha");
		const key = `${NOTE_PREFIX}${n.id}`;
		await kv.put(key, JSON.stringify(n));

		const spy = vi.spyOn(kv, "list").mockImplementation((async (opts?: { cursor?: string }) => {
			if (opts?.cursor === undefined) return { keys: [], list_complete: false, cursor: "page-2" } satisfies KvListResult;
			return { keys: [{ name: key }], list_complete: true } satisfies KvListResult;
		}) as typeof kv.list);

		const out = listOut(await callTool("list_notes", {}));

		expect(out.notes, "paged past empty first page").toHaveLength(1);
		expect(out.notes[0]).toEqual(n);
		expect(out.cursor).toBeNull();

		// kv.list called again for page 2; `prefix` repeated; `cursor` passed; NOT stopped at keys:[].
		expect(spy).toHaveBeenCalledTimes(2);
		expect(spy.mock.calls[0]?.[0]).toMatchObject({ prefix: NOTE_PREFIX });
		expect(spy.mock.calls[1]?.[0]).toMatchObject({ prefix: NOTE_PREFIX, cursor: "page-2" });
	}, 15_000);

	it("REGRESSION: multiple KV pages containing notes -> no duplicates, no missing results", async () => {
		const kv = env.NOTES;
		const n1 = note("note_a", { createdAt: "2026-11-29T13:00:01.000Z", updatedAt: "2026-11-29T13:00:01.000Z" });
		const n2 = note("note_b", { createdAt: "2026-11-29T13:00:02.000Z", updatedAt: "2026-11-29T13:00:02.000Z" });
		const n3 = note("note_c", { createdAt: "2026-11-29T13:00:03.000Z", updatedAt: "2026-11-29T13:00:03.000Z" });
		await kv.put(`note:${n1.id}`, JSON.stringify(n1));
		await kv.put(`note:${n2.id}`, JSON.stringify(n2));
		await kv.put(`note:${n3.id}`, JSON.stringify(n3));

		const spy = vi.spyOn(kv, "list").mockImplementation((async (opts?: { cursor?: string }) => {
			if (opts?.cursor === undefined)
				return { keys: [{ name: `note:${n1.id}` }, { name: `note:${n2.id}` }], list_complete: false, cursor: "more" } satisfies KvListResult;
			return { keys: [{ name: `note:${n3.id}` }], list_complete: true } satisfies KvListResult;
		}) as typeof kv.list);

		const out = listOut(await callTool("list_notes", { order: "asc" }));

		const ids = out.notes.map((x) => x.id);
		expect(ids).toEqual([n1.id, n2.id, n3.id]); // no missing
		expect(new Set(ids).size, "no duplicates").toBe(3); // no duplicates
		expect(out.cursor).toBeNull();

		// pages until list_complete; exactly 2 kv.list calls; prefix repeated both times
		expect(spy).toHaveBeenCalledTimes(2);
		for (const call of spy.mock.calls) expect(call[0]).toMatchObject({ prefix: NOTE_PREFIX });
		expect(spy.mock.calls[1]?.[0]).toMatchObject({ prefix: NOTE_PREFIX, cursor: "more" });
	}, 15_000);

	it("correct prefix + cursor handling on every page; list_complete (not keys.length) ends paging", async () => {
		const kv = env.NOTES;
		const spy = vi.spyOn(kv, "list").mockImplementation((async (opts?: { cursor?: string }) => {
			if (opts?.cursor === undefined) return { keys: [], list_complete: false, cursor: "c1" } satisfies KvListResult; // empty page, more!
			if (opts.cursor === "c1") return { keys: [], list_complete: false, cursor: "c2" } satisfies KvListResult; // empty page, more!
			return { keys: [{ name: "note:note_last" }], list_complete: true } satisfies KvListResult; // last page; any key
		}) as typeof kv.list);

		await callTool("list_notes", {});

		// `listNoteKeys` retry would add attempts if NOTHING were listed; here
		// page 3 yields a key, so exactly ONE pagination run of 3 pages happens.
		const calls = spy.mock.calls.map((c) => c[0]);
		// `kv.list` calls: 3 pages of pagination; prefix repeated on ALL; cursor threaded; stops at list_complete===true.
		expect(calls.length).toBe(3);
		expect(calls.every((c) => (c as { prefix?: string })?.prefix === NOTE_PREFIX)).toBe(true);
		expect(calls[1]).toMatchObject({ cursor: "c1" });
		expect(calls[2]).toMatchObject({ cursor: "c2" });
		// no cursor on first request
		expect((calls[0] as { cursor?: string }).cursor).toBeUndefined();
	}, 15_000);

	it("respects requested limit, ordering, and existing output cursor (my pagination) after KV paging", async () => {
		const kv = env.NOTES;
		const items = [note("note_x", { createdAt: "2026-11-29T13:00:01.000Z" }), note("note_y", { createdAt: "2026-11-29T13:00:02.000Z" }), note("note_z", { createdAt: "2026-11-29T13:00:03.000Z" })];
		for (const it_ of items) await kv.put(`note:${it_.id}`, JSON.stringify(it_));
		vi.spyOn(kv, "list").mockImplementation((async () => ({ keys: items.map((i) => ({ name: `note:${i.id}` })), list_complete: true }) as KvListResult) as typeof kv.list);

		const page1 = listOut(await callTool("list_notes", { limit: 2, order: "desc" }, 1));
		expect(page1.notes.map((x) => x.id)).toEqual(["note_z", "note_y"]); // newest first, limit 2
		expect(page1.cursor).toBe("2");
		const page2 = listOut(await callTool("list_notes", { limit: 2, order: "desc", cursor: page1.cursor ?? "" }, 2));
		expect(page2.notes.map((x) => x.id)).toEqual(["note_x"]); // rest; no dup; no missing
		expect(page2.cursor).toBeNull();
	}, 15_000);
});

describe("list_notes eventual consistency (mocked kv.list)", () => {
	it("REGRESSION: newly created note readable via get_note but temporarily absent from kv.list -> bounded retry, safe", async () => {
		const kv = env.NOTES;
		const n = note("note_e0880e5e-325e-4089-a41e-e67fb7dfd701", { title: "Trip ideas", body: "museum, market, late train" });
		const key = `note:${n.id}`;
		await kv.put(key, JSON.stringify(n)); // `kv.put` succeeded

		// kv.get(noteKey(id)) would find it immediately (get_note path)...
		// ...but kv.list() reports nothing on first attempt, then catches up.
		let listCalls = 0;
		const spy = vi.spyOn(kv, "list").mockImplementation((async () => {
			listCalls++;
			if (listCalls === 1) return { keys: [], list_complete: true } satisfies KvListResult; // temporarily absent
			return { keys: [{ name: key }], list_complete: true } satisfies KvListResult;
		}) as typeof kv.list);

		// get_note: immediate, direct kv.get, NOT via kv.list
		const got = await callTool("get_note", { id: n.id }, 1);
		expect((got.result?.structuredContent as { note: Note }).note).toEqual(n);

		// list_notes: bounded retry then returns the note once kv.list catches up
		const out = listOut(await callTool("list_notes", {}, 2));
		expect(out.notes, "not reported missing due to list lag").toHaveLength(1);
		expect(out.notes[0]).toEqual(n);
		expect(out.cursor).toBeNull();

		// `kv.get` (get_note) is independent of `kv.list`.
		expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);

		// MCP shape unchanged: short summary + JSON text fallback + structuredContent
		const texts = (got.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "");
		expect(texts.length).toBe(2);
		expect(JSON.parse(texts[1] ?? "null")).toEqual({ note: n });
	}, 15_000);

	it("bounded: kv.list perpetually empty -> empty list after KV_LIST_MAX_ATTEMPTS, no infinite loop, no claim note missing", async () => {
		const kv = env.NOTES;
		const n = note("note_orphan");
		await kv.put(`note:${n.id}`, JSON.stringify(n)); // data really is in KV...

		const spy = vi.spyOn(kv, "list").mockImplementation((async () => ({ keys: [], list_complete: true }) as KvListResult) as typeof kv.list); // ...but list never sees it

		const out = listOut(await callTool("list_notes", {}, 1));
		expect(out.notes).toEqual([]); // empty list (not "note missing" claim; nothing fabricated)
		expect(out.cursor).toBeNull();
		expect(spy).toHaveBeenCalledTimes(KV_LIST_MAX_ATTEMPTS); // exactly bounded attempts

		// but `get_note(id)` still reads it directly via kv.get — proves data isn't missing:
		const got = await callTool("get_note", { id: n.id }, 2);
		expect((got.result?.structuredContent as { note: Note }).note).toEqual(n);
	}, 15_000);
});
