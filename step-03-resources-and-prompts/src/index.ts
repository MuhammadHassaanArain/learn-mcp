import {
	type Resource,
	ResourceNotFoundError,
	ResourceTemplate,
	McpServer,
	type Variables,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Notes server.
//
// Four tools over a single Cloudflare Workers KV namespace (binding NOTES).
// Nothing is kept in Worker memory: every tool reads from and writes to KV,
// and a fresh McpServer is built for every request. (See NOTES for why
// in-memory storage would silently lose data once the server is online.)
// ---------------------------------------------------------------------------

const SERVER_INFO = {
	name: "learn-mcp-step-02",
	version: "0.1.0",
} as const;

/** KV key prefix for every note. Keys look like `note:<id>`. */
const NOTE_PREFIX = "note:";

// --- list_notes / Cloudflare KV `list()` handling ---------------------------

/** KV `list()` returns at most this many keys per call (Cloudflare max). */
const KV_LIST_PAGE_LIMIT = 1000;

/**
 * Bounded retry for `kv.list()`. Cloudflare KV is eventually consistent: a key
 * just written with `kv.put()` may not appear in `kv.list()` immediately, and
 * an empty result can be cached. `list_notes` cannot be told a write just
 * happened (stateless, no shared memory; no note id to check with `kv.get()`),
 * so it retries `kv.list()` a small number of times with a short delay before
 * returning what it has. It NEVER invents a note, never reports a specific
 * note as missing, and never loops indefinitely. The reliable read of one
 * known note is `get_note` (`kv.get(noteKey(id))`), which is unaffected.
 */
const KV_LIST_MAX_ATTEMPTS = 3;
const KV_LIST_RETRY_DELAY_MS = 150;

/** `setTimeout`-based sleep; only used for bounded KV `list()` retry. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch ALL key names under `prefix` by paginating `kv.list()`.
 *
 *  - `prefix` is repeated on EVERY page (required when de-paginating).
 *  - pages are requested until `list_complete === true`; NOT until `keys` is
 *    empty, because a page can have `keys: []` while `list_complete` is false
 *    (recently added/deleted keys / tombstones / propagation lag).
 *  - no key is skipped or duplicated; key order from KV (lexicographic UTF-8)
 *    is preserved and `list_notes` sorts by `createdAt` afterwards.
 *  - `limit` is the KV page size (≤1000), NOT `list_notes`'s output `limit`.
 */
async function fetchAllKvKeys(kv: KVNamespace, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;

	do {
		const page = await kv.list({
			prefix,
			limit: KV_LIST_PAGE_LIMIT,
			...(cursor !== undefined ? { cursor } : {}),
		});
		for (const key of page.keys) keys.push(key.name);
		// `list_complete`, not `keys.length`, says whether another page exists.
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor !== undefined);

	return keys;
}

/**
 * List `note:` keys with bounded retry for KV `list()` propagation lag.
 * Returns raw key names; `list_notes` reads + validates + filters values.
 * An empty result after bounded attempts is an empty list, NOT a claim that
 * any specific note is missing. `get_note(id)` remains the reliable direct read.
 */
async function listNoteKeys(kv: KVNamespace): Promise<string[]> {
	let keys: string[] = [];

	for (let attempt = 1; attempt <= KV_LIST_MAX_ATTEMPTS; attempt++) {
		keys = await fetchAllKvKeys(kv, NOTE_PREFIX);
		if (keys.length > 0) return keys; // have something; don't pay for extra attempts
		if (attempt < KV_LIST_MAX_ATTEMPTS) await sleep(KV_LIST_RETRY_DELAY_MS);
	}

	return keys;
}

const MAX_ID_LENGTH = 100;
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 10_000;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

/** A saved note. Stored as JSON at KV key `note:<id>`. */
type Note = {
	id: string;
	title: string;
	body: string;
	/** ISO-8601 UTC timestamp. */
	createdAt: string;
	/** ISO-8601 UTC timestamp. */
	updatedAt: string;
};

/** JSON Schema (Zod) for a stored note in a tool result. */
const noteOutputSchema = z.object({
	id: z.string(),
	title: z.string(),
	body: z.string(),
	createdAt: z.string().describe("ISO-8601 UTC creation timestamp."),
	updatedAt: z.string().describe("ISO-8601 UTC last-modified timestamp."),
});

/** Note ids are URL-safe: letters, digits, `-`, `_`. */
const noteIdSchema = z
	.string()
	.trim()
	.min(1)
	.max(MAX_ID_LENGTH)
	.regex(/^[A-Za-z0-9_-]+$/, "id may contain only letters, digits, '-' and '_'.")
	.describe(
		"Unique note id returned by create_note or list_notes, e.g. 'note_9f3a1c2e-1234-4abc-8def-0123456789ab'.",
	);

function noteKey(id: string): string {
	return `${NOTE_PREFIX}${id}`;
}

// --- Notes as resources (MCP `resources` primitive) -------------------------

/** Custom URI scheme for note resources; ids are URL-safe so no escaping is needed. */
const NOTE_URI_PREFIX = "note://";

/** RFC 6570 URI template advertised via `resources/templates/list`. */
const NOTE_URI_TEMPLATE = `${NOTE_URI_PREFIX}{id}`;

/** Resource MIME type. Bodies are Markdown or plain text; `text/plain` is safe. */
const NOTE_MIME_TYPE = "text/plain";

/** `note://<id>` resource URI for a note id. */
function noteUri(id: string): string {
	return `${NOTE_URI_PREFIX}${id}`;
}

/**
 * Note ids are URL-safe (`^[A-Za-z0-9_-]+$`, <= MAX_ID_LENGTH). Re-check before
 * touching KV so a crafted `note://` URI can't escape the `note:` key prefix
 * (no `/`, `?`, `#`, `%`, `..`). Spec: servers MUST validate resource URIs.
 */
function isValidNoteId(id: string): boolean {
	return id.length >= 1 && id.length <= MAX_ID_LENGTH && /^[A-Za-z0-9_-]+$/.test(id);
}

/** One `resources/list` entry for a stored note. Read-only; no side effects. */
function noteToResource(note: Note): Resource {
	return {
		uri: noteUri(note.id),
		name: note.title,
		title: note.title,
		description: `Saved note "${note.title}". Created ${note.createdAt}; last modified ${note.updatedAt}.`,
		mimeType: NOTE_MIME_TYPE,
		annotations: { audience: ["user", "assistant"], lastModified: note.updatedAt },
	};
}

/**
 * Read every `note:` key, keep only valid notes, sort oldest-first. Reuses the
 * same `listNoteKeys` (full KV pagination + bounded retry for KV's eventual
 * consistency) and `readNote` (defensive parse; corrupt values skipped) as
 * `list_notes`. Nothing is invented; an empty list is valid.
 */
async function listAllNotes(kv: KVNamespace): Promise<Note[]> {
	const keys = await listNoteKeys(kv);
	const notes = (
		await Promise.all(keys.map((key) => readNote(kv, key)))
	).filter((note): note is Note => note !== null);

	notes.sort((a, b) =>
		a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1,
	);
	return notes;
}

/** `resources/list` entries: one `note://{id}` resource per stored note. */
async function listNoteResources(kv: KVNamespace): Promise<Resource[]> {
	const notes = await listAllNotes(kv);
	return notes.map(noteToResource);
}

function isNote(value: unknown): value is Note {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.id === "string" &&
		typeof v.title === "string" &&
		typeof v.body === "string" &&
		typeof v.createdAt === "string" &&
		typeof v.updatedAt === "string"
	);
}

/**
 * Read and validate a stored note. Returns null when missing or corrupt.
 * KV `get(..., "json")` would *throw* on a non-JSON value, so read raw text
 * and parse defensively. (A KV outage still rejects; callers handle that.)
 */
async function readNote(kv: KVNamespace, key: string): Promise<Note | null> {
	const raw = await kv.get(key, "text");
	if (raw === null) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return isNote(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** MCP tool-level error (not a thrown exception); the model can recover or retry. */
function toolError(message: string) {
	return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/**
 * Structured result. THREE parallel representations, so no client can see less
 * than another:
 *
 *   - `content[0].text`   : short human-readable summary (one sentence).
 *   - `content[1].text`   : the SAME `structuredContent` serialized as JSON.
 *                           MCP 2026-07-28 says a tool returning structured
 *                           content SHOULD ALSO include serialized JSON in a
 *                           TextContent block "for backwards compatibility"
 *                           with clients that read ONLY `content[].text`. The
 *                           SDK's `appendTextFallbackForNonObject` does NOT do
 *                           this for OBJECT `structuredContent`, and supplying
 *                           any `type:"text"` block opts out of it, so we add
 *                           it ourselves.
 *   - `structuredContent` : machine-readable value matching the tool's
 *                           `outputSchema`, validated by the SDK.
 *
 * NOTHING IS DROPPED from `structuredContent`, and `outputSchema` validation
 * (`validateToolOutput`) runs on it before it reaches the wire.
 */
function structuredResult(summary: string, structuredContent: Record<string, unknown>) {
	return {
		content: [
			{ type: "text" as const, text: summary },
			{ type: "text" as const, text: JSON.stringify(structuredContent, null, 2) },
		],
		structuredContent,
	};
}

/**
 * Build a fresh MCP server for one request.
 *
 * The handler calls this factory on every request. Tools are registered here,
 * not once globally, and nothing request-specific is stored in module scope.
 * Notes live in the NOTES KV namespace, not in Worker memory.
 */
function createServer(): McpServer {
	const server = new McpServer(SERVER_INFO, {
		capabilities: {
			// Advertise `resources` + `listChanged`: we emit
			// `notifications/resources/list_changed` when notes are created/deleted.
			resources: { listChanged: true },
		},
	});

	// --- list_notes ---------------------------------------------------------
	server.registerTool(
		"list_notes",
		{
			title: "List notes",
			description:
				"List saved notes, paginated. Use when you need to discover which notes exist, find a note id, or browse notes; you don't need an id up front. Returns { notes, cursor }: `notes` is a page of full notes (id, title, body, createdAt, updatedAt); `cursor` is an opaque token for the next page or null when done — pass it back as `cursor`. If you already know the note id, use get_note instead. To add a note use create_note; to remove one use delete_note.",
			inputSchema: z.object({
				limit: z
					.number()
					.int()
					.min(1)
					.max(MAX_LIST_LIMIT)
					.default(DEFAULT_LIST_LIMIT)
					.describe(`Maximum notes to return (1-${MAX_LIST_LIMIT}). Defaults to ${DEFAULT_LIST_LIMIT}.`),
				order: z
					.enum(["asc", "desc"])
					.default("desc")
					.describe("Sort order by creation time: 'desc' = newest first (default), 'asc' = oldest first."),
				cursor: z
					.string()
					.regex(/^\d+$/)
					.max(10)
					.optional()
					.describe("Opaque pagination cursor from a previous list_notes response's `cursor`; omit to start at the first page."),
			}).strict(),
			outputSchema: z.object({
				notes: z.array(noteOutputSchema),
				cursor: z.string().nullable().describe("Opaque next-page token, or null when there are no more pages."),
			}),
			annotations: {
				title: "List notes",
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ limit, order, cursor }) => {
			const kv = env.NOTES;

			try {
				// KV lists keys in lexicographic order; note keys don't encode
				// time. `listNoteKeys` paginates `kv.list()` to completion
				// (list_complete + cursor, prefix repeated; `keys:[]` ≠ end;
				// tombstones skipped by KV) with bounded retry for KV's
				// eventual consistency. We read every `note:` value, keep only
				// valid notes, sort, then paginate ourselves (KV order ≠ time).
				// We don't claim a note is missing just because listing lags;
				// `get_note(id)` reads `kv.get(noteKey(id))` directly.
				const keys = await listNoteKeys(kv);
				const notes = (
					await Promise.all(keys.map((key) => readNote(kv, key)))
				).filter((note): note is Note => note !== null);

				notes.sort((a, b) =>
					a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1,
				);
				if (order === "desc") notes.reverse();

				const offset = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
				const page = notes.slice(offset, offset + limit);
				const nextOffset = offset + page.length;
				const nextCursor = nextOffset < notes.length ? String(nextOffset) : null;

				const summary = `Found ${notes.length} note(s); returning ${page.length}${nextCursor === null ? "" : `; more available with cursor "${nextCursor}"`}.`;
				return structuredResult(summary, { notes: page, cursor: nextCursor });
			} catch {
				return toolError("Could not read notes from the NOTES store right now. Please try again.");
			}
		},
	);

	// --- get_note -----------------------------------------------------------
	server.registerTool(
		"get_note",
		{
			title: "Get note",
			description:
				"Fetch one saved note by id. Use when you already know the note id (e.g. from create_note or list_notes) and need its full title/body/timestamps. Returns { note }. Returns a recoverable error if no note has that id. Use list_notes if you don't know the id.",
			inputSchema: z.object({ id: noteIdSchema }).strict(),
			outputSchema: z.object({ note: noteOutputSchema }),
			annotations: {
				title: "Get note",
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			try {
				const note = await readNote(env.NOTES, noteKey(id));
				if (note === null) {
					return toolError(`Note "${id}" not found. Use list_notes to see available note ids.`);
				}
				return structuredResult(`Note "${id}".`, { note });
			} catch {
				return toolError(`Could not read note "${id}" from the NOTES store right now. Please try again.`);
			}
		},
	);

	// --- create_note --------------------------------------------------------
	server.registerTool(
		"create_note",
		{
			title: "Create note",
			description:
				"Create a new note and persist it. Use when the user wants to save or remember something. `title` is required; `body` is required (may be empty string); `id` is optional — omit it and a unique id is generated. Returns { note } including the generated id, which you can pass to get_note/delete_note. There is no update tool in this server, and create_note does NOT modify an existing note: it returns a recoverable error if `id` is already taken. To remove a note use delete_note.",
			inputSchema: z.object({
				title: z
					.string()
					.trim()
					.min(1)
					.max(MAX_TITLE_LENGTH)
					.describe(`Short note title (1-${MAX_TITLE_LENGTH} characters).`),
				body: z
					.string()
					.max(MAX_BODY_LENGTH)
					.describe(`Note body in Markdown or plain text (up to ${MAX_BODY_LENGTH} characters; may be empty).`),
				id: noteIdSchema.optional(),
			}).strict(),
			outputSchema: z.object({ note: noteOutputSchema }),
			annotations: {
				title: "Create note",
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ title, body, id }) => {
			const kv = env.NOTES;
			const noteId = id ?? `note_${crypto.randomUUID()}`;
			const key = noteKey(noteId);

			try {
				// KV has no conditional put; check first so we never overwrite. A
				// concurrent create with the same id could still race — see docs.
				if ((await kv.get(key)) !== null) {
					return toolError(`A note with id "${noteId}" already exists. Use get_note to read it or choose a different id.`);
				}

				const now = new Date().toISOString();
				const note: Note = { id: noteId, title, body, createdAt: now, updatedAt: now };
				await kv.put(key, JSON.stringify(note));

				// Note created → the `note://{id}` resource list changed.
				handler.notify.resourcesChanged();

				return structuredResult(`Created note "${noteId}".`, { note });
			} catch {
				return toolError(`Could not save note "${noteId}" to the NOTES store right now. Please try again.`);
			}
		},
	);

	// --- delete_note --------------------------------------------------------
	server.registerTool(
		"delete_note",
		{
			title: "Delete note",
			description:
				"Permanently delete one note by id. Use only when the user clearly wants that note removed. Destructive and cannot be undone. Returns { id, deleted: true }. Returns a recoverable error if no note has that id; use list_notes to find valid ids. To read a note without deleting use get_note.",
			inputSchema: z.object({ id: noteIdSchema }).strict(),
			outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
			annotations: {
				title: "Delete note",
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			const kv = env.NOTES;
			const key = noteKey(id);

			try {
				// KV delete itself is idempotent, but we check first so a missing
				// note is reported as a clear, recoverable error. Check RAW
				// presence (not parsed validity) so a corrupt stored value can
				// still be deleted to clean up.
				if ((await kv.get(key)) === null) {
					return toolError(`Note "${id}" not found. Use list_notes to see available note ids.`);
				}

				await kv.delete(key);

				// Note deleted → the `note://{id}` resource list changed.
				handler.notify.resourcesChanged();

				return structuredResult(`Deleted note "${id}".`, { id, deleted: true });
			} catch {
				return toolError(`Could not delete note "${id}" from the NOTES store right now. Please try again.`);
			}
		},
	);

	// --- note://{id} resources (application-controlled read-only context) ------
	// Registered AFTER tools; nothing stored per-connection. `list` supplies
	// `resources/list`; `read` supplies `resources/read`. No side effects here —
	// list-changed notifications are emitted by `create_note` / `delete_note`.
	server.registerResource(
		"note",
		new ResourceTemplate(NOTE_URI_TEMPLATE, {
			// Required key (may be `undefined`); here it lists every stored note.
			list: async () => ({ resources: await listNoteResources(env.NOTES) }),
		}),
		{
			title: "Note",
			description:
				"A saved note, read-only. `resources/list` lists one `note://{id}` resource per note; `resources/read` returns the note text (body) as text/plain. Use get_note for structured fields.",
			mimeType: NOTE_MIME_TYPE,
		},
		async (uri, variables: Variables) => {
			// `note://{id}` binds `id`. Re-validate: spec says servers MUST
			// validate resource URIs; never let it escape the `note:` KV prefix.
			const rawId = variables.id;
			const id = Array.isArray(rawId) ? rawId[0] : rawId;

			if (id === undefined || !isValidNoteId(id)) {
				throw new ResourceNotFoundError(
					uri.href,
					`No note at "${uri.href}". Expected note://{id} with id matching ^[A-Za-z0-9_-]+$ (max ${MAX_ID_LENGTH}). Use resources/list to see valid note:// URIs.`,
				);
			}

			// KV outage rejects → SDK returns internal error (-32603). Corrupt or
			// missing note → null → resource not found. Never return empty `contents`.
			const note = await readNote(env.NOTES, noteKey(id));
			if (note === null) {
				throw new ResourceNotFoundError(
					uri.href,
					`Note "${id}" not found. Use resources/list to see available note:// URIs.`,
				);
			}

			return {
				contents: [{ uri: uri.href, mimeType: NOTE_MIME_TYPE, text: note.body }],
			};
		},
	);

	// --- summarize_notes prompt (user-controlled message template) ------------
	// Prompts have NO side effects and are NOT invoked by the model: the USER
	// explicitly picks `summarize_notes` (e.g. slash command / menu), optionally
	// fills `tag`, and the server-authored `messages[]` land in the conversation.
	// The message only *instructs* the model to read notes read-only via the
	// existing notes tools + `note://{id}` resources; it never touches KV itself.
	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Summarize your saved notes, optionally narrowed to a tag. Tells the model to gather notes read-only using the list_notes / get_note tools and note://{id} resources; no side effects.",
			// MCP: prompt arguments are strings (optional `tag`; omit to summarize all notes).
			argsSchema: z.object({
				tag: z
					.string()
					.trim()
					.min(1)
					.max(MAX_ID_LENGTH)
					.optional()
					.describe("Optional tag to restrict the summary to matching notes; omit to summarize all notes."),
			}),
		},
		({ tag }) => ({
			messages: [
				{ role: "user", content: { type: "text", text: summarizeNotesMessage(tag) } },
			],
		}),
	);

	return server;
}

/**
 * Server-authored message template for `summarize_notes`. Pure (no side
 * effects, no KV access): it tells the model HOW to gather and summarize,
 * pointing it at the notes tools AND `note://{id}` resources. `tag`, when
 * given, narrows scope; note this server's `Note` has no separate `tags`
 * field, so matching is by tag referenced in a note's title/body.
 */
function summarizeNotesMessage(tag: string | undefined): string {
	const scope = tag
		? `Only include notes matching the tag "${tag}". This server has no separate ` +
			`tags field, so match notes whose title or body references that tag; skip the rest.`
		: `Include every saved note.`;

	return [
		`Summarize my saved notes${tag ? ` tagged "${tag}"` : ""}.`,
		``,
		`Gather the notes read-only — make no changes:`,
		`- Discover notes with the \`list_notes\` tool (page through \`cursor\` until it is null) to find every note id.`,
		`- Read each note's full text via the \`note://{id}\` resource (\`resources/read\`, e.g. \`note://<id>\`) or the \`get_note\` tool.`,
		`- You can also use any notes already attached as \`note://\` resources.`,
		`- ${scope}`,
		``,
		`Output:`,
		`- A short title and a concise summary (a few sentences).`,
		`- Key points as bullets, ordered by importance; call out any decisions or action items.`,
		`- Cite each point with its note id / \`note://<id>\` URI.`,
		`- Say how many notes you summarized${tag ? ` and that you filtered to tag "${tag}"` : ""}.`,
		`- If there are no matching notes, say so plainly. Do not invent notes. Do not modify any note.`,
	].join("\n");
}

// Create the stateless handler once at module scope. It still calls
// `createServer()` afresh for every request. `/mcp` is the default route.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		// No auth yet. Request data is passed to the handler for this call only;
		// it is not stored in module scope. Notes are read from / written to the
		// NOTES KV namespace, never Worker memory. (Tools read `env` from
		// `cloudflare:workers`, so nothing per-request is captured in scope.)
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
