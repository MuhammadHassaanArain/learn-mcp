# Bad vs. good tool design (same action: create a note)

Comparison for **`create_note`**.

- **Bad version:** `step-02-tool-design/src/bad-create-note.ts` — `registerBadCreateNote`. **Deliberately badly designed; NOT registered on the server** (not imported by `src/index.ts`, not shipped, `npm test`/build unaffected). It compiles but would work poorly.
- **Good version:** `step-02-tool-design/src/index.ts` — the real `create_note`. See `.claude/skills/build-mcp-server/references/tool-design.md` ("tool schemas and descriptions are prompt engineering").

## Side-by-side

| Aspect | Bad (`note`, `src/bad-create-note.ts`) | Good (`create_note`, `src/index.ts`) |
|---|---|---|
| **Name** | `note` — vague; doesn't say it *creates*; no `title` | `create_note` — verb-led snake_case; `title` "Create note" |
| **Read/write separation** | unclear; not distinguished from `list_notes`/`get_note` | one tool per action; write separate from reads |
| **Description** | none | one-line + disambiguation; says what it does, `title`/`body` required, `id` optional, what it returns, what it *doesn't* do (no update; won't overwrite), when to use / siblings; no instructions to Claude |
| **Input schema** | `z.object({}).passthrough()` — no required fields, no types, no limits, no `.trim()`, no `.min/.max`, no `.int`, no `.regex`, no `z.enum`, no `.optional()/.default()`, no `.describe()`, no `.strict()`; unknown keys accepted; anything passes | `z.object({...}).strict()`; `title` required `.trim().min(1).max(200)`, `body` required `.max(10000)`, `id` optional `.trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/)`; `.describe()` on each field; unknown keys rejected |
| **Input validation** | none in handler; invalid args reach KV | SDK validates against `inputSchema` *before* handler → `isError`; `title`/`id` checks; **no-overwrite** duplicate-id check |
| **Annotations** | none | `title`, `readOnlyHint:false`, `destructiveHint:false`, `idempotentHint:false`, `openWorldHint:false` |
| **Output schema** | none | `outputSchema` `{ note: { id,title,body,createdAt,updatedAt } }` |
| **Return shape** | bare `"ok"` text; no id; no `structuredContent`; no summary | `structuredContent` **+** short human-readable summary `Created note "<id>".`; returns generated `id`, timestamps; matches `outputSchema`; always includes follow-up id |
| **Errors** | none; no try/catch; KV failure **throws** (opaque); `isError` never used; nothing actionable | `isError:true` recoverable `toolError`, not thrown; `try/catch` around KV; clear message + hint; no `structuredContent` on error |

## Why the good version gets called correctly more often

A model picks a tool and its arguments **only from what's in the tool's `name`, `description`, `inputSchema`, `annotations`, `outputSchema`**. The bad version gives it almost nothing:

- **Vague name → wrong tool selection.** `note` could mean list, read, create, or delete; `create_note` is unambiguous; reads/writes are split so the model can tell a safe `list_notes` from a state-changing call.
- **No description → no *when* to call.** Without knowing what it does, what it returns, or what it *doesn't* do, the model guesses, calls it for reads, misses fields, or re-calls it redundantly. The good version reads like a one-line manpage + sibling disambiguation.
- **Loose schema → bad arguments.** `z.object({}).passthrough()` lets the model hallucinate keys, wrong types, empty strings, missing `title`/`body`, junk fields, over-length text. The good version states **required vs optional**, **types**, **`trim`**, **string/number limits**, **`int`**, **patterns**, **`z.enum`**, **defaults**, **`.describe()`**, **`.strict()`** — fewer ways to call it wrong, and clear errors when it does.
- **No `.describe()`/defaults/limits → no self-correction.** The good version teaches constraints up front *and* returns a precise, recoverable `isError` (`field: reason` + "how to fix") so the model can retry correctly.
- **No annotations → no safe-action UX.** Hosts can't auto-approve `readOnlyHint`, flag `destructiveHint`, or honor `idempotentHint`; (hints are advisory, not security). `create_note` is marked honestly; reads vs writes/destructive are distinguishable.
- **No `outputSchema` + bare "ok" → unusable results.** Bad returns no id; the model can't chain `get_note`/`delete_note`. Good returns **`structuredContent` matching `outputSchema`** + a short summary + id + timestamps; valid clients can consume/validate and feed the next call.
- **Throwing → dead ends.** Bad lets KV errors throw (opaque `-32603`); good returns clear **recoverable `isError`** instead of throwing, so the model can retry or report, not stall.

Result: the good tool is **chosen when appropriate, called with valid arguments, and used in follow-ups** far more reliably. The bad tool still "works" in a single happy path but fails silently, misfires, and can't recover — exactly what good tool design avoids.
