# AGENTS.md — operating contract for autonomous callers

This file is the machine-facing reference for `azure-connector`. It describes the
**complete** command surface, every flag, the exit codes, which commands write, and the
guards that can refuse a write. The [guide in docs/](docs/README.md) explains the same tool in prose
and with worked examples; this file is the contract.

Read this before the first call. Nothing here requires network access to verify.

---

## 1. Invocation

```
node <path>/index.js <group> [subcommand] [positional...] [--flag [value]...]
```

- **Runtime:** Node.js 18+. Zero dependencies — Node built-ins only. No install step.
- **Working directory is irrelevant.** The CLI resolves its own directory, so an
  absolute path to `index.js` works from anywhere.
- `--help` / `-h`, or no arguments at all, prints usage and exits **0**.

A flag with no value becomes boolean `true`. A flag followed by a non-`--` token takes
that token as its value. Consequence worth internalising: `--line --json` makes `--line`
boolean `true`, not `--line` with a missing value. Always pass a value where one is
expected.

### 1.1 Unknown flags abort the run

`parseArgs` accepts anything beginning with `--`, so an unrecognised flag would
otherwise be silently dropped and the command would run **without it**. That failure is
invisible and compounding: a dropped `--yes` becomes a dry run, a dropped `--json` yields
unparseable text, a dropped `--project` silently changes which project is addressed.

So an unknown flag is a **hard failure**:

```
ERROR: Unknown flag(s) — nothing was run:
  --porject   did you mean --project?
```

- Exit **1**, and no request is made.
- The suggestion is the *closest* known flag within an edit distance of 2, or
  `(no close match)`.
- `--no-strict-flags` downgrades this to a stderr warning and proceeds. Use it only in a
  genuinely unattended pipeline; never to work around a typo.

The accepted flag names are exactly the `KNOWN_FLAGS` set in `index.js` — treat that set as
the source of truth rather than this document. Passing a flag that some *other* command
reads is accepted and ignored: validity is global, not per-command — with one exception, below.

### 1.2 `--json` on a text-only command aborts the run

`--json` is the one global flag whose silent drop breaks the next step: the caller asked for
structure, got prose, and either `JSON.parse` fails one call later or a caller that does not
parse believes it holds the structured output. So `--json` is checked per command against the
`JSON_COMMANDS` set in `index.js`:

```
ERROR: --json is not supported by "pr diff" — nothing was run. ...
```

- Exit **1**, and no request is made. The message lists every command that does emit JSON.
- Commands that emit JSON: `sprints` (alias `iterations`), `create-repo`, `raw` (the write preview; a response is printed as Azure sent it), `repo list|get|refs`,
  `pr get|list|comments|attachments|attach|timeline`, `wi get|search|missing|relations|updates|attach` (`wi history` = `wi updates`),
  `build list|last`, `pool queue`. `JSON_COMMANDS` is the source of truth.
- `--no-strict-flags` does not relax this one: there is no reading of "prose, but as JSON".

---

## 2. Exit codes

| Code | Meaning |
|---:|---|
| **0** | Success. For a read, the answer is on stdout. For a write, the write happened — or, without `--yes` on a gated write (or with `--dry-run`), the preview ran and the output says `DRY RUN`: nothing was written. A write that was not needed (the vote, status or link is already there) also exits 0 and says so. |
| **1** | Any error: bad arguments, unknown flag, auth failure, HTTP error, a guard refusing a write, or a state transition the board rejected. Nothing was written unless the message says otherwise. |
| **2** | **Only** `wi comment`, and only from the field-routing gate: the work item has long-form custom fields and neither `--field` nor `--as-comment` was given. Nothing was posted. This is a *decision required*, not a failure — see §7.3. |

These cases set exit **1** after part of the work landed, and each says so on stderr:

- `pr comment --batch` and `pr reply --batch` when a post fails *after* validation passed —
  what already landed (thread ids, or reply comment ids and the statuses set) is printed. Do
  not re-run the whole batch.
- `pr create` when a `--work-items` link fails: the PR exists, and the message names the
  `wi link-pr … --yes` that finishes it.
- `pr delete-thread` when closing the thread fails after the comment was deleted.
- `wi comment` / `wi edit-comment` when an HTML body comes back with its tags escaped, or a
  `--mention` anchor was dropped: the comment is stored.
- A write Azure answered but did not keep (`pr vote`, `pr abandon`, `thread-status`,
  `close-thread`): the read-back disagrees, and the message says what the PR shows.

`wi set-state` exits 1 when the rule engine rejects the transition — nothing was written.

---

## 3. stdout / stderr discipline

**stdout carries the answer. stderr carries everything else.** This holds across every
command, so `--json` output is always safe to parse without filtering.

On stderr, and never on stdout:

- the PAT-expiry warning (printed on *every* invocation inside the warning window)
- retry notices (`azure-connector: GET got HTTP 429; retrying (1/3) in 512ms...`)
- anchor-correction notes (`note: path corrected: ...`)
- batch validation progress and per-item notes
- the `--verify` verdict
- the `wi comment` field-routing gate listing
- bulk-mode row counts and per-id skip warnings

A non-empty stderr therefore does **not** mean failure. Read the exit code.

---

## 4. Configuration and identity

### 4.1 Resolution order

Effective value = **environment variable** → **resolved profile** → **top-level config**.

Profile selection, in precedence order, never interactive:

1. `--profile <name>`
2. the org parsed from a PR/WI **URL argument** (so any org's URL auto-selects its PAT)
3. `AZURE_PROFILE`
4. `defaultProfile`
5. the top-level `{ pat, org, ... }` block, which is itself a profile

A PAT is scoped to one Azure DevOps org, so multi-org support is one profile per org.

### 4.2 Environment variables

| Variable | Effect |
|---|---|
| `AZURE_PAT` | PAT. Highest precedence; overrides any profile. |
| `AZURE_ORG` | Organisation. |
| `AZURE_PROJECT` | Default project for bare ids and `--project`-requiring commands. |
| `AZURE_REPO` | Default repo, used when resolving a bare PR id. |
| `AZURE_BASE_URL` | Defaults to `https://dev.azure.com`. |
| `AZURE_PROFILE` | Profile name. |
| `AZURE_PAT_VALID_TO` / `AZURE_PAT_NAME` / `AZURE_PAT_WARN_DAYS` | Override the locally recorded expiry, label and warning window (default 30 days). |
| `AZURE_PREFLIGHT=1` | Network-validate the PAT before every command. Off by default: it costs a round trip, and a real call already reports auth errors clearly. |
| `AZURE_MAX_RETRIES` | Retries per request. Default `3` → up to 4 attempts. `0` disables. |
| `AZURE_CONNECTOR_REQUIRE_YES` | `1`/`true`/`yes`/`on` turns on strict mode: the writes that otherwise run at once (`pr create`, `pr comment`, `reply`, `edit-comment`, `set-desc`, `wi set-field`, `set-state`, `complete`, `comment`, `edit-comment`, `set-estimate`) preview unless `--yes`, and say so on stderr. Wins over `"requireYes"` in the active profile or the top level of the config file. Off by default. |
| `AZURE_CONFIG_FILE` | Path to the config file. Default `~/.azure-connector.json`. |
| `AZURE_CONNECTOR_TOOL_DIR` | Folder searched for `generated-blocks.json`. Default: the folder of `index.js`. The tests point it at a temp folder. |

`"requireYes": true` in a profile or at the top level of the config file is the same strict mode as
`AZURE_CONNECTOR_REQUIRE_YES`; the env var wins when both are set.

`patEnv` in a profile names an environment variable to read the PAT from at runtime, so
no secret sits on disk. Prefer it when a secret store is available.

`generatedBlocks` in the config file, and in an optional `generated-blocks.json` next to
`index.js` (both lists are merged), names the `{ name?, start, end }` marker pairs that
`wi set-field` and `wi comment --field` keep intact (§6). With neither, there is nothing to check.

### 4.3 Files written

| Path | Contents |
|---|---|
| `~/.azure-connector.json` | Config, including the PAT unless `patEnv` is used. Written by `config --pat ...`. |
| `~/.azure-connector-repos.json` | Cache mapping repository GUID → `project/repo`. Written opportunistically by `wi relations`; safe to delete. |

### 4.4 PAT expiry is tracked locally

A PAT without token-management scope cannot read its own expiry through the API, so the
date lives in config and is compared offline — zero network cost, checked on every run.
Record it with `config --pat-valid-to <YYYY-MM-DD>`. `pat check` is the only expiry-related
command that touches the network.

### 4.5 Transport behaviour

Every HTTP call retries transient failures with exponential backoff (~0.5s → 1s → 2s →
4s, capped at 8s, plus jitter), honouring `Retry-After` when present.

- **Retried:** `408`, `409` (optimistic-concurrency contention on rapid work-item
  PATCHes), `429` (throttling), `500`, `502`, `503`, `504`, and the transient network
  errors `ECONNRESET`, `ETIMEDOUT`, `ECONNREFUSED`, `EAI_AGAIN`, `EPIPE`, `ENOTFOUND`,
  `ESOCKETTIMEDOUT`.
- **Never retried:** `401` and `203`, and every other `4xx`. A bad PAT will not fix
  itself, and `203` matters because it is below 400 and would otherwise parse as success.

All calls use API version `7.1`, or its preview where Azure has no released version: work item
comments `7.1-preview.3`, policy evaluations and build stages `7.1-preview.1`.

---

## 5. Identifier resolution

Every `pr` and `wi` command accepts either a full Azure DevOps URL or a bare numeric id.

| Argument | Resolves with |
|---|---|
| **Work item URL** `.../{org}/{project}/_workitems/edit/{id}` | Self-contained. |
| **Bare work item id** | Needs a project: `--project`, `AZURE_PROJECT`, or the configured default. |
| **PR URL** `.../{org}/{project}/_git/{repo}/pullrequest/{id}` | Self-contained. |
| **Bare PR id** | Needs **both** project and repo — a PR id is unique only inside its repository. From `--project`/`--repo`, `AZURE_PROJECT`/`AZURE_REPO`, or the saved defaults. |

`parseUrl` also recognises a repo URL (`.../_git/{repo}`), a `pullrequestcreate` URL
(carrying `sourceRef`/`targetRef` in the query string, used by `pr create` and by
`pr get`/`pr diff` in branch-compare mode), and a tag URL (`?version=GT{tag}`).

> **A wrong project reads as "does not exist", never as "wrong project".** Repo names,
> pipeline definition names and bare ids are all resolved *inside* a project. Before
> concluding something was deleted, confirm which project owns it — `whoami` enumerates
> the projects the PAT can see.

---

## 6. Which commands write

This is the table to consult before any call. **A write with no dry-run support takes
effect the moment it is invoked.**

| Command | Writes? | Gate |
|---|---|---|
| `config` (with a setter flag) | local file | none |
| `config` (no flags), `pat check`, `whoami` | no | — |
| `raw` | **depends on `<METHOD>`**; `raw GET --out <file>` writes only that local file | GET/HEAD/OPTIONS and the read-only POSTs (`/_apis/wit/wiql`, `workitemsbatch`, a repo's `commitsbatch`/`itemsbatch`/`pullrequestquery`, `_apis/search/*searchresults`; `RAW_READ_POSTS` in `index.js`) run at once. Every other method **requires `--yes`**; previews otherwise (method, url, content type, body), as `{"dryRun":true,…}` under `--json`. `--out` is GET-only (other methods refused before the request); a binary response without `--out` exits 1 and prints nothing |
| `create-repo` | **yes** | **requires `--yes`**; previews otherwise (under `--json` the preview is `{"dryRun":true,…}`) |
| `sprints`, `repo list\|get\|refs` | no | — |
| `pr get\|list\|diff\|comments\|timeline\|link\|attachments` | no | — |
| `pr create` | **yes** | `--dry-run` (no `--yes`: callers print it as a ready-to-run line); an active PR for the same source → target is named and refused before any write (a failed lookup only warns: Azure's own create refuses the duplicate); description length and local images checked first; with `--attach-images` the images are uploaded after the create; a work-item link or an image upload that fails exits 1 after the PR is created |
| `pr comment` | **yes** | `--dry-run`; also `--expect-head`, duplicate detection, anchor validation; a local image in the body is refused unless `--attach-images` |
| `pr comment --batch` | **yes** | `--dry-run`; all-or-nothing validation; a local image is refused (no upload in a batch) |
| `pr reply`, `pr edit-comment`, `pr set-desc` | **yes** | `--dry-run`; a local image in the body is refused unless `--attach-images`. `reply` and `edit-comment` refuse a thread that is not in the PR's own thread listing; `edit-comment --append` reads the comment from that listing |
| `pr reply --batch` | **yes** | **requires `--yes`**; previews otherwise (`--dry-run` is the same preview). All-or-nothing validation (every thread on **this** PR, every parent comment, body file and status); `--expect-head`; a local image is refused (no upload in a batch); a status is read back after it is set |
| `pr attach` | **yes** | **requires `--yes`**; previews otherwise |
| `pr abandon` | **yes** | **requires `--yes`**; previews otherwise. Refuses a PR that is not active (an abandoned one is a no-op); reads the PR back after the write |
| `pr delete-thread` | **yes** — deletes one comment, then closes the thread | **requires `--yes`**; previews the comment otherwise (`--dry-run` is the same preview). Refuses a thread that is not in the PR's own thread listing, a deleted or missing comment, and a comment the PAT's identity did not write; a failed delete stops before the close; the close is read back |
| `pr close-thread` | **yes** | **requires `--yes`**; previews otherwise — it is `pr thread-status <thread> closed`. Refuses a thread that is not in the PR's own thread listing; reads the thread back after the write |
| `pr thread-status` | **yes** | **requires `--yes`**; previews otherwise. Refuses a thread that is not in the PR's own thread listing; reads the thread back after the write |
| `pr complete` | **yes** | **requires `--yes`**; previews otherwise. Refuses an inactive/draft/conflicting PR, pending policies without `--bypass`/`--auto`, and `--bypass` over a negative vote without `--force`; checks the 4000-char completion-options cap in the preview |
| `pr vote` | **yes** — the PAT identity's vote | **requires `--yes`**; previews otherwise. Refuses an inactive PR and, with `--expect-head`, a moved head; reads the PR back after the write |
| `wi get\|search\|fields\|field\|layout\|comments\|updates\|relations\|missing\|link` | no | — |
| `wi set-field` | **yes** | `--dry-run`, `--verify`, and always-on guards: form placement (the field must be shown on the item's own form: hidden, or absent long text, is refused; `--allow-hidden` overrides), render (markup the form drops), configured generated-block markers kept intact (`generatedBlocks` in the config or `generated-blocks.json`), personal-data-shaped text (CPF, phone, e-mail; kind and count only). `--force` overrides |
| `wi set-state` | **yes** | `--dry-run` + always-on rule preflight |
| `wi complete` | **yes** | `--dry-run`; always-on hours guard of §8.10 (type fields + rule preflight, with or without `--state`); `--no-preflight` skips it |
| `wi comment` | **yes** (with `--attach-images`, also uploads and links attachments to the item) | `--dry-run` (every check below, the comment cap, pictures planned not uploaded); field-routing gate (exit 2); `--field <ref>` runs every `wi set-field` check (form placement, generated blocks, personal data, render); body format (§7.1: ambiguous body, `--html` + `--markdown`, or local `<img src>` in HTML = nothing posted); `--mention` resolved before the write (unknown or ambiguous person = nothing posted), read back after (anchor dropped = exit 1); an HTML body read back with escaped tags = exit 1 |
| `wi edit-comment` | **yes** (with `--attach-images`, also uploads and links attachments) | `--dry-run`; body format as `wi comment` (nothing written on refusal); an HTML body read back with escaped tags = exit 1 |
| `wi delete-comment` | **yes** | **requires `--yes`**; previews the comment otherwise. Refuses a missing or deleted comment and one the PAT's identity did not write |
| `wi set-estimate` | **yes** | `--dry-run`; always-on hours guard of §8.10; `--no-preflight` skips it |
| `wi link-pr` | **yes** | **requires `--yes`**; previews otherwise. An existing link to that PR is left alone |
| `wi add-link` | **yes** | **requires `--yes`**; previews otherwise. Same-level hierarchy guard (§8.7) on `--type parent\|child` |
| `wi relink`, `wi unlink` | **yes** | **requires `--yes`**; previews otherwise. One PATCH pinned to the revision it was read at; `relink` to parent/child runs the hierarchy guard |
| `wi create-task`, `wi create-tasks` | **yes** | **requires `--yes`**; previews otherwise (`create-tasks` validates the whole plan first). Hierarchy guard on the parent; render, personal-data and picklist checks as `wi create` |
| `wi create` | **yes** | **requires `--yes`**; previews otherwise. Before the preview: render guard and personal-data check on every field, picklist check of each `--field` (`--no-validate` skips), and Azure's rules on the exact patch with `validateOnly=true` (creates nothing; `--no-preflight` skips). Hierarchy guard on `--parent`. `--force` overrides the content checks |
| `wi attach` | **yes** | **requires `--yes`**; previews otherwise |
| `wi detach` | **yes** | **requires `--yes`**; previews otherwise, and the PATCH is pinned to the revision it was read at; `--purge` also deletes the file for good (read back, must 404) |
| `wiki list\|pages\|get` | no | — |
| `build list\|last` | no | — |
| `build rerun` | **yes — triggers CI** | **requires `--yes`**; previews otherwise |
| `build queue` | **yes — triggers CI** | **requires `--yes`**; previews otherwise |
| `build wait` | no | — |
| `build cancel` | **yes — cancels builds/stages** | **requires `--yes`**; previews otherwise (state and, with `--stages`, the open stages) |
| `pool queue` | no | — |

`create-repo`, `build rerun`, `build queue`, `build cancel`, `wi create`, `wi create-task`, `wi create-tasks`, `wi add-link`, `wi relink`, `wi unlink`,
`wi attach`, `wi detach`, `wi delete-comment`, `wi link-pr`, `pr attach`, `pr abandon`, `pr complete`, `pr vote`, `pr thread-status`, `pr close-thread`,
`pr delete-thread`, `pr reply --batch` and a writing `raw` are the only commands that refuse to act without `--yes`, and on each of them `--dry-run` wins over `--yes`.
Do not assume that convention elsewhere: a `--dry-run` command writes unless the flag is passed, and `config` writes at once.
Every command accepts `--yes`. With `AZURE_CONNECTOR_REQUIRE_YES=1` (or `"requireYes": true` in the config, §4.2) the `--dry-run`
commands preview too unless `--yes` (`DRY_RUN_WRITES` in `index.js`): an autonomous caller that always passes `--yes` on purpose and
turns strict mode on gets one convention for every write.

---

## 7. Writing rich text

### 7.1 Four surfaces, three formats

Work-item content and pull-request content render with different engines at different
URLs. They are independent artifacts: never reuse one body for the other.

| Surface | Send | Written with |
|---|---|---|
| PR description | Markdown | `pr create --desc`/`--desc-file`, `pr set-desc` |
| PR comment / reply | Markdown | `pr comment`, `pr reply`, `pr edit-comment` |
| WI comment | Markdown (converted to HTML), or HTML with `--html` (stored as written) | `wi comment`, `wi edit-comment` |
| WI long-form field | **HTML** — or Markdown plus `--from-markdown` | `wi set-field` |

**Rich text must come from a file.** `pr comment`, `pr reply`, `pr edit-comment`,
`wi comment` and `wi edit-comment` refuse an inline positional body and require
`--body-file <path>`; a shell mangles backslashes, newlines and Markdown. Two deliberate
exceptions: `pr create --desc` / `pr set-desc` accept inline text and interpret literal
`\n`, `\t`, `\r`, `\\` escape sequences; and `wi set-field` takes an inline positional
value, which is the right call for a short scalar.

WI comment body format (`wi comment`, `wi edit-comment`):

| Flag | Body is |
|---|---|
| `--html` | stored as written, no heuristic (the `wi set-field` contract) |
| `--markdown` | converted, even if it starts with a tag |
| neither | classified: **HTML** if it starts with a tag and ends with a tag — closing, void (`<img>`, `<br>`) or self-closing — with HTML comments ignored at either end and no Markdown (`##`, `- `, `1. `, `\| \|` row, fence, `**bold**`, `[link](url)`) outside `<pre>`/`<code>`/`<style>`/`<script>`; **Markdown** if it does not start with a tag; otherwise **refused, exit 1, nothing written**, naming both flags. A whole page (`<!DOCTYPE>`, `<html>`, `<head>` first) is refused too unless `--html`: Azure drops `<!DOCTYPE>` and `<script>` but keeps `<head>` and `<style>` as written (measured 2026-12-02) |

`--html` with `--markdown` exits 1. An HTML body whose `<img src>` is a local path exits 1
before any write (attach the file with `wi attach` and use its url, or use Markdown
`![alt](./f.png)`, which inlines base64). After the write, a body sent as HTML is read back;
if its tags came back escaped (`&lt;h2&gt;`), the command exits **1**, does not print
"updated"/"added", and names the comment id and the `wi edit-comment … --html` that fixes it.
HTML mixed into a Markdown body is escaped and renders as visible `&lt;tags&gt;`. The
library function `markdownToHtml` (no CLI) treats an ambiguous body as Markdown.

`--from-markdown` (`wi set-field`, `wi create --body-field`) applies the same reading: clean
HTML passes as written, Markdown is converted, and an ambiguous body or a whole page exits
**1** before any request (drop `--from-markdown` to store the body as HTML).

### 7.2 Two Markdown → HTML profiles

`lib/workitem.js` exposes one converter with two output profiles, because the two
surfaces sanitize differently:

| Profile | Used by | Behaviour |
|---|---|---|
| `comment` (default) | `wi comment`, `wi edit-comment` | Keeps `<table>` with the inline `style=` attributes that make it readable. |
| `field` | `wi set-field --from-markdown`, and `wi comment --field <ref>` | Emits **no** `style=` anywhere and renders every pipe table as a `<ul>`, one `<li>` per row, because the form strips inline styles and renders tables inconsistently. |

Supported Markdown: `##`/`###`/`####` headings, `**bold**` (may span one newline, never a
blank line), `` `inline code` `` (kept literal), `[text](url)` links (`http(s)` and `mailto` only; a written `<a href>` is kept), `-` and `1.` lists (nested by indentation: an indented item opens a sub-list under the item above; an indented line that is not an item is a hard-wrap continuation; a numbered list keeps its first number), `>` quotes, `---` rules, fenced code
blocks, and GFM pipe tables. Tables require a leading and trailing `|` on every row plus a
delimiter row (`|---|:--:|---:|`, which also sets alignment) — so prose containing a stray
`|` is never mistaken for a table. A `|` inside inline code is content; elsewhere in a
cell escape it as `\|`.

> The converter is hand-rolled and has grown past the point where more regex is wise. Do
> not extend it; see the debt note in [docs/formatting.md](docs/formatting.md).

### 7.3 The field-routing gate (`wi comment`, exit 2)

Analysis — root cause, solution, requirements — belongs in a work item's dedicated
long-form fields, not in a loose comment. So `wi comment` first reads the work item type's
**form layout** and, if the type declares long-form `Custom.*` controls, lists them on
stderr and **exits 2 without posting**:

```
Work item #1234 (Bug) has content fields that may be the right home for this text:

  "Root Cause"            ->  Custom.RootCause            [empty]
  "Implemented Solution"  ->  Custom.ImplementedSolution  [empty]
```

Resolve it by choosing, explicitly:

- `--field <ref>` — route the body into that field instead. The body is converted with
  the **`field`** profile, because a Markdown comment body written raw into an HTML field
  is exactly how asterisks end up visible on the board.
- `--as-comment` (alias `--force`) — post it as a comment anyway. Correct for progress
  notes, QA instructions and discussion.

A work item type with no long-form custom fields posts with no friction. If the layout
cannot be fetched the gate is skipped rather than blocking a legitimate comment.

> **If `wi layout` shows the field is not on that work item type, or marks it HIDDEN, do
> not write it.** A field that exists in the organization is accepted by the API even when
> the item's form hides it or has no control for it: the write returns 200 and nobody sees
> the text. `wi set-field` refuses that case (§8.9). Work item *types* differ, and so do
> *processes*: the same field can be shown on one project's form and hidden on another's.

---

## 8. Guards that can refuse a write

Ten independent checks. Each one exists because the failure it prevents is silent.

### 8.1 Always on: the render guard

`assertRenderableFieldValue` refuses a **multi-line** field value carrying markup the form
will not render: inline `style=`, `<table>`, raw Markdown headings/bold/bullets/numbered
lists/inline code/links, plain-text paragraphs with no tag at all, code fences, emoji. Each
rejection names a remedy.

It lives in `lib/workitem.js`, not in the CLI, and runs inside `setField()`. A one-off
script calling the library directly is therefore covered too — a guard that exists only
one layer above the API is a guard that scripts skip. Single-line values are never
inspected, since a scalar is not a formatting question.

Bypass: `--force` (CLI) or `{ force: true }` (library).

### 8.2 `wi set-field --verify [--against <file>]`

Refuses a rewrite that **drops a fact** or carries forbidden markup. Facts are compared as
a **multiset** over four categories, with HTML stripped from both sides so a pure markup
change does not read as a content change:

| Category | Matched |
|---|---|
| `numbers` | ids, counts, versions, money |
| `references` | `!123` (PR) and `#123` (work item) |
| `links` | `http(s)://…` |
| `quoted` | `"…"` and `«…»` spans of 2–80 characters |

Losing one of three identical numbers still fails. The baseline is the **live field value**
by default, or a local file with `--against` (for an offline report or wiki page).

> **The history cut.** The *current* value of a field is stored and returned whole, so the
> live baseline is complete. Azure's **history** (`/revisions/{n}`, `/updates`, `?asOf=`)
> returns long text cut at exactly **8192 characters**. An `--against` baseline of exactly
> that length was probably copied out of the history, so fact-loss checking is **skipped**,
> called out loudly on stderr, and the verdict fails — comparing against a cut value would
> invent losses and the check would lie with confidence. `wi updates --all-fields` marks such
> values `[cut at 8192 chars by the history]`.

A failed verdict writes nothing; `--force` proceeds anyway.

### 8.9 `wi set-field`: the field must be shown on the item's form (on by default)

Before anything is written (and before `--attach-images` uploads anything), the item's
own form is read: the project is the item's Area path root, never the saved default, and
the type is the item's. A field whose control, group or page is hidden is **refused**; so
is long text (`html`/`plainText` in the field catalog) for a field with no control at all.
A short typed value with no control (a backlog number, a date) is written with a note on
stderr. Clearing a field (`--allow-empty`) is never refused. The refusal lists the
long-form fields the form does show, each marked `empty`, `placeholder` or `filled`.
`--allow-hidden` skips the check; if the form cannot be read the write is refused and
names that flag. After a write, the output names where the field shows ("Details" ›
group) and prints the item URL with the item's project.

### 8.3 `pr comment --expect-head <sha>`

Refuses to post when the PR head moved since the diff was read. This is the guard
`--dry-run` cannot give you: **a shifted anchor still validates**, so the comment lands
quietly on whatever now occupies that line.

Pass the commit you reviewed. 7–40 hex characters; a short sha matches by prefix. A
malformed value is rejected rather than ignored.

### 8.4 Inline anchor resolution (on by default)

Before posting an inline comment, the anchor is resolved against the PR's **latest
iteration**:

- the file path is corrected to Azure's canonical casing and leading slash
- the side is chosen — **right** for added/edited lines, **left** for a deleted file
- the line is confirmed to exist; **a non-existent line is rejected**
- if the file is not among the iteration's changed files, the error lists the files that are

Skip with `--no-validate` to post blindly. Preview with `--dry-run`.

### 8.5 Duplicate-thread detection (on by default)

A second thread on a file:line that already has one is nearly always a repeat of a
finding. The command stops, lists the existing threads, and posts nothing. Override with
`--allow-duplicate`.

### 8.6 `wi set-state` rule preflight (on by default)

The transition is first sent with `validateOnly=true` — the real rule engine, writing
nothing. On rejection the command names the **blocking field** and prints its
`allowedValues`, instead of surfacing a bare `TF401320`. Skip with `--no-preflight`.
`--field <Ref>=<value>` (repeatable) adds what the transition requires (a picklist, the assignee)
to the same PATCH: one revision, and the preflight checks the state and the fields together.
`--field System.State` is refused (the state is the positional argument).

> Two traps this exists to cover: the field metadata endpoint *does* return
> `allowedValues` via `$expand`, and a gating field commonly reports
> `alwaysRequired: false` — so field metadata alone never predicts the failure.

### 8.7 Same-level hierarchy guard (on by default)

Runs before every parent/child link the CLI writes: `wi create --parent`, `wi create-task`,
`wi create-tasks`, `wi add-link --type parent|child` and `wi relink --to parent|child`, the
preview included. It reads the project's backlog configuration (`_apis/work/backlogconfiguration`)
and refuses, with exit **1** and nothing written, a parent and child whose types sit on the **same
backlog level**. Bug-category types join the requirement level or the task level according to the
team's `bugsBehavior` (`asRequirements` / `asTasks`) and are on no level when it is `off`.

Why: Azure stores such a link without error, and the backlog then hides both items, blocks
reordering for the whole sprint and points at the child ("There is same category hierarchy on this
backlog"). The usual cause is a Bug filed as a child of the PBI it came from while bugs are managed
as requirements. Link it as `related` instead; `wi relink <bug> <pbi> --to related --yes` repairs one
already written.

- `--allow-same-level` skips the guard (and its two reads) when the hierarchy is intended.
- `--team <t>` reads that team's configuration; the default is the project's default team.
  `bugsBehavior` is a team setting, so teams can disagree.
- A type on no backlog level (Test Case, …) is never a conflict.

### 8.8 `wi create` / `create-task(s)`: content, picklist and rules (on by default)

Before the preview, in this order; each refusal exits **1** and nothing is written:

1. **`--field` parsing.** Every malformed entry is listed (no `=`, not a reference name, empty
   value, the same field twice in any case, a field that has its own flag).
2. **Render guard and personal-data check** on every field — title, body, each `--field`. Only
   the kind and count of personal-data-shaped text are printed, never the text. Person fields
   (`System.AssignedTo`, `…ActivatedBy`…) are skipped. `--force` overrides.
3. **Picklist check** of each `--field`: the type's field definition is read
   (`$expand=allowedValues`); a value outside the list is refused with the list, a case-only
   difference is stored in the list's spelling (a `note` line in the preview), a field the type
   does not have is refused. `--no-validate` skips the reads.
4. **Rules preflight** (`wi create` only): the exact patch is POSTed with `validateOnly=true`,
   which creates nothing. A `TF401320` names every field from `customProperties.RuleValidationErrors`
   (missing first), with accepted values and the `--field` that adds it. A transport error only
   warns and the preview is still printed. `--no-preflight` skips it.

`--field` is the only repeatable flag. Repeated, it becomes a list; `wi comment` and
`wi updates`, which read one `--field <ref>`, refuse the list before any request.

---

### 8.10 `wi complete` / `wi set-estimate`: the hours guard (on by default)

Before the PATCH, with or without `--state`, and before a `--dry-run` preview:

1. **The type's fields.** The item is read for its type and its project (Area path root), and
   the type's fields are listed in one call. A type without the field the command writes
   (`CompletedWork` for `complete`, `OriginalEstimate` for `set-estimate`) is refused, exit
   **1**, nothing written: the message names the type, the project and the field, and the
   child-Task route (`wi create-task <id> "<title>" --estimate <h> --yes`, then
   `wi complete <task-id> --hours <h> --state "Done"`). Some processes log hours only on a
   child Task. A type without `RemainingWork` gets the other field only, and the output says
   so. A field listing that cannot be read is a stderr note, not a refusal.
2. **The board's rules.** The exact PATCH goes with `validateOnly=true`. A rejection writes
   nothing and exits 1; with `--state` it is explained as in §8.6, without it as an update.

So a dry run never promises a write the board would refuse; its first line says
`(validated by the board)`. `--no-preflight` skips both steps: no read, the PATCH as given.

## 9. Command reference

Flags are listed per command. `--json` always means "machine-readable on stdout".
`--profile <name>` works on every command (§4.1). `--org <org>` overrides the organisation on
`pr list`, `pr timeline --repo`, `build *`, `pool queue`, `wiki *`, `wi create` and the bare ids of
`wi add-link` / `relink` / `unlink`.

### 9.1 Configuration and identity

| Command | Purpose |
|---|---|
| `config` | With no flags, prints the effective config as JSON with the PAT masked, plus expiry status, configured profiles and the config file path. |
| `config --pat <t> --org <o> --project <p> --repo <r> --base-url <u> --pat-valid-to <YYYY-MM-DD> --pat-name "<n>" --pat-warn-days <d>` | Persists any subset to the config file. |
| `pat check` | Validates the PAT over the network via `connectionData` and reports the authenticated identity plus the recorded name, expiry and days left. An invalid PAT resolves to the *anonymous* identity and is reported as a failure. |
| `whoami [--profile <n>]` | Confirms auth and lists every project the PAT can see. Use it to discover project names. |

### 9.2 Escape hatch

| Command | Notes |
|---|---|
| `raw <METHOD> <path\|url> [<json>\|@<file>] [--content-type <t>] [--out <file>]` | Any endpoint not yet wrapped. A `path` is appended to the org base; a full `https://` URL is used as-is. `api-version=7.1` is added unless already present. Body is inline JSON or `@file`. Shares auth, retry and profile selection with every other command. Content-Type is `application/json`, except a work item create or update (`POST …/_apis/wit/workitems/$Type` or `%24Type`, `PATCH …/_apis/wit/workitems/<id>`), which goes as `application/json-patch+json` — the only type Azure accepts there; `--content-type <t>` overrides either. JSON and text responses are printed; a binary one (`image/*`, `application/octet-stream`, zip, pdf, or no content-type with non-UTF-8 bytes) exits **1** with nothing on stdout, suggesting `--out` or `wi download`. `--out <file>` saves the bytes untouched through the binary path `wi download` uses (same retries, 401/203, `api-version`) and prints path, size and content-type only. GET/HEAD/OPTIONS and the read-only POSTs of §6 run at once; any other method previews unless `--yes` (`--dry-run` wins; `--json` gives the preview as JSON). **Writes only with `--yes` when the method writes.** |

> From Git Bash (MSYS) a leading-slash path is rewritten to a Windows path before Node
> sees it. `raw` strips the Git root (`EXEPATH`) back off; when it cannot, it exits **1**
> before any request (nothing is sent) and names the fix. A full URL, a slash-less path,
> `MSYS_NO_PATHCONV=1` or PowerShell avoid the rewrite.

### 9.3 Repositories

| Command | Flags | Notes |
|---|---|---|
| `repo list` | `--project`, `--json` | **Sweeps the whole org only when no default project is configured.** It falls back to the configured project, so on a configured machine it silently lists one project and a repo elsewhere looks missing. Enumerate with `whoami`, then list per project. |
| `repo get <name\|url>` | `--project`, `--json` | Prints id, defaultBranch, size, disabled, remoteUrl, webUrl. Accepts a **name or a GUID**; a GUID needs no project. |
| `repo refs <name\|url>` | `--filter heads/<b>`, `--project`, `--json` | **Does a branch exist?** Read the count — an empty result is the answer. |
| `create-repo <name>` | `--project`, `--yes`, `--json` | Creates an empty repo. Without `--yes` previews the name, project and org (as `{"dryRun":true,…}` under `--json`); with `--json` the created repository is the only output. **Writes with `--yes`.** |

### 9.4 Pull requests

| Command | Flags | Notes |
|---|---|---|
| `pr get <url\|id>` | `--project`, `--repo`, `--full`, `--json` | Always prints the linked work items as `Work items: #1, #2` or `(none)` — a PR with no work item is a finding, so the line is never omitted. `--full` adds reviewer votes and thread counts. `--json` emits the raw payload with `workItems` merged in (and `threads` under `--full`). Given a `pullrequestcreate` URL it switches to branch-compare mode. |
| `pr list <repo-url>` | `--project`, `--repo`, `--status active\|completed\|abandoned\|all` (default `completed`), `--target <branch>`, `--top <n>` (50), `--since <YYYY-MM-DD>`, `--json` | `--since` filters client-side on closed-or-creation date. |
| `pr create <repo-url\|pullrequestcreate-url>` | `--title` (**required**), `--source`, `--target` (**required**), `--desc`, `--desc-file`, `--body-file`, `--work-items <ids>`, `--draft`, `--attach-images`, `--dry-run` | Branches may come from a `pullrequestcreate` URL instead of flags. `--work-items` is a comma list of numeric ids (anything else is refused before the call), linked as ArtifactLink; a link that fails exits 1 after the PR is created, naming the `wi link-pr … --yes` that finishes it. **`--target` has no default** — the repo's default branch is deliberately not used as a fallback, and it is not always `main`. Description is capped at **4000 characters**, validated before the call (with images, counting the urls with the largest PR id). A local image needs `--attach-images`: every file is checked before the create, uploaded to the new PR after it, and the description rewritten with the urls; an upload that fails exits 1 naming the `pr set-desc … --attach-images` that finishes it (uploaded files are reused). Before anything is created, the active PRs from the same source to the same target are listed: one found is named with its url and nothing is created (Azure allows one; there is no override), and a lookup that fails only warns on stderr. `--dry-run` prints what would be created after those checks, with the upload plan, or that the create would be refused. **Writes** (with `AZURE_CONNECTOR_REQUIRE_YES` on, only with `--yes`). |
| `pr diff <url\|id>` | `--project`, `--repo`, `--full` (alias `--content`), `--patch` (no-op; accepted by `pr diff` only, an unknown flag anywhere else) | Prints the changed-file list, then a unified diff per file. `--full` dumps each changed file's whole contents from the source branch instead. Line numbers in the diff are the right-hand ones `pr comment --line` expects. |
| `pr comments <url\|id>` | `--project`, `--repo`, `--json` | Lists active threads with author, date, file location and content. Source of `<threadId>`. `--json` emits `[{id, status, filePath, line, publishedDate, comments: [{id, parentCommentId, author, publishedDate, commentType, content}]}]`; `author` is the display name — the e-mail Azure returns is not copied. Deleted threads/comments are left out; system threads stay. |
| `pr comment <url\|id>` | `--body-file` (**required**), `--file`, `--line`, `--dry-run`, `--expect-head <sha>`, `--allow-duplicate`, `--no-validate`, `--attach-images`, `--batch <manifest>` | See §8.3–8.5. Markdown body. `--line` is a right-hand file line number. **Writes.** |
| `pr reply <url\|id> <threadId>` | `--body-file` (**required**), `--comment <n>` (parent, default 1), `--attach-images`, `--dry-run` | Replies inside an existing thread. Azure does not check that the thread is the PR's, so the command does: a thread missing from this PR's listing exits 1 before any upload or post. **Writes.** |
| `pr reply <url\|id> --batch <manifest>` | `--expect-head <sha>`, `--yes`, `--dry-run` | Several replies, all validated before the first post. See below. **Writes only with `--yes`.** |
| `pr edit-comment <url\|id> <threadId>` | `--body-file` (**required**), `--comment <n>` (default 1), `--append`, `--attach-images`, `--dry-run` | Edits in place. A thread missing from this PR's listing exits 1 before any write. Without `--append` the body **replaces** the comment. With `--append` the comment is read first (from that listing) and the body is added at its **end**, after one blank line; `--dry-run` prints the whole resulting text. Without `--comment` it is comment 1 either way. **Writes.** |
| `pr set-desc <url\|id> ["<text>"]` | `--body-file`, `--title`, `--target <branch>`, `--base-file <path>`, `--attach-images`, `--dry-run` | Replaces description and/or renames. Use it to resync a description after later commits change the implementation. Same 4000-character cap, counted **with** the image urls. `--target` retargets the PR (short name or `refs/heads/…`); a branch that does not exist in the PR's repo is refused before any write, `--dry-run` included. `--base-file` is the copy of the description you edited: if the live description differs from it (CRLF and trailing spaces aside), nothing is written and the first different line is named. A completed PR rejects the update (`TF401181`). **Writes.** |
| `pr attachments <url\|id>` | `--project`, `--repo`, `--json` | Index, name, date, author name, url. The author e-mail Azure returns is not printed, not even in `--json`. |
| `pr attach <url\|id> <file>` | `--name <n>`, `--yes`, `--json` | Uploads the file as a PR attachment and prints the url plus a ready `![name](url)` line. **Previews unless `--yes`.** See below. **Writes.** |
| `pr abandon <url\|id>` | `--yes`, `--project`, `--repo` | Soft close. Branches remain. Without `--yes` prints the title, branches and `status: active → abandoned`; a completed PR exits 1, an abandoned one is a no-op. The PR is read back after the write. **Writes with `--yes`.** |
| `pr complete <url\|id>` | `--strategy noFastForward\|squash\|rebase\|rebaseMerge`, `--delete-source-branch`, `--transition-work-items`, `--message-file`, `--bypass "<reason>"`, `--auto`, `--expect-head`, `--force`, `--yes` | Merges the PR, pinned to the previewed head. Without `--yes` prints votes, blocking policies not approved and the options. `--bypass` needs the branch permission; `--auto` arms auto-complete instead. Work items are **not** transitioned unless asked. Completion options over **4000** chars (JSON-encoded) are refused by Azure: the preview prints the length, a default message that does not fit drops the description (title + work items), a `--message-file` that does not fit is refused. **Writes only with `--yes`.** |
| `pr vote <url\|id> <vote>` | `--expect-head <sha>`, `--yes`, `--project`, `--repo` | `<vote>` is `10`/`approve`, `5`/`approve-with-suggestions`, `0`/`reset`, `-5`/`wait-for-author`, `-10`/`reject`; anything else exits 1. Sets the vote of the PAT's identity (`pat check` shows it), adding it as reviewer if needed. Without `--yes` prints the current and new vote. Refuses an inactive PR and a head that moved past `--expect-head`. The same vote again is a no-op. After the write the PR is read back; a vote Azure did not keep exits 1. **Writes only with `--yes`.** |
| `pr delete-thread <url\|id> <threadId>` | `--comment <n>` (default 1), `--yes`, `--project`, `--repo` | Deletes one of **your own** comments, then closes the thread. Without `--yes` prints the thread, the comment (first 300 characters), how many other comments stay, and the status change. Refuses, before writing: a thread missing from this PR's listing, a deleted or missing comment, and a comment whose author is not the PAT's identity (another person's finding is resolved with `close-thread` or `thread-status`, not deleted). A failed delete exits 1 and the thread is **not** closed; the close is read back. **Writes only with `--yes`.** |
| `pr close-thread <url\|id> <threadId>` | `--yes`, `--project`, `--repo` | Same as `pr thread-status <url> <threadId> closed`: previews `status: … → closed` without `--yes`, an already-closed thread is a no-op, a thread missing from this PR's listing exits 1 with nothing written, and the thread is read back after the write. **Writes with `--yes`.** |
| `pr thread-status <url\|id> <threadId> <status>` | `--yes`, `--project`, `--repo` | `<status>` is `active`, `fixed`, `wontFix`, `closed`, `byDesign` or `pending` (any case); anything else exits 1 before any request. Without `--yes` prints the thread, its current and new status. Refuses, before writing, a thread that is not in this PR's thread listing — Azure would apply the PATCH to the PR that owns it. The same status again is a no-op. After the write the thread is read back; a status Azure did not keep exits 1. Use it instead of `raw PATCH .../threads/{id}`, which has neither check. **Writes only with `--yes`.** |
| `pr link <url\|id>` | `--wi <id>`, `--no-wi` | Prints the canonical reference line, with the **project resolved from the PR's own repository object** rather than assumed. Read-only. |
| `pr timeline <url\|id>` | `--json` | created → published → every vote → completed, with day deltas. |
| `pr timeline --repo <r>` | `--project` (**required** unless a default project is configured), `--status` (default `all`), `--top <n>` (50), `--json` | Review health across a repo. |

#### `pr comment --batch <manifest.json>`

Validates **every** anchor, the head, and duplicates before posting **anything**. Together
with `--expect-head` this gives the property a shell loop cannot: either the whole review
lands against the head that was reviewed, or nothing does.

Manifest — an array, or an object carrying an expected head:

```json
{
  "expectHead": "b31b63dc89",
  "comments": [
    { "file": "/src/Service.cs", "line": 42, "bodyFile": "findings/01-null-deref.md" },
    { "bodyFile": "findings/00-summary.md" }
  ]
}
```

- `bodyFile` is **required** per item and resolves relative to the manifest's own
  directory (absolute paths also work). Rich text stays out of the shell, as everywhere else.
- Omit `file`/`line` for a PR-level comment.
- `--expect-head` on the command line overrides `expectHead` in the manifest.
- Validation failure: exit **1**, every problem listed, nothing posted.
- Post failure *after* validation: exit **1**, and the already-posted thread ids are
  printed. **Do not re-run the whole batch** — you would duplicate them.
- `--dry-run` prints what would be posted and where.

#### `pr reply --batch <manifest.json>`

Answers several existing threads in one command, with the contract of `pr comment --batch`:
**every** item is validated, and the head checked, before the first reply is posted. **It writes
only with `--yes`**; without it (or with `--dry-run`) it runs every check, prints the preview and
exits 0. Replies
sent one at a time cross with a push by the author; with `--expect-head` they are all held back
instead.

```json
{
  "expectHead": "b31b63dc89",
  "replies": [
    { "thread": 1201, "bodyFile": "replies/01-fixed.md", "status": "fixed" },
    { "thread": 1202, "bodyFile": "replies/02-by-design.md", "status": "byDesign", "comment": 2 },
    { "thread": 1203, "bodyFile": "replies/03-question.md" }
  ]
}
```

- `thread` and `bodyFile` are **required** per item. `bodyFile` resolves relative to the
  manifest's directory. `comment` is the parent comment (default `1`). `status` is optional,
  same values as `pr thread-status`, set **after** the reply and read back; a thread already in
  that status is left alone.
- Validation: each thread is in **this PR's** thread listing and not deleted, the parent comment
  exists in it, the body file exists, is not empty and points at no local image, the status is
  valid. Any failure: exit **1**, every problem listed, nothing posted.
- `--expect-head` on the command line overrides `expectHead` in the manifest. A moved head:
  exit **1**, nothing posted. A malformed sha is refused before any request.
- A positional `<threadId>`, `--body-file`, `--comment` or `--attach-images` next to `--batch`
  is refused rather than ignored.
- Post failure *after* validation: exit **1**, and the replies already posted are printed (with
  the status, when it was set). A status that failed after its reply landed is reported as
  such. **Do not re-run the whole batch.**
- The preview (no `--yes`, or `--dry-run`) prints each reply, its thread location and the status change.

#### Azure's vote scale

Not ordered the way you would guess, and `0` is not neutral:

| Code | Meaning |
|---:|---|
| `10` | approved |
| `5` | approved with suggestions |
| `0` | **no vote** — a reviewer who *cleared* their vote |
| `-5` | waiting for author |
| `-10` | rejected |

A `0` appears in the event list but never counts as the first review and never rescues a
PR from the no-vote tally. Votes are reconstructed from **system** comments, so a human
comment reading "Bob voted 10" is correctly ignored.

### 9.5 Work items

| Command | Flags | Notes |
|---|---|---|
| `wi get <url\|id>` | `--project`, `--json` | Id, type, state, title, assignee, area, iteration, priority, description, acceptance criteria, tags. |
| `wi search [<title-term>]` | `--project` (**required**), `--type`, `--state`, `--wiql "<q>"`, `--title-contains`, `--fields a,b,c`, `--json` | The **positional is the title term**, not the project. WIQL returns only ids, so results are hydrated in batches of **200** — the 200-item batch limit is never hit. `--wiql` overrides the built filters. Default fields: id, title, state, type. |
| `wi layout <url\|id>` | `--type <wit>`, `--project` | Maps form **label → field reference name**, including fields that are empty, with `[page › group]` and **HIDDEN** marked. Reads the form of the item's own project (Area path root; an explicit `--project` wins) and prints that project, its process and the item URL. This is the reliable way to discover custom field names. |
| `wi fields <url\|id>` | `--all`, `--filter <substr>`, `--project` | Reference name = value, HTML stripped, values truncated at 120 chars unless `--all`. **Empty fields are not returned by the API** — use `wi layout` or `wi missing`. |
| `wi field <url\|id> <fieldRef>` | `--project` | One field's raw value, for an edit round-trip. |
| `wi set-field <url\|id> <fieldRef> ["<value>"]` | `--body-file`, `--from-markdown`, `--attach-images` (local `<img>` uploaded, linked and referenced by url; same-name identical file reused; refused without the flag), `--allow-empty`, `--allow-hidden`, `--verify`, `--against <file>`, `--force`, `--dry-run` | Inline scalar or file body. See §8.1–8.2 and §8.9 (the field must be shown on the item's form). `--allow-empty` is required to clear a field. **Writes.** |
| `wi missing <url\|id>` | `--all`, `--type`, `--json` | Form layout joined to current values, so "which fields are unanswered?" is answerable at all. Reports `empty`, `placeholder` and `filled` separately — a lone `.`, `-` or `n/a` reads as filled everywhere else but says nothing. Defaults to custom long-form controls; `--all` covers every control on the form. |
| `wi comments <url\|id>` | `--ids`, `--raw`, `--project` | Default view is rendered with `[1]`/`[2]` display indices. `--ids` lists the **real comment ids** needed to edit. `--raw` dumps the source HTML so an edit can be minimal. |
| `wi comment <url\|id>` | `--body-file` (**required**), `--html` \| `--markdown`, `--attach-images`, `--mention <list>`, `--field <ref>`, `--as-comment` (alias `--force`), `--dry-run`, `--project` | Body format: §7.1. See §7.3. `--field <ref>` runs every check of `wi set-field` (form placement with `--allow-hidden`, `--verify`/`--against`, generated blocks, personal data, render guard; `--force` overrides) and honours `--dry-run`. `--dry-run` on a comment runs every check, holds the converted body to the cap and plans pictures without uploading. `--mention creator,assignee,<email or name>` opens the body with real mention anchors (the ones that notify); each entry must resolve to exactly one active identity before anything is posted, and the comment is read back (a dropped anchor exits 1); refused with `--field`. `--attach-images`: each local picture (HTML `<img src>` or Markdown `![]()`) is attached to the item and the `src` points at it (same checks and same-bytes reuse as `wi set-field --attach-images`; a Markdown body is then sent as HTML; not with `--field`). Without it a Markdown local image (`![alt](./shot.png)`, relative to the body file) is inlined as base64 and an HTML one is refused, and a body over **65,536** characters of HTML is refused — Azure would silently drop the excess. If Azure answers an error **after** storing the comment, the error names the stored id and says not to retry. The project comes from the item's Area path unless `--project` is passed. **Writes, exit 2 on the gate.** |
| `wi edit-comment <url\|id> <commentId>` | `--body-file` (**required**), `--html` \| `--markdown`, `--attach-images`, `--mention <list>`, `--dry-run`, `--project` | Get the id from `wi comments --ids`. Same body format (§7.1), escaped-tag read-back, image inlining, length cap, stored-anyway check, `--mention`, `--dry-run` and Area-path project as `wi comment` (an edit that adds a mention may not notify). **Writes.** |
| `wi delete-comment <url\|id> <commentId>` | `--yes`, `--project` | Deletes one of **your own** comments: without `--yes` prints its author, date and text (first 300 characters); a missing or already-deleted comment, or one another identity wrote, exits 1 with nothing written. Azure soft-deletes it and clears its text. Project from the Area path, as above. **Writes with `--yes`.** |
| `wi set-state <url\|id> "<state>"` | `--field <Ref>=<value>` (repeatable), `--no-preflight`, `--dry-run`, `--type`, `--force` | See §8.6. Each `--field` value goes through the render guard (`--force` overrides). **Writes.** |
| `wi set-estimate <url\|id> <hours>` | `--no-preflight`, `--dry-run` | Writes `OriginalEstimate` **and** `RemainingWork` (the latter left out when the type has none; a type without `OriginalEstimate` is refused, §8.10). **Never touches `CompletedWork`**, despite the name. This is the *opening* move. `--dry-run` previews and writes nothing. **Writes.** |
| `wi complete <url\|id> --hours <n>` | `--state "<state>"`, `--assignee <email>`, `--no-preflight`, `--dry-run` | The closing move: `CompletedWork = n`, `RemainingWork = 0`, or `RemainingWork` left empty when the preflight shows the board rejects any value there (`TF401320 … InvalidNotEmpty`, e.g. a `Done` that keeps it empty). A board that gates `Done` on `CompletedWork` rejects the transition until this runs. **The state changes only with `--state`**; without it the hours are recorded and the task stays where it was (stderr says so). The hours guard of §8.10 runs with or without `--state`: a type without `CompletedWork` is refused naming the child-Task route, a type without `RemainingWork` gets `CompletedWork` only, and the PATCH is validated first (nothing written on a rejection). With `--state`, the hours, `--assignee` and the state go in **one** PATCH, validated like `set-state` (a rejection about an empty Assigned To names `--assignee`). Pass `--hours 0` when the task closed without delivery — the record should not claim work that did not happen. **Writes.** |
| `wi create --project <p> --type "<type>" --title "<t>"` | `--body-file` (+ `--from-markdown`), `--desc`, `--body-field <Ref>`, `--field <Ref>=<value>` (repeatable), `--area`, `--iteration`, `--assignee <email>`, `--activity <name>`, `--parent <id>`, `--allow-same-level`, `--team <t>`, `--org`, `--no-validate`, `--no-preflight`, `--force`, `--yes` | Creates a work item of **any** type (Product Backlog Item, Bug, Feature, …); the body goes to `System.Description`, or to `--body-field`. `--field` sets any other field (cut at the first `=`; a field with its own flag is refused). Prints the resolved plan — every field of the patch — and exits unless `--yes`. Before the preview, §8.8 runs: render and personal-data checks, picklist check, and Azure's rules with `validateOnly`; a required field missing exits **1** naming each field, its accepted values and the `--field` that adds it (same output when the create itself returns `TF401320`). `--parent` links it as a child, after the hierarchy guard of §8.7 (preview included). **Writes only with `--yes`.** |
| `wi create-task <parent-url\|id> "<title>"` | `--estimate <h>`, `--desc`, `--assignee <email>`, `--unassigned`, `--area "<path>"`, `--iteration "<path>"`, `--activity <name>`, `--field <Ref>=<value>` (repeatable), `--allow-same-level`, `--team <t>`, `--yes` | Creates a `Task` as a child, in the **parent's project** (also for a bare id; `create-tasks` too); a parent on the Task level (another Task type) is refused by the hierarchy guard. **Inherits the parent's Area Path, Iteration Path and Assignee** unless overridden (`--area`, `--iteration`, `--assignee`); `--unassigned` leaves nobody on it. `--activity` defaults to `Development` because some processes make Activity required, and a Task created without it fails with `TF401320`. **Previews unless `--yes`.** |
| `wi create-tasks <parent-url\|id> --plan <file.json>` | `--assignee <email>`, `--unassigned`, `--area "<path>"`, `--iteration "<path>"`, `--activity <name>`, `--field <Ref>=<value>` (repeatable; every Task), `--yes` | Every Task of a plan file under one parent, in order. Plan = list of `{ title\|titulo, hours\|horas, desc, activity, assignee }`, or an object keyed by parent id (one file for a whole Feature). The whole plan is validated before the first create; stops at the first failure and lists what was already created. **Previews unless `--yes`.** |
| `wi add-link <wi-url\|id> <target-url\|id>` | `--type related\|parent\|child\|predecessor\|successor\|duplicate\|duplicate-of`, `--comment "<t>"`, `--allow-same-level`, `--team <t>`, `--yes` | Adds a work item → work item link (default `related`). An identical link is reported and left alone; a second parent is refused; `parent`/`child` runs the hierarchy guard. **Previews unless `--yes`.** |
| `wi relink <wi-url\|id> <target-url\|id> --to <type>` | `--type <current>`, `--comment "<t>"`, `--allow-same-level`, `--team <t>`, `--yes` | Turns **one** existing link to the target into another type (e.g. `parent` → `related`) in one PATCH: `test /rev` + `remove` + `add`, so an item edited since it was read changes nothing. `--type` picks the current link when there are several to that target (otherwise refused, listing them). Already of the new type: a no-op. A second parent and a same-level hierarchy are refused. **Previews unless `--yes`.** |
| `wi unlink <wi-url\|id> <target-url\|id>` | `--type <current>`, `--yes` | Removes **one** link to the target, same pinned PATCH and `--type` rule as `relink`. Only work item links: PR, commit, attachment and hyperlink relations are never touched. **Previews unless `--yes`.** |
| `wi link-pr <wi-url\|id> <pr-url\|id>` | — | Adds the ArtifactLink relation. Resolves the PR's project/repo ids automatically; works across projects in one org. Without `--yes` prints the item and PR titles; a PR already linked is a no-op. **Writes with `--yes`.** |
| `wi link <url\|id>` | `--no-type` | Prints the canonical reference line, with the project taken from the **root segment of the Area path** — which is always the project name. Warns on stderr when that disagrees with a passed `--project`. Read-only. |
| `wi attachments <url\|id>` | — | Index, name, comment, download URL. |
| `wi attach <url\|id> <file>` | `--yes`, `--name <n>`, `--comment "<t>"`, `--allow-duplicate`, `--json` | Uploads the bytes, then links them as an `AttachedFile` relation. **Previews unless `--yes`.** The project is read from the item's Area path, not from `--project`/config — see below. **Writes.** |
| `wi detach <url\|id> <index\|name>` | `--yes`, `--json` | Removes one `AttachedFile` relation, chosen by the 1-based index of `wi attachments` or an exact name. **Previews unless `--yes`.** The selector is required; a name held by two attachments is refused. The file stays in the item's history and at its url — see below. **Writes.** |
| `wi download <url\|id> [<index\|name>]` | `--out <dir>` | 1-based index or exact file name. The selector may be omitted when there is exactly one attachment. Writes a local file. |
| `wi updates <url\|id>` (alias `history`) | `--field <ref>` (default `System.State`), `--all-fields`, `--time-in-state`, `--entered "<v>"`, `--ids <a,b,c\|@file>`, `--project`, `--json` | See below. |
| `wi relations <url\|id>` | `--type <kinds>`, `--ids <a,b,c\|@file>`, `--project`, `--no-resolve`, `--json` | See below. |

#### `pr attach` and `--attach-images` — pictures in a PR

A PR attachment is **addressed by its file name** (`…/pullRequests/{id}/attachments/{fileName}`):
there is no blob id, and nothing collects an upload no comment uses. Each rule below
follows from that.

```bash
pr attach <pr> ./shot.png                 # preview, exit 0
pr attach <pr> ./shot.png --yes           # upload; prints url + ![shot.png](url)
pr reply <pr> <thread> --body-file r.md --attach-images            # r.md has ![print](./shot.png)
pr set-desc <pr> --body-file d.md --attach-images --dry-run        # shows the final text, uploads nothing
```

- **Same name, same bytes: reused; same name, other bytes: refused.** The SHA-1 of the file
  is compared with the `contentHash` Azure lists. Re-running after a failure never uploads
  a second copy, and a new picture can never replace one that existing comments show.
  Whether Azure itself would reject or overwrite a taken name was not measured.
- **The url is the GUID form Azure returns, and is used as is.** It is what the PR UI writes
  when you paste a screenshot, and it renders. This is the **opposite** of `wi attach`,
  whose GUID url a comment rejects: do not "fix" one by analogy with the other.
- **Names are cleaned** (accents dropped, spaces and parentheses become `-`): either one
  raw in the url ends the markdown link. The file's own name is cleaned quietly; an explicit
  `--name` that would break a link is refused with the suggestion.
- **Executables and scripts are refused** (`.exe`, `.ps1`, `.js`, …): anyone who reads the
  repo can download a PR attachment. `--attach-images` takes only png, jpg, gif, webp, bmp.
- **60 MB** is a client guard borrowed from work items; Azure documents no PR limit.
- **The preview carries a privacy note**: a screenshot of HML/PROD often shows a
  customer's name or CPF, and a PR attachment stays after the PR is completed.

`--attach-images` on `pr create`, `comment`, `reply`, `edit-comment` and `set-desc` finds
`![alt](<local path>)` in the body (relative to the body file; spaces, `<…>`, `%20` and a
title are understood; urls and code blocks are left alone), checks **every** file before
the first upload, uploads each distinct file once and posts the body with the urls.
**Without the flag a body with a local image is refused**: posted as is, it would carry a
link Azure cannot follow, silently. `pr create` checks the files before the create and
uploads them after it (the PR must exist first); if that step fails, the PR is there and
`pr set-desc <id> --body-file <path> --attach-images` finishes it. `pr comment --batch` refuses
local images (a batch is all-or-nothing). If the post fails after the uploads, the images stay
on the PR and the same command can be re-run.

#### `wi attach` — putting a file on the item

Two API calls, and **the first one alone is not an attachment**: the upload returns a
blob `{ id, url }` that nothing references yet, and Azure garbage-collects it. The
`AttachedFile` relation in the second call is what makes it appear on the item.

```bash
wi attach 66360 ./report.pdf                                    # preview, exit 0
wi attach 66360 ./report.pdf --comment "Analysis 2026-09-17" --yes
```

Three things this command decides for you, each because the obvious alternative fails
quietly:

- **The project comes from the item's Area path**, not from `--project` or the configured
  default. A bare id would otherwise inherit whatever `config --project` was last set to;
  the blob then uploads under one project while the item lives in another. The preview's
  `projectSource` field says which source won.
- **A duplicate name is refused** (`--allow-duplicate` to override). Azure keeps both
  copies without complaint, and `wi download <name>` then resolves to whichever appears
  first in the relations array — a silently wrong file.
- **A 0-byte file is refused.** Azure stores it happily; the item shows an attachment
  that downloads as nothing.

Two Azure DevOps Services limits are enforced client-side, because neither is raisable
and hitting either costs the whole upload first: **60 MB per attachment** and **100
attachments per item**. Do not read the 130 MB in the REST reference as the cap — that is
the *chunked-upload threshold*, reachable only on an on-prem Server whose limit was
raised (its default is 4 MB).

One knock-on: `name` is a global flag, so the strict-flag check accepts
`wi download <id> --name "x.pdf"`. `cmdWiDownload` refuses it explicitly — left
accepted-and-ignored, the selector would be `undefined` and a single-attachment item
would quietly download the wrong file and exit 0.

Transport note: `lib/api.js` `request()` sends a **Buffer body as raw bytes** and anything
else as JSON. That branch is load-bearing — `JSON.stringify(buffer)` produces
`{"type":"Buffer","data":[...]}`, which Azure accepts with a `200` and stores as a
corrupt attachment. `test/connector.test.js` pins it against a loopback server.

#### `wi detach` — taking a file off the item

```bash
wi detach 66360 "report.html"          # preview, exit 0
wi detach 66360 3 --yes                # by the index wi attachments prints
```

One PATCH, two operations: `test /rev` with the revision the item was read at, then
`remove /relations/{n}`. Relations are removed **by position**, and the position is in
`item.relations` — not the attachment index, which differs as soon as the item has any
other link. A link added or removed between the read and the write shifts the array; the
`test` makes Azure reject the whole patch instead of removing a neighbour. The same test
makes a retried PATCH safe: the replay fails rather than removing the next relation down.
A rejected patch removes nothing, and the error says so.

What it decides for you:

- **The selector is required**, even when the item has exactly one attachment. `wi
  download` defaults to a lone attachment; a removal names its target.
- **A name held by two attachments is refused** (reachable through `wi attach
  --allow-duplicate`), with the indexes to pick from.
- **`--name` is refused**, for the reason `wi download` refuses it.
- **A field that shows the attachment is reported** on stderr — an `<img>` pasted into
  the description, say — because the picture there may stop showing. Comments are not
  scanned.
- **The write goes to the org-level endpoint**, so a stale `--project`/config default
  cannot address another project.

Only the link goes. The file stays in the item's history and is still served at its url
(verified 2026-10-21), so this is not a way to retract something published by mistake.

#### `wi updates` — how an item moved

A work item carries only its *current* state. Cycle time, bounce-backs, when it reached
QA, whether it arrived before the sprint closed — all of it comes from the revision feed,
and there is no other source.

Two traps in the raw feed, both handled here:

- a revision that rewrites a field with the **same value** is not a transition (counting
  those inflates every total)
- Azure stamps the newest revision with a **year-9999** date meaning "still current",
  reported here as no date rather than making every open item look 8000 years old

Modes: default transition list · `--all-fields` (every changed field per revision, for
finding which field carries the signal) · `--time-in-state` (spans in days, the final one
open and measured against now) · `--entered "<v>"` (first and last time it took that
value) · `--ids` bulk, emitting TSV `id · at · from · to · by`.

> **Always pass `--project`.** The org-level updates endpoint can return a **truncated
> history** for an item that moved between projects.

#### `wi relations` — the ticket → code bridge

Lists relations with `vstfs:///` artifact URLs **decoded**, so linked PRs, commits and
branches come back as usable ids rather than opaque URIs. From here `pr get` / `pr diff`
take over.

Kinds: `pr`, `commit`, `branch`, `build`, `parent`, `child`, `related`, `duplicate`,
`duplicate-of`, `successor`, `predecessor`, `attachment`, `hyperlink`. An unknown `rel`
passes through verbatim rather than being dropped. `--type` takes a comma list.

An artifact link carries the repository **GUID**; it is resolved to `project/repo` with
one lookup per distinct GUID, cached in `~/.azure-connector-repos.json`. `--no-resolve`
skips that and shows raw GUIDs.

Bulk `--ids` uses `workitemsbatch` with `$expand=relations`, 200 ids per call. Ids missing
from the response — deleted, or living in another project — are reported on stderr, never
silently dropped.

### 9.6 Iterations

| Command | Flags | Notes |
|---|---|---|
| `sprints <project>` (alias `iterations`) | `--team <t>`, `--filter <pattern>`, `--depth <n>` (4), `--current`, `--json` | **Sprint dates live here and nowhere else** — a work item carries only its `IterationPath` string, so any "was this delivered inside the sprint?" question needs this command for the window. Paths print backslash-separated exactly as `System.IterationPath` stores them, so a row pastes straight into a WIQL `UNDER` clause. `--team` switches to a team's subscribed list instead of the project tree. An undated node is normal: folders group sprints and print as `(undated)`. |

> `--filter` tries regex first and falls back to a literal substring. That matters because
> a pasted path like `Contoso\2026\Sprint 1` is *valid* regex that silently matches
> nothing (`\2` is a backreference, `\S` is non-whitespace). The fallback is what makes
> pasting a path work.

### 9.7 Pipelines

| Command | Flags | Notes |
|---|---|---|
| `build list` | `--project` (**required**), `--branch`, `--definition <id\|name>`, `--repo`, `--top <n>` (10), `--json` | Newest first. The Build API has no repo filter, so `--repo` narrows client-side by repository name. |
| `build last` | same | The most recent match, in full, including its variables. |
| `build rerun [<buildId>]` | `--project` (**required**), `--branch`, `--definition`, `--repo`, `--yes`, `--wait`, `--timeout <min>` | Re-queues with the **same config**: replays the source build's `parameters` and `templateParameters` verbatim, except a template parameter left blank (`''`), which Azure refuses on a queue and is left out so the pipeline default applies. A pipeline without variables simply re-queues with none. Without a `<buildId>` it resolves the latest build matching the filters, so the new run picks up the branch's current HEAD. `--branch` re-runs the same config on another ref. `--wait` follows the new build like `build wait`. **Previews unless `--yes`.** |
| `build queue` | `--project` (**required**), `--definition <id\|name>` (**required**), `--branch` (**required**), `--yes`, `--wait`, `--timeout <min>` | Queues a **fresh** run of the pipeline on the branch with the pipeline's own defaults (the "Run pipeline" button). Needs no earlier build on that branch, which `build rerun` does. `--wait` follows it like `build wait`. **Previews unless `--yes`.** |
| `build wait <buildId>` | `--project` (**required**), `--timeout <min>` (60) | Polls every 20 s until the build is `completed`; state changes go to stderr, the final summary to stdout. **Exit 0 only when the result is `succeeded`**; failed, partiallySucceeded, canceled or the timeout exit 1. |
| `build cancel <buildId>[,<buildId>...]` | `--project` (**required**), `--stages`, `--yes` | Ids separated by commas or spaces, duplicates dropped. Asks Azure to cancel each build (`status: cancelling`); a build already `completed` is left alone. `--stages` also cancels every stage of the timeline that is not `completed`, through the stages API, **even on a completed build**: a stage or job with a custom `condition:` that has no status function (`succeeded()`, `not(canceled())`, `always()`…) is not cancelled with its build, and the jobs it already put in the pool queue keep being handed to agents. A non-numeric id is refused before any request. Any failed request = exit 1. **Previews unless `--yes`.** |
| `pool queue` | `--pool <id\|name>` (`Azure Pipelines`), `--builds <id,id>`, `--json` | Read-only. Jobs running (agent, since when) and the queue in the order the pool hands jobs out (queue time, compared as instants), with position, pipeline and owning build. The owning build is read through the job's project id (`scopeId`), so no `--project` is needed. A job whose build is already `completed` or `cancelling` is flagged **ghost**: stop it with `build cancel <ids> --stages --yes`. `--builds` marks where your builds sit. |

`--branch` accepts a short name (`features/x`) or a full ref (`refs/heads/features/x`).

### 9.8 Wiki

| Command | Flags |
|---|---|
| `wiki list` | `--project` (**required**), `--org` |
| `wiki pages` | `--project`, `--wiki <idOrName>` (both **required**), `--org` |
| `wiki get` | `--project`, `--wiki`, `--page <path>` (all **required**), `--org` — prints the page as Markdown |

> In Git Bash a `--page "/A/B"` value is rewritten into a Windows path before Node sees it.
> `wiki get` recovers it from the Git root, or exits **1** before the request; exporting
> `MSYS_NO_PATHCONV=1` avoids the rewrite.

---

## 10. Using the libraries directly

`index.js` is a thin CLI over `lib/`. Requiring a module reuses the transport, the retry
policy and the resolved PAT, so a secret never reaches a command line. Useful when the CLI
is one-at-a-time and you need fan-out.

```js
const { loadConfig } = require('<path>/lib/config.js');
const { request } = require('<path>/lib/api.js');
const wi = require('<path>/lib/workitem.js');

const config = loadConfig();
await wi.setField({ config, org: config.org, project: 'Platform', id: 1234,
                    field: 'Custom.RootCause', value: '<p>…</p>' });
```

| Module | Responsibility |
|---|---|
| `lib/config.js` | Config load/save, profile resolution, PAT expiry, `parseUrl`. |
| `lib/api.js` | HTTP transport, retry/backoff, `validatePat`. No dependencies. |
| `lib/pr.js` | PR operations, plus the pure review-timeline and vote helpers. |
| `lib/workitem.js` | Work item operations, the Markdown converter, the render guard, revision-history and relation helpers. |
| `lib/iteration.js` | Iteration tree/team iterations and their date windows. |
| `lib/repo.js` | Repository metadata and refs. |
| `lib/build.js` | Pipeline list/get/queue/wait/cancel (stages included) and the generic variable replay. |
| `lib/pool.js` | Agent pool lookup, job requests and the queue summary behind `pool queue`. |
| `lib/relations.js` | Work item → work item links (`add-link`, `relink`, `unlink`). |
| `lib/hierarchy.js` | The same-level hierarchy guard (§8.7). |
| `lib/tasks.js` | Task fields, plan parsing and the `wi complete` PATCH. Pure. |
| `lib/mentions.js` | `--mention` parsing, the mention anchor and its read-back. |
| `lib/links.js` | Canonical URLs and reference lines. Pure. |
| `lib/verify.js` | Fact-loss, forbidden-markup, generated-block and personal-data checks. Pure. |
| `lib/format.js` | Terminal rendering, `stripHtml`, unified-diff computation. |

**The guards are in the library, not the CLI.** `setField()` runs the render guard, and
`attachFile()` runs `checkAttachment()` for the intrinsic cases (empty file, over the size
limit, no name), so a script gets both for free. The duplicate-*attachment*-name check
needs the item's current relations and stays with the caller that already fetched them.
`--verify`, `--expect-head` and duplicate *thread* detection are CLI-level;
a script that needs them should call `verify.verifyFieldWrite()`, `pr.checkExpectedHead()`
and `pr.threadsAnchoredAt()` itself — all three are pure.

Anything time-dependent takes `now` as an **argument** rather than reading the clock. That
is what keeps the test suite deterministic and lets an old measurement be recomputed to the
same numbers.

---

## 11. Operating rules for an autonomous caller

1. **Check §6 before every call.** Some writes need `--yes`; the others write unless you pass
   `--dry-run`, and §6 lists which is which. To make every write wait for `--yes`, set
   `AZURE_CONNECTOR_REQUIRE_YES=1` and pass `--yes` only when you mean to write.
2. **Read the exit code, not the presence of stderr output.** Warnings, retries and notes
   all go to stderr on success.
3. **Treat exit 2 as a question, not a failure.** Re-issue with `--field <ref>` or
   `--as-comment`.
4. **Never work around a guard by reflex.** `--force`, `--allow-duplicate`,
   `--no-validate`, `--no-preflight` and `--no-strict-flags` each disable a check that
   exists because its failure is silent. Use one only when you can say what you verified
   instead.
5. **Rich text goes in a file.** The only inline exceptions are a PR description and a
   short scalar field value.
6. **Discover field names, never guess them.** `wi layout` first; the form label is not
   the reference name, and empty fields do not appear in `wi get`. The form that counts is
   the one of the item's own project: a field shown in one process can be hidden in another.
7. **Pass `--project` explicitly** on `wi updates`, `wi search`, `sprints` and the bulk
   modes. A wrong or missing project reads as "does not exist".
8. **Reference artifacts as `#id` and `!id`** in any prose body — Azure auto-links its own
   artifacts and the reference form stays valid. A full URL is warranted only for something
   outside Azure DevOps, or across orgs. Note that `--work-items` creates the hard
   ArtifactLink relation while `#id` in prose is a separate textual reference; you usually
   want both. In a **work item** body `!id` does *not* auto-link — use an explicit `<a>`.
9. **Re-read a diff before posting against it.** Capture the head sha and pass
   `--expect-head`; anchors from a stale diff still validate.
10. **Measure processes, not people.** `pr timeline`, `wi updates` and commit counts are
    sound for finding a broken *process* — no reviewers, work arriving after the sprint
    closed, a state nobody uses — and unsound as a measure of an individual. If a number
    here is about to be attached to a person's name, stop.

---

## 12. Tests

```bash
npm test      # or: node --test
```

527 tests, Node's built-in `node:test`. **No Azure, no PAT.** Every test is pure except
two kinds. The transport, comment (body format, HTML, images), `wi detach`, `pr attach`, `pr vote`, `pr set-desc`, PR thread,
hierarchy/relink, form-placement, `raw` binary, `wi create --field` and hours-guard tests drive the lib or the CLI
against a throwaway `127.0.0.1` server on an ephemeral port — the only way to assert that a
binary body leaves as bytes, that an error Azure returns *after* storing a comment is reported
as stored, and that a vote is read back after the write. The `wi create` tests spawn the CLI in
dry-run with a non-existent config file and a closed base url, so they can never read a real
config or reach a real org.

| File | Covers |
|---|---|
| `test/connector.test.js` | `parseArgs`, `normalizeAzureRepoPath` and `demangleMsysArg` (MSYS de-mangling of `--file`, `raw` paths and `--page`), `parseUrl`, `buildThreadBody` anchors, both Markdown profiles (including nested lists), the render guard, comment image inlining and the 65,536-character cap, the stored-anyway check on `addComment`/`editComment`, `wi create` dry-run, `loadConfig` profile resolution, the `build` helpers, the `wi attach` guards (`attachmentUploadUrl`, `attachmentRelation`, `checkAttachment`), the `wi detach` selection and patch (`findAttachmentRelation`, `fieldsReferencingAttachment`, `detachOps`, and `detachAttachment` against a loopback server), and the binary/JSON body split in `request()`. |
| `test/wi-create-field.test.js` | `wi create --field / --body-field` and `create-task --field`: the parser (repetition, `=` in the value, bad refs, duplicates), the picklist match, the structured `TF401320` parse from a fixture shaped like Azure's `RuleValidationException` (`test/fixtures/tf401320-create.json`, generic field names) and its scrape fallback, and the CLI end to end against a fake Azure: full preview with nothing written, a missing required field named in the preview, a value outside the picklist refused before the rules run, a field the type lacks, `--yes` writing one POST with the list spelling, the same explanation on a refused create, the personal-data check, and the single-`--field` commands refusing a list. |
| `test/wi-hours-preflight.test.js` | The hours guard of `wi complete` and `wi set-estimate` (§8.10): `checkHoursFields`, and the CLI against a fake Azure — a type without `CompletedWork`/`OriginalEstimate` refused with the child-Task route and no PATCH (dry run included), a type without `RemainingWork` getting the other field only, a normal type preflighted without `--state` and sending the hours PATCH, a rule rejection without `--state`, an unreadable field listing, and `--no-preflight` reading nothing. |
| `test/analytics.test.js` | The measurement helpers behind `wi updates`, `wi relations`, `sprints`, `pr timeline` and `repo`. |
| `test/pr-attach.test.js` | `pr attach` and `--attach-images`: name cleaning, the reuse/refuse rule by SHA-1, url forms, error explanations, local-image detection (spaces, `<…>`, `%20`, titles, code left alone), `noRetryStatus` in `request()`, the recovered-after-error upload, and the CLI end to end against a fake Azure on an ephemeral port (preview, upload, re-run, clash, refused names, wrong project, no author e-mail, the 4000-char cap counted with urls), and `pr create --attach-images` (refused without the flag, files checked before any request, dry-run plan, cap before the create, one upload per file, an upload failure naming the `pr set-desc` that finishes it). |
| `test/guardrails.test.js` | Duplicate detection, head-movement detection, project-from-Area-path, the canonical link lines, and the field-write verifier: the 8192-character history-cut signature, the configured generated-block markers and where they are loaded from, and personal-data-shaped text reported by kind and count. |
| `test/hierarchy.test.js` | The same-level hierarchy guard (levels from the backlog configuration, `bugsBehavior` on/off, `--team`, `--allow-same-level` without reads), `wi relink`/`wi unlink` (link picking, the pinned PATCH, a stale revision writing nothing) and the `raw` Content-Type, pure and through the CLI against a fake Azure: `wi create --parent`, `create-task`, `add-link`, `relink`, `unlink`, `raw PATCH`. |
| `test/pr-vote.test.js` | `pr vote` (vote parsing, blockers for a closed PR and a moved head, preview writes nothing, `--yes` writes once and reads back, a vote Azure did not keep fails), `pr comments --json` (no author e-mail), and the `--json` guard on text-only commands. |
| `test/pr-threads.test.js` | `pr thread-status` (status parsing, an invalid status makes no request, preview writes nothing, `--yes` writes once and reads back, a thread of another PR is refused, a status Azure did not keep fails), `pr reply --batch` (one invalid item posts nothing and every problem is listed, a moved head posts nothing, a failure mid-batch lists what landed, nothing is written without `--yes`), `pr edit-comment --append` (original text kept, `--comment`, missing comment and foreign thread refused), the foreign-thread refusal of `pr reply`, `pr edit-comment` and `pr close-thread`, `pr close-thread` previewing without `--yes` and reading back, `--dry-run` winning over `--yes`, against a fake Azure that, like the real one, does not check thread ownership. |
| `test/write-gates.test.js` | `writeConfirmed` (`--dry-run` wins over `--yes`), `--patch` accepted by `pr diff` only, and the CLI against a fake Azure: `pr abandon` (preview, one PATCH read back, no-op when abandoned, completed refused, a write Azure did not keep fails), `wi delete-comment` (preview, own comment only, missing/deleted refused), `wi link-pr` (preview, existing link left alone), `create-repo` (preview, clean `--json`), `pr create --dry-run`, a failed work-item link exiting 1, the active-PR lookup of `pr create` (named and refused, the dry-run says so, a failed lookup only warns), `rawIsRead` and the `raw` gate (preview, `--json` preview, `--dry-run` wins, `--yes` sends, WIQL runs at once), and strict mode (`parseRequireYes`, env and config key, the env winning, `pr create`/`pr set-desc` previewing until `--yes`). |
| `test/pr-complete.test.js` | `pr complete` helpers: pending policies, the blockers (conflicts, draft, closed, moved head, bypass over a negative vote), the completion body pinned to the previewed head, auto-complete, and fitting the merge message under the 4000-character cap. |
| `test/pr-set-desc-base.test.js` | `pr set-desc --base-file`: written when the live description matches, refused naming the first different line when it moved. |
| `test/pr-set-desc-target.test.js` | `pr set-desc --target`: branch name parsing, retargeting, a missing branch refused before any write, `--dry-run`. |
| `test/wi-comment-html.test.js` | The `wi comment` / `wi edit-comment` body classifier, `--html` / `--markdown`, and the escaped-tag read-back, against a fake Azure. |
| `test/wi-body-format.test.js` | `--from-markdown` refusing an ambiguous body, the whole-page refusal, related body-format cases, `wi comment --field` running the `wi set-field` checks (form placement, personal data), and `wi comment` / `wi edit-comment --dry-run` (nothing posted, the comment cap held). |
| `test/wi-comment-attach-images.test.js` | `wi comment` / `wi edit-comment --attach-images`: pictures attached to the item and referenced by url. |
| `test/wi-field-images.test.js` | `wi set-field --attach-images` helpers. |
| `test/wi-form-placement.test.js` | The form-placement guard of `wi set-field` (§8.9): the item's own project and form, hidden controls, long text without a control, `--allow-hidden`. |
| `test/mentions.test.js` | `--mention`: spec parsing, the anchor markup, identity resolution (no match, several, inactive, unassigned) and the read-back. |
| `test/relations.test.js` | Link type names, finding an existing link, the add-link patch, the self-link refusal. |
| `test/tasks.test.js` | Task fields inherited from the parent, plan parsing (English or Portuguese keys), totals, the parent's project. |
| `test/wi-complete.test.js` | The `wi complete` PATCH and the rejections it explains (empty Remaining Work, missing assignee). |
| `test/raw-binary.test.js` | `raw GET` of a binary response: refused without `--out`, written byte for byte with it. |
| `test/build-queue.test.js` | `build queue` payload and `build wait` polling, deadline and success rule. |
| `test/build-rerun-empty.test.js` | `build rerun` leaving out blank template parameters. |
| `test/build-cancel-pool.test.js` | `build cancel` id parsing and open stages, and the `pool queue` summary: ordering by instant, running vs queued, ghost and own-build flags. |

The cases worth knowing are the ones asserting what must **not** count: a same-value
rewrite is not a state transition, a year-9999 date is no date, a human comment reading
"Bob voted 10" is not a vote, and a cleared vote (`0`) is not a review.
