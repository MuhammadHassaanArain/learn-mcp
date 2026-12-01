https://learn-mcp-step-03.hassaan-mcp-project.workers.dev/mcp

# NOTES — Step 03

## Live server

**Deployed Worker:** `learn-mcp-step-03`. **Live MCP endpoint (paste into clients):**
`https://learn-mcp-step-03.hassaan-mcp-project.workers.dev/mcp` (the first line of
this file). **Transport:** remote **Streamable HTTP**, route `/mcp`. **No auth
yet** (that's step 4). Backed by the **`NOTES`** Cloudflare **Workers KV** namespace
(keys `note:<id>`); nothing kept in Worker memory; **stateless** `createMcpHandler`
(a fresh `McpServer` per request). Deployed via `npm run deploy` (`wrangler
deploy`). No project file changes since deploy; this NOTES edit doesn't require
redeploying.

---

## `summarize_notes` prompt

One prompt, `summarize_notes`, registered with `server.registerPrompt`. It has a
single **optional `tag` argument** (MCP prompt arguments are **strings**; omit it
to summarize all notes, pass e.g. `"sales"` to narrow). It is **user-controlled**:
the user explicitly picks it (slash command / menu) and the resulting
server-authored `messages[]` (one `user` message) land in the conversation. It
has **no side effects** — the handler only builds text, it never reads or writes
KV — and the message **tells the model to use the notes read-only**: discover
notes with `list_notes`, read each with `get_note`, read `note://{id}` resources
via `resources/read`, include any already-attached `note://` resources, summarize
key points, cite note ids / `note://<id>`, don't invent notes, don't modify any.
Note this server's `Note` has no separate `tags` field, so `tag` narrowing
matches notes whose title/body reference the tag; it is not a server-side filter.

## Why MCP prompts are rarely used today

- **A plain instruction is simpler.** Anything `summarize_notes` says, a user can
  just type ("summarize my notes", optionally "…tagged X"). A prompt only saves
  re-typing; it adds no capability the model can't already reach.
- **Discovery/invocation UX is uneven.** Prompts are surfaced however the host
  chooses (slash command, menu, picker); support and visibility vary across
  claude.ai, Claude Desktop, ChatGPT and other clients, so a prompt isn't a
  reliable, portable trigger. Models can't invoke a prompt on their own.
- **No data flow of its own.** Prompts inject static, server-authored message
  text; they can't read live state, and (unlike resources) they can't attach
  fresh context by themselves — the model still has to call tools / read
  resources. Side effects are explicitly forbidden.
- **Apps build their own UI.** Hosts increasingly wire canned workflows into
  their own buttons/forms rather than relying on the MCP `prompts/*` path.

MCP prompts are **still in the spec and not deprecated** — `prompts/list`,
`prompts/get`, `listChanged`, embedded resources, etc. remain valid, and this
step adds one — they are just **rarely used** in practice. The bootcamp teaches
them here once, then points to a better mechanism (see below).

## Skills served over MCP (step 10) vs MCP prompts

**Skills over MCP** (`io.modelcontextprotocol/skills`, a Beta extension; step 10)
lets a server ship *packaged know-how* — instructions (`SKILL.md`) plus optional
reference files — alongside its tools, discovered (`skills/list`) and read as
**`skill://` resources** with `resources/read`, then approved and applied by the
client. A **prompt** is just a one-shot message template; a **skill** is reusable
procedural knowledge for doing a job well. Differences:

### Who picks it

- **Prompt:** a **human** explicitly selects it. The user decides when; the
  server only authors content. The model isn't choosing it.
- **Skill:** the **model/agent picks it** — it's loaded when its description
  matches the task (with a client-side **approval/trust check** before loading,
  and re-approval if content changes); a user or admin can also enable/approve,
  but you don't re-select it each time. A server can also scope skills (step 10
  serves a shared skill to everyone + per-company skills to that company).

### When it loads

- **Prompt:** loads **once, when invoked**; its messages enter that conversation
  and nothing more is pulled in afterward.
- **Skill:** **progressive disclosure** — short `name` + `description` are always
  in context; the full instructions (and any bundled files) are loaded **on
  demand only when the task needs them**, and can be read again across turns,
  conversations and agents. It stays active for the job rather than being a
  single injected message.

### Why it works better across clients

- **Built on primitives everyone has.** Skills are served as ordinary
  **`skill://` resources** + `resources/read` on the standard `resources`
  capability, not a separate `prompts/*` slash-command UI that clients must
  implement. Any MCP client that reads resources can discover and load them; you
  don't depend on a host rendering a prompt picker.
- **No re-typing / no per-client wiring.** The playbook lives **once, on the
  server, versioned next to the tools it describes**; every connected client gets
  the same instructions, and updating the server updates it everywhere — users
  install nothing.
- **Orchestration + composition.** A skill can teach the model how to combine
  multiple tools and resources (and generate UI) for a whole task ("prepare a
  monthly sales review"), not just emit one canned sentence; it can reference
  extra resources read on demand.
- **Cost + reliability.** Progressive disclosure keeps context lean (vs. stuffing
  long procedures into tool descriptions or a prompt); consistent, repeatable
  results regardless of how each user would phrase it. Caller-specific results
  are cached safely (`cacheScope: "private"`), and skill text is treated as data
  gated by approval, not blindly trusted instructions.

**Bottom line.** `summarize_notes` shows what MCP prompts are good for — a
small, explicit, user-picked template — and why, for reusable procedures, a
**skill served over MCP (step 10)** is preferred: model-picked, progressively
disclosed, packaged with resources, and portable across clients. Prompts aren't
going away; they're just no longer the main way to ship know-how.

---

## Feature-by-feature review: tool, resource, or prompt, and why

**Classification rule.** Side effects / parameterized actions / model decides →
**tool**. Read-only data at a URI / host+user picks what to attach →
**resource**. Server-authored message template / user explicitly invokes / no
side effects → **prompt**. (Lifecycle signals and transport aren't primitives;
listed separately.)

### Tools (model-controlled; can read AND write; human-in-the-loop on calls)

| Feature | Why it's a **tool** |
|---|---|
| **`create_note`** | Has a **side effect** (`kv.put`); creates state; parameterized `{title, body, id?}`; model can call it when the user wants to remember something. Can't be a resource (read-only) or prompt (no side effects). `readOnlyHint:false`, `destructiveHint:false`, `idempotentHint:false`. Also **emits `resourcesChanged()`** — but that's a side effect *on top*, not the classification. |
| **`delete_note`** | Has a **side effect** (`kv.delete`); **destructive**, irreversible; parameterized `{id}`; model calls it only when user wants removal. `readOnlyHint:false`, `destructiveHint:true`, `idempotentHint:false`. **Emits `resourcesChanged()`.** |
| **`list_notes`** | Read-only, but **model-controlled and parameterized**: model discovers notes, finds ids, controls `limit`/`order`/`cursor`, gets **structured output** (`{notes,cursor}`). A resource list can't take query params or return tool `structuredContent`. Keep **and** also expose `resources/list`. `readOnlyHint:true`. |
| **`get_note`** | Read-only, but **model-controlled** (`{id}` known id), returns **full structured `Note`** + recoverable tool error, not just text. Keep alongside `note://{id}`. `readOnlyHint:true`. |

### Resource (application-controlled; read-only; no side effects; host/user picks context)

| Feature | Why it's a **resource** |
|---|---|
| **`note://{id}`** (one per note) | Read-only note **text** at a stable URI; **app/user attaches** it to context rather than the model calling a tool; no side effects; same note readable by id; `mimeType: text/plain`. |
| **`note://{id}` URI template** (`note://{id}`) | RFC 6570; one registration covers every note; advertised in `resources/templates/list`; `list` supplies `resources/list`; feeds `resources/read`. |
| **`resources/list`** entries | Note discovery **without** the model calling a tool; app browses; `name`=title, `uri`, `mimeType`, `description`, `annotations.lastModified`. |
| **`resources/read` note text** | Returns the note **body** read-only; app pulls it in; **unknown id → `-32602`, never empty `contents`.** Full structured fields still available via `get_note`. |

### Prompt (user-controlled; server-authored message template; no side effects; NOT model-invoked)

| Feature | Why it's a **prompt** |
|---|---|
| **`summarize_notes`** | A **repeatable canned workflow** the **user explicitly picks**; emits `messages[]`; **no side effects** (pure text; doesn't read KV); can't be a tool (model wouldn't invoke it; no action) or resource (it's not data at a URI). `tag` is an optional **string** argument. |

### Lifecycle / protocol (not one of the three primitives, but part of the review)

| Feature | What it is | Why here |
|---|---|---|
| **`notifications/resources/list_changed`** | Signal, not data | Sent by `handler.notify.resourcesChanged()` after successful `create_note`/`delete_note`; only to open `subscriptions/listen` (`resourcesListChanged:true`) streams on this handler; tells clients to re-list. |
| **`resources.listChanged: true`** capability | Advertisement | Declared so clients know list-changed notifications may come. `subscribe` not set; no per-URI `resources/updated`. |
| **`prompts` capability** | Advertisement | Auto-declared by `registerPrompt`. |
| **Stateless `createMcpHandler`, `/mcp`, `NOTES` KV, `note:` keys** | Transport/storage | Fresh `McpServer` per request; no per-connection or in-memory state; KV is source of truth; 2026-07-28 removes protocol sessions/`initialize`. |
| **Structured output + `outputSchema`, `annotations`, tight Zod schemas, `toolError`, `ResourceNotFoundError`, `isNote`, URI validation, KV retry** | Quality on top | Apply to **tools/resources**; orthogonal to which primitive. |
| **`src/bad-create-note.ts`** | Teaching artifact | Step-02 contrast file; **not registered**; not a server feature. |

### Summary mapping

- **Tools (4):** `create_note`, `delete_note` (side effects / mutate) + `list_notes`, `get_note` (model-driven reads). 
- **Resource (1 template → many):** `note://{id}` read-only note text; `resources/list` + `resources/templates/list` + `resources/read`; `note://{id}` template. 
- **Prompt (1):** `summarize_notes`, optional `tag`. 
- Same note data reachable **all three ways** (tool, resource, and referenced by the prompt). 

## Suggestions: what should move, and what shouldn't

**Nothing strictly needs to change primitive** — every feature is already on the
right side of the tool/resource/prompt line. Borderline calls explained, plus
optional moves:

1. **Housekeeping (not a primitive move).** `SERVER_INFO.name` in `src/index.ts`
   is still **`"learn-mcp-step-02"`** (checked in source; not a server-correctness
   issue); rename to **`learn-mcp-step-03`** to match the wrangler Worker
   `learn-mcp-step-03`. (Server `name` ≠ Worker name; nothing breaks, but it's
   confusing.) **Not changed in this pass — only `NOTES.md` was edited.**
2. **`summarize_notes` → move to a skill (step 10), keep the prompt here.** Per
   the spec + step-10 rationale, reusable procedures fit **skills over MCP**
   better (model-picked, progressive disclosure, portable, no `prompts/*` UX
   dependency). This step keeps `summarize_notes` as a minimal prompt; in step
   10, ship the same "summarize my notes" playbook as a `skill://` skill that
   also orchestrates `list_notes`/`get_note` + `note://{id}`. **Don't delete the
   prompt;** it demonstrates the primitive.
3. **`tag` filtering → server-side, only if notes gain `tags`.** Today `Note`
   has no `tags`, so `tag` narrows in the model's instructions, not in data.
   *Optional feature addition:* add `tags: string[]` to `Note`, accept optional
   `tags` on `create_note`, filter `list_notes`, `resources/list`, and
   `note://{id}` matching, and let `summarize_notes(tag)` filter precisely. Not
   a tool→resource/prompt reclassification.
4. **`get_note` vs `note://{id}` — keep both, don't merge.** They serve
   different controllers and shapes: **model**-called tool with **structured
   `Note`** + recoverable tool-error vs **app**-attached **read-only text**
   resource. Same KV read; not redundant. 
5. **`list_notes` vs `resources/list` — keep both.** Model-driven, parameterized,
   paginated, structured tool vs app-driven, unfiltered resource listing. 
6. **Mutations stay tools.** `create_note`/`delete_note` can never be resources
   (read-only) or prompts (no side effects); `list_changed` only *notifies* a
   list changed, it isn't a mutation.
7. **Summarize can't be a resource/tool.** `summarize_notes` emits a message for
   the model; it does no work itself. If a host can't surface prompts, users can
   just type the instruction; client support varies (check MCP client matrix).
8. **`list_changed` vs `subscribe`.** `list_changed` (list membership) is right;
   per-URI `subscribe` + `notifications/resources/updated` (content changes on a
   watched `note://<id>`) is an optional later addition, not needed here. 
9. **Nothing to move out.** `summarizeNotesMessage`, `noteToResource`,
   `listAllNotes`, `noteUri`, `isValidNoteId`, `noteKey`, `readNote`, `isNote`,
   `listNoteKeys`, `fetchAllKvKeys`, `structuredResult`, `toolError` are internal
   helpers, not MCP features. `bad-create-note.ts` remains a teaching artifact.

---

## Actual testing results (Step 03)

**`summarize_notes` is implemented and verified on the server.** Its
inaccessibility inside the current Claude and ChatGPT connector interfaces is a
**client-interface limitation**, **not** evidence of a server implementation
failure. Server-side proof is independent of any client UI.

### Registered vs. retrieved vs. executed (be precise)

- **Registered:** server advertises the `prompts` capability and lists
  `summarize_notes` in `prompts/list` (with `tag`, `required:false`). 
- **Retrieved:** `prompts/get` returns `result.messages[]` with no `error`
  (one `role:"user"`, `type:"text"` message). Server only formats text; **no KV
  read, no tool call, no model call, no side effects.** 
- **Executed:** a **model host** injects those `messages[]`, the model actually
  runs them (read-only `list_notes`/`get_note`/`note://{id}`), and produces a
  summary. **MCP Inspector alone does not execute a prompt**; it proves
  registered + retrieved. We do **not** claim model execution was verified in
  Claude/ChatGPT where prompts aren't exposed. 

### Claude.ai / Claude Desktop (connector UI)

- **Connected** custom connector to `…/mcp` (no auth). 
- **Tools working** (`list_notes`, `get_note`, `create_note`, `delete_note`). 
- **Resources working** — a note can be attached as **`note://<id>`** context. 
- **Prompts not accessible through the available connector UI.** `summarize_notes`
  isn't shown/runnable there; fallback: type *"Summarize my saved notes"* (optionally
  "tagged X") — the model can still use tools/resources. **Not a server defect.** 

### ChatGPT Custom MCP Server (ChatGPT Plugins; formerly developer mode)

- **Connected** custom MCP server to `…/mcp` (no auth). 
- **Tools working**; **Resources working** (note `note://<id>` attach where the
  client lists connector resources; otherwise let the model read `note://`/`list_notes`;
  ChatGPT resource support is partial). 
- **Prompts not exposed through the available custom connector actions.**
  `summarize_notes` can't be picked in the UI; fallback: type the instruction.
  **Not a server defect.** 

### MCP Inspector

- **Tools working**; **Resources working**. 
- **`summarize_notes` successfully discovered using `prompts/list`.** 
- **`summarize_notes` successfully retrieved using `prompts/get`.** Verified:
  `name`, `tag` `required:false`, single `user` `text` message, read-only wording,
  no `tag` clause when `tag` omitted, `arguments={}`/omitted, no `error`. 
  **(Retrieval ≠ model execution.)** 

*Independently re-verified read-only against the deployed `/mcp` (no note
created/edited/deleted; no redeploy): `prompts/list`, `prompts/get`, `resources/list`,
`resources/templates/list`, `tools/list`.* 

---

## Connecting & testing

**Endpoint (all clients):** `https://learn-mcp-step-03.hassaan-mcp-project.workers.dev/mcp`
· **Streamable HTTP** · **`/mcp`** · **no auth**. Create a note first (`create_note`)
so `note://<id>` resources exist. UI labels vary by client/version. **No note needs
to be created/edited/deleted to test prompts** (`prompts/*` is read-only; `summarize_notes`
has no side effects); **leave test data as you found it**.

### Claude.ai
1. **Settings → Connectors → Add custom connector**; name `learn-mcp-step-03`; paste `…/mcp`; no auth; **Connect**. 
2. **Tools:** call `list_notes` / `get_note` / `create_note` / `delete_note`. 
3. **Resources:** **+ / Attach → Add from connector → `learn-mcp-step-03`**; pick **`note://<id>`**. 
4. **Prompts:** `summarize_notes` if surfaced (not in current connector UI); else type "Summarize my saved notes". 

### Claude Desktop
1. **Settings → Connectors** (custom/remote MCP) → add **`…/mcp`**. *(Fallback: **Code** tab `claude mcp add`.)* 
2. **Tools** + **`note://<id>`** resource attach as above; **`summarize_notes`** if surfaced (not in current UI); else type it. 

### ChatGPT Custom MCP Server
1. **ChatGPT Plugins** (formerly **developer mode**) → enable → **+ / Create** **custom MCP server** → paste `…/mcp`; no auth. 
2. **Tools** working; **Resources** working where listed; **Prompts not exposed through available custom connector actions**; else type "Summarize my saved notes". 

### MCP Inspector
```bash
npx @modelcontextprotocol/inspector
```
1. **Transport `Streamable HTTP`**; **URL `…/mcp`**; no auth; **Connect**. Check **Capabilities** (`tools`, `resources`+`listChanged`, `prompts`). 
2. **Tools** tab: `tools/list`, `tools/call`. 
3. **Resources** tab: `resources/list`, `resources/templates/list` (`note://{id}`), `resources/read` `note://<id>` (`text/plain`, body; `-32602` unknown id, no empty `contents`); `notifications/resources/list_changed` after `create_note`/`delete_note` if a `subscriptions/listen` stream is open; then re-list. 
4. **Prompts** tab: `prompts/list`, then `prompts/get` `summarize_notes` with `tag` omitted / `arguments={}`; inspect `messages[]`. **Retrieval ≠ execution.** 

(If a client doesn't show resources/prompts, that's client rendering; use MCP Inspector to confirm the server.)
