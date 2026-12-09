# azure-connector

A zero-dependency Node.js CLI for Azure DevOps — pull requests (create, describe, comment, edit), work items (PBI/Bug/Task reading, commenting, editing, state, tasks), attachment upload and download, repositories, iterations, wiki, and pipeline builds. Multi-org via profiles; a raw REST passthrough for anything not yet wrapped.

Built as a fallback for when the MCP azure-devops integration is unavailable or unreliable.

Source: `github.com/alex-vinny/nepomuk` (fix bugs on a branch, then a PR). Push auth is a repo-local git
credential helper that reads the GitHub PAT from the `bedros` vault (`vault get github-pat`), so no token is
stored in the repo or typed on the command line.

> **Calling this from an agent or a script?** Read **[AGENTS.md](AGENTS.md)** instead — it is
> the operating contract: the complete command × flag matrix, exit codes, stdout/stderr
> discipline, which commands write, and every guard that can refuse a write. This README is
> the narrative guide with worked examples.

**Measuring a team's process?** Four commands answer the questions the board cannot:
[`wi updates`](#wi-updates--how-the-item-moved-state-history) (how an item actually moved),
[`sprints`](#sprints--iterations-and-their-dates) (the sprint window),
[`pr timeline`](#pr-timeline--when-the-review-actually-happened) (whether a repo is really being
reviewed), and [`repo`](#repo--repository-metadata-and-refs) (default branch, ids, does-this-branch-exist). Worked pipelines in
[Agent recipes](#agent-recipes--measuring-a-team-from-the-board).

---

## ⚠️ Formatting: work items and pull requests are different surfaces

Work-item content and pull-request content render with **different engines** and live at
**different URLs** — treat them as independent artifacts. Do **not** reuse one body for the other,
and do not let an edit on one side propagate to the other unless explicitly intended.

| Surface | Renders as | Write | Edit with |
|---|---|---|---|
| **WI long-form fields** (`System.Description`, `Microsoft.VSTS.TCM.ReproSteps`, any long-form `Custom.*`, …) | **HTML**, and a restricted subset: `style=` is stripped and `<table>` renders inconsistently | HTML — or Markdown with `--from-markdown`, which converts using the `field` profile | `wi set-field` |
| **WI comments** | HTML (rendered by Azure) | Markdown (converted to HTML) **or** HTML with `--html` (stored as written); without a flag the body is classified, see below | `wi comment` / `wi edit-comment` |
| **PR description** | **Markdown** | Markdown | `pr create` / `pr set-desc` |
| **PR comments** | **Markdown** | Markdown | `pr comment` / `pr edit-comment` |

- WI **fields** and WI **comments** take **opposite** input formats — don't mix them up:
  - **WI field** = write real **HTML** tags (`<strong>`, `<code>`, `<ul>`, `<pre>`, `<a href>`, `<br>`).
    Markdown written into an HTML field is stored literally and its special chars are escaped
    (e.g. `"` → `&quot;`, `**bold**` stays as asterisks) — it renders as raw text.
  - **WI comment** = **Markdown**, or **HTML with `--html`**. HTML mixed into a Markdown body is
    HTML-escaped by the converter and shows literally (`<strong>` → `&lt;strong&gt;`, and any
    `&entity;` double-escapes to `&amp;entity;`). A whole-HTML body is stored as written: pass
    `--html`, or let the classifier recognise it (it starts and ends with a tag — `<img>` and
    `<br>` at the end count — and has no Markdown outside `<pre>`/`<code>`/`<style>`/`<script>`). A body that starts
    with a tag but is not clean HTML is refused until you pick `--html` or `--markdown`.
    Supported constructs: `##`/`###`/`####` headings, `**bold**`, `` `inline code` ``, `-` lists (nested by indentation — two spaces under `-`, three under `1.`),
    `1.` numbered lists, `>` block quotes, `---` rules, GFM pipe tables, and fenced code blocks
    (```` ``` ````) — the converter emits a proper `<pre><code>` block and drops the opening-fence
    info string (e.g. ```` ```ts ````).
    Tables need the **leading and trailing `|`** on every row (`| a | b |`) plus a delimiter row
    (`|---|:--:|---:|`, which also sets column alignment); outer-pipe-less GFM tables are not
    recognised, so prose containing a stray `|` is never mistaken for a table. A `|` inside inline
    code is content, not a separator; elsewhere in a cell, escape it as `\|`.
- HTML written into a **Markdown** PR body can render as raw tags. Write Markdown there.
- Keep a separate body file per surface (e.g. `root-cause.html` for a WI field vs `pr-body.md` for a PR).
- Verify a field's engine before writing: `GET /_apis/wit/fields/<ref>` → `type` (`html` / `plainText` / …),
  or `wi layout` / inspect an existing value with `wi field`.

> **Known debt: the Markdown converter.** Work-item formatting is produced by the hand-rolled
> `markdownToHtml` in `lib/workitem.js` (Markdown → HTML; used **only** by the work-item paths —
> the PR path sends raw Markdown and must stay untouched). It has grown by regex past the point
> where that is a good idea. **Do not add more regex to it** — the intended next change to that
> file is to swap it for a maintained library:
>
> - **Write path (author MD → send HTML):** replace `markdownToHtml` with **`marked`** or
>   **`markdown-it`** behind the same function signature. This is the fix for garbled **outgoing**
>   content (bold/code/lists/tables/links).
> - **Read/display path (fetched HTML → terminal MD):** use **`turndown`**
>   (<https://github.com/mixmark-io/turndown>) to render `wi comments`/`pr comments` output —
>   turndown is HTML→Markdown, so it does **not** help the write path.
>
> Two costs to accept going in. Either library adds the tool's **first runtime dependency** (today
> it is zero-dep, Node built-ins only — see Requirements). And neither is a pure drop-in: Azure
> renders this HTML without any stylesheet of ours, so a bare `<table>` comes out borderless, and
> the inline `style=` attributes are the part that makes it readable. Both output profiles
> therefore need **custom renderer overrides**, not just default output.

---

## Requirements

- Node.js 18+
- No `npm install` needed — uses only Node built-ins (`https`, `fs`, `path`, `url`)

---

## Setup

Put the folder anywhere — the CLI resolves its own directory, so you can invoke it
by absolute path from any working directory (no `cd` required). In the examples
below, `<AZC>` stands for the path to your `azure-connector` folder; substitute
your own (e.g. `~/tools/azure-connector`, `C:\tools\azure-connector`).

```bash
# POSIX (Linux / macOS / Git Bash / WSL) — optional: mark executable + alias
chmod +x "<AZC>/index.js"
alias azure-connector='node "<AZC>/index.js"'
```

```powershell
# Windows PowerShell — define a function (add to $PROFILE to persist)
function azure-connector { node "<AZC>\index.js" @args }
```

> All examples in this README write `node index.js …` for brevity — that assumes
> the current directory is the folder, or that `index.js` is replaced by
> `<AZC>/index.js` (or your `azure-connector` alias).

### Configure a PAT

An Azure DevOps Personal Access Token (scopes: *Code* Read/Write, *Work Items* Read/Write) is
required. Set it any one of these ways:

```bash
# Persist a PAT + org in ~/.azure-connector.json
node index.js config --pat <your-token> --org <your-org> --pat-valid-to <YYYY-MM-DD>

# Set a default project so bare work item ids work
node index.js config --project "MyBoard"

# Or use environment variables (highest priority)
export AZURE_PAT=<token>
export AZURE_ORG=<org>
export AZURE_PROJECT="MyBoard"
export AZURE_BASE_URL=https://dev.azure.com
```

Config is saved to `~/.azure-connector.json` (override the path with `AZURE_CONFIG_FILE`).
Priority order: env vars → resolved profile → top-level config. Verify with `whoami`.

### Profiles (multiple orgs)

A PAT is scoped to a single Azure DevOps org, so multi-org support is one profile per org. Add a
`profiles` map (and an optional `defaultProfile`) to `~/.azure-connector.json`:

```jsonc
{
  "defaultProfile": "contoso",
  "profiles": {
    "contoso": { "org": "contoso", "project": "Platform", "pat": "...", "patValidTo": "2030-01-31" },
    "other":   { "org": "other-org", "patEnv": "AZURE_PAT_OTHER" }
  }
}
```

- A **PR/WI URL carries its org**, so `pr`/`wi`/… auto-select the matching profile — paste any org's
  URL and the right PAT is used, no flag.
- Other commands pick the profile from `--profile <name>`, `AZURE_PROFILE`, or `defaultProfile`.
- `pat` stores the token inline; **`patEnv` names an env var instead**, so no secret sits on disk —
  inject it at runtime from whatever secret store you use (`AZURE_PAT_OTHER=$(...) node index.js …`).
- A single top-level `{ pat, org, … }` with no `profiles` behaves exactly as one profile.

### Transient-failure retries

Every HTTP call retries transient failures with exponential backoff (~0.5s → 1s → 2s → 4s,
capped at 8s, plus jitter), so a burst of writes survives a single hiccup:

- **Retried:** `429` (Azure throttling — the usual cause of "had to try several times"), `500/502/503/504`
  (transient server errors, common on preview endpoints like the WI-comments API `7.1-preview.3`),
  `409` (optimistic-concurrency contention on rapid work-item PATCHes), and transient network errors
  (`ECONNRESET`, `ETIMEDOUT`, …). A `Retry-After` header is honoured when present.
- **Never retried:** auth failures (`401/203`) and other `4xx` — those won't fix themselves.
- Each retry prints a one-line note to **stderr**; the final failure surfaces the real error.
- Attempt count is `1 + AZURE_MAX_RETRIES` (default **3** → up to 4 tries). Set `AZURE_MAX_RETRIES=0`
  to disable retries, or higher for flakier networks.

### PAT identity & expiry

A PAT without token-management scope can't read its own expiry from the API, so the expiry date is tracked locally in config and checked offline (record it with `--pat-valid-to`).

- A warning is printed to **stderr** on every run within `--pat-warn-days` (default 30) of expiry — and a louder one once it has expired. This never touches the network, so it adds no latency.
- `pat check` validates the PAT over the network (see below).
- Set `AZURE_PREFLIGHT=1` to network-validate the PAT before *every* command (off by default — a failed real call already reports auth errors clearly).

When you rotate the PAT, record the new expiry so the warnings stay accurate:

```bash
node index.js config --pat <new-token> --pat-valid-to <YYYY-MM-DD> --pat-name "<label>"
```

Expiry overrides via env: `AZURE_PAT_VALID_TO`, `AZURE_PAT_NAME`, `AZURE_PAT_WARN_DAYS`.

### Unknown flags abort the run

`parseArgs` accepts anything starting with `--`, so an unrecognised flag would otherwise be
dropped in silence and the command would run **without it** — a dropped `--yes` becomes a
dry run, a dropped `--project` changes which project is addressed. So an unknown flag is a
hard failure:

```
$ node index.js wi get 1234 --porject Platform
ERROR: Unknown flag(s) — nothing was run:
  --porject   did you mean --project?
```

Exit 1, and no request is made. The suggestion is the closest known flag within two edits,
or `(no close match)`. `--no-strict-flags` downgrades this to a warning for an unattended
pipeline — don't reach for it to get past a typo.

Flag validity is **global, not per-command**: passing a flag some other command reads is
accepted and ignored.

### Exit codes

| Code | Meaning |
|---:|---|
| `0` | Success. |
| `1` | Any error — bad arguments, unknown flag, auth failure, HTTP error, or a guard refusing a write. |
| `2` | Only from `wi comment`: the work item has long-form custom fields and neither `--field` nor `--as-comment` was given. Nothing was posted; see [Field-routing gate](#field-routing-gate). |

**stdout carries the answer; stderr carries everything else** — PAT-expiry warnings, retry
notices, anchor corrections, progress and verdicts. A non-empty stderr does not mean
failure, so read the exit code. `--json` output is therefore always safe to parse.

---

## Commands

### `config` — Show or set configuration

```bash
node index.js config                              # show current config (PAT masked) + expiry status
node index.js config --pat <token>                # set PAT
node index.js config --org <org>                  # set organization
node index.js config --project "<project>"        # set default project for bare work item ids
node index.js config --base-url <url>             # set base URL
node index.js config --pat-valid-to <YYYY-MM-DD>  # record PAT expiry (drives the warning)
node index.js config --pat-name "<name>"          # label the PAT (shown in warnings / pat check)
node index.js config --pat-warn-days <n>          # warning window in days (default 30)
```

---

### `pat check` — Validate the PAT

```bash
node index.js pat check
```

Tests the PAT with a cheap, low-scope call (`connectionData`) and reports the authenticated identity, plus the configured name, expiry date, and days remaining. A valid PAT resolves to a real identity; an invalid/expired/revoked one resolves to the anonymous identity and is reported as a failure. Run this whenever a command starts returning auth errors, or to confirm a freshly-rotated PAT.

---

### `whoami` — Verify auth and list projects

```bash
node index.js whoami [--profile <name>]
```

Confirms the active profile's PAT works and prints the org plus every project it can see. Use it to check reachability and to discover project names for `--project`.

---

### `raw` — Raw REST passthrough

```bash
node index.js raw <METHOD> <path|url> [<json>|@<file>] [--out <file>]
node index.js raw GET "/Platform/_apis/git/repositories"
node index.js raw PATCH "/Platform/_apis/git/repositories/<repo>" '{"defaultBranch":"refs/heads/main"}'
node index.js raw GET "_apis/wit/attachments/<guid>?fileName=shot.png" --out ./shot.png   # binary: bytes to a file
```

For any endpoint not yet wrapped. A `path` is appended to the org base (`https://dev.azure.com/<org>`); a full `https://` URL is used as-is. `api-version=7.1` is added unless the URL already has one. The body is inline JSON or `@file`. Auth, retry/backoff, and profile selection are shared with every other command.

> **Binary responses.** JSON and text (`application/json`, `*+json`, `text/*`, XML) are printed as
> before. Anything else — `image/*`, `application/octet-stream`, `application/zip`,
> `application/pdf`, or no content-type with bytes that are not valid UTF-8 — would be corrupted by
> printing it as text (every invalid byte becomes U+FFFD: a PNG starts `ef bf bd 50 4e 47` instead
> of `89 50 4e 47`), so `raw` exits **1**, prints nothing on stdout and suggests `--out`.
> `raw GET … --out <file>` writes the bytes untouched through the same binary path as
> `wi download` (same retries, 401/203 handling and automatic `api-version`) and prints only the
> path, size and content-type. `--out` is GET-only; any other method is refused before the request.

> From Git Bash (MSYS), a leading-slash path like `/Platform/...` is rewritten to a Windows path (`C:/Program Files/Git/Platform/...`) before Node sees it. `raw` undoes that from the Git root (`EXEPATH`); when it cannot, it exits 1 before any request and says so, instead of sending `C:` to Azure (which answers 400 "potentially dangerous Request.Path value"). `wiki get --page` does the same. A full URL, a path without the leading slash, `MSYS_NO_PATHCONV=1` or PowerShell avoid the rewrite altogether.

> `raw` sends `application/json`, except a work item create or update (`POST …/_apis/wit/workitems/$Type` or `%24Type`,
> `PATCH …/_apis/wit/workitems/<id>`), which goes as `application/json-patch+json` — Azure refuses plain JSON
> there. `--content-type <t>` overrides either. A wrapped command (`wi set-field`, `wi set-state`, `wi relink`, …)
> is still the better route: it previews and guards the write. Only `raw` reads the body from the positional
> (`'<json>'` or `@file`); `--body-file` is ignored here.

---

### `create-repo` — Create an empty git repository

```bash
node index.js create-repo <name> [--project <p>] [--yes] [--json]
```

Creates an empty git repo in the given (or configured default) project and prints its id and remote URL.
Without `--yes` it only previews the name, project and org. With `--json` the created repository is the only
output (the preview is `{"dryRun":true,…}`).

---

### `pr` — Pull Request operations

#### Get PR metadata

```bash
node index.js pr get <pr-url|pr-id> [--project <p>] [--repo <r>] [--full] [--json]
```

Example:
```bash
node index.js pr get https://dev.azure.com/contoso/Platform/_git/my-repo/pullrequest/20687

# A bare PR id needs a project + repo: from flags, AZURE_PROJECT/AZURE_REPO,
# or the defaults saved with `config --project <p> --repo <r>`.
node index.js pr get 20687 --project Platform --repo my-repo
```

Output: title, status, author, source/target branch, creation date, and the **linked
work items** (`Work items: #123, #456`, or `(none)` — a PR with no work item is a
finding, so the line is always printed rather than silently omitted).

`--full` adds the review state: each reviewer's vote and the thread counts
(`total (open, anchored to a file)`). `--json` emits the raw PR payload with
`workItems` — and, under `--full`, `threads` — merged in.

---

#### Create a pull request

```bash
# Branches via flags, body from a file, link a work item
node index.js pr create "<repo-url>" \
  --source users/me/my-branch --target releases/rc/202606_1 \
  --title "[BUG 1234] Fix ..." --desc-file ./pr-body.md --work-items 1234

# Branches taken from a pullrequestcreate URL (sourceRef/targetRef in the query)
node index.js pr create "<pullrequestcreate-url>" --title "..." --desc "short text"
```

> The description can come from `--desc "<text>"`, `--desc-file <path>`, or `--body-file <path>`
> (the latter is an alias so the same flag works as in `pr comment`/`pr set-desc`). The
> **4000-character** limit is enforced before the call.
>
> A description with local images (`![alt](./shot.png)`) needs `--attach-images`: every file is
> checked before the PR is created, then uploaded to the new PR, and the description is
> rewritten with the urls (the 4000-character limit counts them). If an upload fails, the PR
> exists and the error names the `pr set-desc <id> --body-file <path> --attach-images` that
> finishes it.

Accepts a repo URL (`.../_git/{repo}`) or a `pullrequestcreate` URL. `--source`/`--target`
take a bare branch or a full `refs/heads/...` ref; if omitted, they are read from a
`pullrequestcreate` URL. `--work-items` is a comma-separated list of IDs linked to the new PR
(ArtifactLink). `--draft` opens it as a draft. Prints the new PR id and web URL.

> ⚠️ **`--target` is required (no default to the repo's default branch).** When creating a
> "PR → main/master" you must know the target branch first. The CLI does **not** fall back to
> the repo's `defaultBranch`, and beware: the default branch is not always `main` — a repo can
> have it pointing at a long-lived feature branch. Resolve it with `repo get` before creating.

> ⚠️ Azure DevOps limits the PR **description to 4000 characters**. The CLI validates this
> before calling the API and fails with a clear message (instead of an opaque HTTP 400). If
> your body is longer, keep the summary in the description and post the rest as a PR comment
> (`pr comment`) after creation.

> 📌 **Reference PRs and work items by id, not by URL.** In any prose body (PR description, PR
> comment, WI comment) Azure DevOps auto-links its own artifacts when you write the reference
> form — render them as inline cards/links:
> - **Work item** → `#<id>` (e.g. `#64891`)
> - **Pull request** → `!<id>` (e.g. `!21217`)
>
> Use these instead of pasting full `https://dev.azure.com/...` URLs — the reference form is
> shorter, renders natively, and stays valid. A URL is only warranted for an artifact **outside**
> Azure DevOps, or when you must point across orgs where `#`/`!` won't resolve. Note: `--work-items`
> creates the hard **ArtifactLink** relation (the linked-items panel); the `#id`/`!id` in the prose
> is the separate **textual reference** — you typically want both.

---

#### List PR comment threads

```bash
node index.js pr comments <pr-url|pr-id>

# Machine output: one object per thread — id, status, filePath, line, comments[]
node index.js pr comments <pr-url|pr-id> --json
```

Shows all active threads with author, date, file location (if inline), and content. With
`--json` each comment carries the author's **display name only**: Azure also returns the
e-mail, and it is not copied (same rule as `pr attachments --json`). Deleted threads and
comments are left out in both forms; system threads (votes, pushes) stay, with
`commentType: "system"`.

> `--json` is refused on commands that only print text (`pr diff`, `wi comments`, `whoami`…):
> it used to be accepted there and ignored, so the output did not parse. The error lists the
> commands that do emit JSON.

---

#### List pull requests

```bash
# By repo URL, or --project/--repo; filter by status/target/date; --json for machine output
node index.js pr list <repo-url>
node index.js pr list --project Platform --repo svc-billing --status completed --since 2026-06-01
node index.js pr list --project Platform --repo ui-billing --status active --target releases/rc/202607_1 --top 20 --json
```

`--status` = `active|completed|abandoned|all` (default `completed`). `--since <YYYY-MM-DD>` filters
client-side by closed/creation date. Useful for finding a PR by branch/date or harvesting recent PRs.

---

#### Add a PR comment

```bash
# PR-level comment from a Markdown file (recommended)
node index.js pr comment <pr-url> --body-file ./review.md

# Inline comment on a specific file and line, body still from a file
node index.js pr comment <pr-url> --body-file ./inline-comment.md --file /src/Service.cs --line 42

# Preview the inline anchor without posting (validates path + line first)
node index.js pr comment <pr-url> --body-file ./inline-comment.md --file /src/Service.cs --line 42 --dry-run
```

> **PR comments require `--body-file`.** Inline text arguments are not supported because shells mangle markdown, backslashes, and newlines. The file must contain **Markdown**; Azure DevOps PR discussion threads render Markdown natively (headers, lists, bold, inline code, code blocks).
>
> **Self-correcting inline anchor.** For inline comments, the tool validates the anchor against the PR's **latest iteration** before posting: it auto-corrects the file path's casing/leading slash, picks the correct side (**right** for added/edited lines, **left** for deleted lines), and **refuses a line that doesn't exist** with a clear message (re-run your diff with `--force` and try again). Use `--dry-run` to preview where a comment would land without posting. Pass `--no-validate` to skip validation and post blindly (legacy behavior).
>
> Line numbers are the **new (right-hand) file** line numbers — the same ones `pr diff` prints.
>
> An **inline** comment does not reliably render a leading `###` heading: open it with a bold line instead
> (`**Severity — Title**`). Keep each inline comment self-contained (snippet, problem, proposed fix); a reader
> landing on one thread never sees the others, so "see item #N" leads nowhere.

##### Guards on an inline comment

Three checks run before a post, each because the failure it prevents is silent:

```bash
# Refuse to post if the PR head moved since the diff was read
node index.js pr comment <pr-url> --body-file ./f.md --file /src/S.cs --line 42 \
  --expect-head b31b63dc89

# Post a second thread on a line that already has one
node index.js pr comment <pr-url> --body-file ./f.md --file /src/S.cs --line 42 --allow-duplicate
```

- **`--expect-head <sha>`** is the guard `--dry-run` cannot give you: a shifted anchor
  still validates, so without it the comment lands quietly on whatever now occupies that
  line. Pass the commit you reviewed — 7–40 hex characters, matched by prefix.
- **Duplicate detection** stops and lists the existing threads when one is already
  anchored at that `file:line`, since a second thread there is nearly always a repeat of a
  finding. `--allow-duplicate` overrides.
- **Anchor resolution** corrects the path's casing, picks the side, and rejects a
  non-existent line. `--no-validate` posts blindly.

##### Post a whole review atomically (`--batch`)

```bash
node index.js pr comment <pr-url> --batch ./review/manifest.json
node index.js pr comment <pr-url> --batch ./review/manifest.json --dry-run
```

Validates **every** anchor, the head and duplicates before posting **anything**. Together
with an expected head that gives the property a shell loop cannot: either the whole review
lands against the head that was reviewed, or nothing does.

```json
{
  "expectHead": "b31b63dc89",
  "comments": [
    { "bodyFile": "00-summary.md" },
    { "file": "/src/Service.cs", "line": 42, "bodyFile": "01-null-deref.md" }
  ]
}
```

`bodyFile` is required per item and resolves relative to the manifest's own directory.
Omit `file`/`line` for a PR-level comment. A bare array works too, in which case pass
`--expect-head` on the command line.

If validation fails, every problem is listed and nothing is posted. If a post fails
*after* validation passed, the thread ids that already landed are printed — **do not
re-run the whole batch**, you would duplicate them.

---

#### Reply inside an existing thread

```bash
node index.js pr reply <pr-url> <threadId> --body-file ./reply.md
node index.js pr reply <pr-url> <threadId> --body-file ./reply.md --comment 2
```

Adds a comment inside thread `<threadId>` rather than starting a new one — the right call
when answering a reviewer. Thread ids come from `pr comments`. `--comment <n>` sets the
parent comment (default 1). Markdown body, `--body-file` only.

> ⚠️ **Azure does not check that the thread belongs to the PR in the URL.** A thread id from another PR is accepted
> and the reply lands on that other PR, silently (seen twice: replies posted on another team's PR). Take the id from
> `pr comments` of the same PR right before replying. The same holds for `edit-comment` and any raw PATCH on a thread.
> `pr reply` (single and `--batch`), `pr edit-comment`, `pr close-thread`, `pr thread-status` and `pr delete-thread` check it for you: a
> thread that is not in the PR's own listing is refused before anything is written.

##### Answer several threads at once (`--batch`)

```bash
# Preview: every check runs, nothing is posted
node index.js pr reply <pr-url> --batch ./replies/manifest.json

# Post
node index.js pr reply <pr-url> --batch ./replies/manifest.json --expect-head b31b63dc89 --yes
```

```json
{
  "expectHead": "b31b63dc89",
  "replies": [
    { "thread": 1201, "bodyFile": "01-fixed.md", "status": "fixed" },
    { "thread": 1202, "bodyFile": "02-by-design.md", "status": "byDesign", "comment": 2 },
    { "thread": 1203, "bodyFile": "03-question.md" }
  ]
}
```

Same contract as `pr comment --batch`: **everything** is checked before the first reply goes
out — each thread is on this PR, each parent comment (`comment`, default 1) exists, each body
file exists, is not empty and points at no local image, each `status` is valid. One bad item
and nothing is posted; every problem is listed. **Nothing is posted without `--yes`**: without
it (or with `--dry-run`) the command validates, prints each reply and status change, and exits 0.

The expected head (`expectHead` in the manifest, or `--expect-head`, which wins) is the reason
this exists: replies posted one by one while the author pushes end up answering code that is no
longer there. A moved head holds every reply back.

`status` (`active`, `fixed`, `wontFix`, `closed`, `byDesign`, `pending`) is set after its
reply and read back. If a post fails after validation passed, the replies that already landed
are printed — **do not re-run the whole batch**, you would post them twice.

---

#### Edit a PR comment in place

```bash
node index.js pr edit-comment <pr-url> <threadId> --body-file ./review.md
node index.js pr edit-comment <pr-url> <threadId> --body-file ./review.md --comment 2
```

Edits require `--body-file` with a Markdown body. Inline text arguments are not supported.
Thread IDs come from `pr comments`. `--comment <n>` targets a comment other than the first in the thread.

```bash
# Add to the end of the comment instead of replacing it (e.g. "Update: fixed in abc123")
node index.js pr edit-comment <pr-url> <threadId> --body-file ./update.md --append --dry-run
node index.js pr edit-comment <pr-url> <threadId> --body-file ./update.md --append --comment 2
```

`--append` reads the comment as it is now and writes it back with the file's text after one
blank line, so the original wording is never retyped (or lost). `--dry-run` prints the whole
resulting text. Without `--comment` it edits comment 1, as a plain edit does. The thread must be
in the PR's own listing — with or without `--append`.

---

#### Set a thread's status

```bash
# Preview: the thread, its current status and the new one
node index.js pr thread-status <pr-url|pr-id> <threadId> fixed

# Write it
node index.js pr thread-status <pr-url|pr-id> <threadId> wontFix --yes
```

Statuses: `active`, `fixed`, `wontFix`, `closed`, `byDesign`, `pending` (case does not matter).
Anything else exits 1 before any request. Without `--yes` nothing is written. A thread that is
not on the PR in the URL is refused — Azure itself would PATCH whichever PR owns it. After the
write the thread is read back, and a status Azure did not keep is an error. Asking for the
status the thread already has changes nothing. Use this instead of `raw PATCH` on a thread.

---

#### Attach a file or a screenshot to a PR

```bash
# List what the PR already holds (name, date, author name, url)
node index.js pr attachments <pr-url>

# Preview, then upload; prints the url and a ready ![name](url) line
node index.js pr attach <pr-url> ./shot.png
node index.js pr attach <pr-url> ./shot.png --yes

# A body that points at local images: upload them and post, in one call
#   reply.md:  Fixed in abc123.  ![before/after](./evidence.png)
node index.js pr reply <pr-url> <threadId> --body-file ./reply.md --attach-images --dry-run
node index.js pr reply <pr-url> <threadId> --body-file ./reply.md --attach-images
```

A PR attachment is addressed by its **file name**, so:

- the same name with the same bytes (SHA-1 against Azure's `contentHash`) is **reused**, and
  a re-run never uploads a second copy; the same name with different bytes is **refused**,
  because the new file could replace the picture existing comments show;
- names are cleaned for the url (accents dropped, spaces and parentheses become `-`);
- the url printed is the GUID form Azure returns. That is the form the PR UI itself writes
  when you paste a screenshot, and it renders — unlike a work-item comment (see `wi attach`).

`--attach-images` works on `pr create`, `pr comment`, `pr reply`, `pr edit-comment` and `pr set-desc`.
Every image is checked before the first upload, and `create`/`set-desc` count the 4000-character
limit with the urls in. **Without the flag, a body that points at a local image is refused**:
Azure cannot reach a file on your machine, and the post would show a broken image.
Executables and scripts are never uploaded. Screenshots often show customer data: the
preview reminds you, and a PR attachment stays after the PR is completed.

---

#### Update a PR's description or title

```bash
# Replace the description from a file
node index.js pr set-desc <pr-url> --body-file ./pr-body.md

# Inline text, and/or rename the PR
node index.js pr set-desc <pr-url> "New description" --title "[BUG 1234] New title"

# Change the target branch (short name or refs/heads/...). The branch must exist in the
# PR's repo; otherwise nothing is updated. --dry-run checks it and prints the new target.
node index.js pr set-desc <pr-url> --target releases/rc/2026xx_hf --dry-run

# Edit on top of a copy you read earlier: --base-file is that copy. If the live description
# moved since (another session, a person), it stops and names the first different line.
node index.js pr set-desc <pr-url> --body-file ./novo.md --base-file ./lido.md
```

PATCHes the live PR. Use it to **sync a PR description after later commits change the
implementation**, instead of leaving the original (now-stale) text. Pass the new description
inline or via `--body-file`, and/or `--title` to rename. The same **4000-character** limit as
`pr create` is enforced before the call.

A **completed** PR rejects the update (`TF401181`): post the correction as a thread instead.

---

#### Abandon a pull request

```bash
node index.js pr abandon <pr-url> [--yes]
```

Sets the PR status to `abandoned` (soft close). Without `--yes` it previews the PR (title, branches,
`status: active → abandoned`) and writes nothing; a completed PR is refused, an abandoned one is left alone,
and the status is read back after the write. Branches are left in place — delete them separately
if needed. Handy for tearing down throwaway PRs created while testing a review flow.

---

#### Complete a pull request

```bash
# Preview: votes, blocking policies not yet approved, and the options that would be sent
node index.js pr complete <pr-url>

# Merge now
node index.js pr complete <pr-url> --delete-source-branch --yes

# Merge now over pending policies (needs the "bypass policies" permission on the branch)
node index.js pr complete <pr-url> --bypass "Approved before the last push, which only merged the target" --yes

# Let Azure merge it once the policies pass
node index.js pr complete <pr-url> --auto --yes
```

Without `--yes` nothing is written. The command refuses when the PR is not active, is a draft,
does not merge cleanly (`--auto` allows that one: it waits for the fixing push), or has blocking
policies still pending and neither `--bypass` nor `--auto` was given. `--bypass` also refuses
while a reviewer has a negative vote ("waiting for author" or rejected), because the bypass would
merge over it; `--force` accepts that.

The completion is pinned to the head shown in the preview, so a push in between makes Azure
refuse it. `--expect-head <sha>` checks the head before anything is sent.

Azure refuses completion options longer than 4000 characters once JSON-encoded ("Completion
options have exceeded the maximum encoded length"), and the default merge message carries the
whole PR description. The preview prints the measured length; when the default message does not
fit, the description is left out (title + work items) and a note says so. A `--message-file` that
does not fit is never rewritten: the command refuses and asks for a shorter one. A `--bypass`
reason counts toward the same limit.

| Flag | Default | |
|---|---|---|
| `--strategy` | `noFastForward` | or `squash`, `rebase`, `rebaseMerge` |
| `--delete-source-branch` | off | |
| `--transition-work-items` | off | the web UI turns it on; here it is opt-in |
| `--message-file <path>` | `Merged PR <id>: <title>`, the description and `Related work items: #…` | same shape as the web UI |
| `--bypass "<reason>"` | — | the reason is recorded on the PR |
| `--auto` | — | arms auto-complete as the PAT's user; not combinable with `--bypass` |

⚠️ The default merge message carries the whole PR description. A long description makes the completion fail with
`Completion options have exceeded the maximum encoded length (…/4000)`: pass `--message-file` with a one-line message.

A policy that asks for a vote on the last iteration goes back to pending after any push, even a
merge of the target branch, while the old votes still show. The preview lists those policies so it
is clear why a PR with only approvals cannot complete.

---

#### Vote on a pull request

```bash
# Preview: the PR, your current vote and the one it would set
node index.js pr vote <pr-url|pr-id> wait-for-author

# Set it — only after reviewing this exact head
node index.js pr vote <pr-url|pr-id> 5 --expect-head <sha> --yes
```

Sets **your** vote: the identity of the PAT, the same one `pat check` reports. The vote is a
number or a name:

| Vote | Name | |
|---:|---|---|
| `10` | `approve` | approved |
| `5` | `approve-with-suggestions` | approved with suggestions |
| `0` | `reset` | clears your vote — it is not a neutral vote |
| `-5` | `wait-for-author` | waiting for author |
| `-10` | `reject` | rejected |

Without `--yes` nothing is written. The command refuses a PR that is not active, and with
`--expect-head <sha>` it refuses a PR whose head moved after the review, so an approval never
covers commits nobody read. Voting adds you as a reviewer when you are not on the PR yet. After
the write it reads the PR back and fails if the vote is not there. Asking for the vote you
already have changes nothing.

---

#### Show changed files / diff

```bash
# List changed files + stats, then a unified diff per file (default)
node index.js pr diff <pr-url|pr-id>

# Dump the whole contents of each changed file instead of a diff
node index.js pr diff <pr-url|pr-id> --full
```

By default the command prints the file list and then, for each changed file, fetches both
the old (target branch) and new (source branch) versions and emits a compact **unified
diff** — what a code review needs. `--full` (alias `--content`) instead dumps each changed
file's whole contents from the source branch; use it when you need the surrounding code, not
just the change.

> `--patch` is accepted as a no-op, since the unified diff is already the default.

---

#### `pr link` / `wi link` — the canonical reference line

```bash
node index.js pr link <pr-url|id>            # resolves the linked work item too
node index.js pr link <pr-url|id> --wi 1234  # name the work item explicitly
node index.js pr link <pr-url|id> --no-wi    # omit the [PBI ...] tag
node index.js wi link <wi-url|id>            # work item counterpart
node index.js wi link <wi-url|id> --no-type  # omit the [Bug] tag
```

Prints one line, ready to paste into a review or a report:

```
[Pull Request 22838](https://dev.azure.com/contoso/Platform/_git/svc-orders/pullrequest/22838 "https://dev.azure.com/contoso/platform/_git/svc-orders/pullrequest/22838"): [svc-orders][PBI 67209] Fix list ordering
```

Both are **read-only**. The point is that the project is *resolved*, never assumed: for a
PR from its own `repository.project` object, for a work item from the **root segment of
its Area path**, which is always the project name. An org can hold repos across several
projects and work items split across more than one board, so a hand-built link is one
wrong segment away from pointing nowhere. `wi link` warns on stderr when the resolved
project disagrees with a `--project` you passed.

The link title is the same URL lowercased — what Azure DevOps itself produces when you
paste a link. `[<Repo>]` is the real repository from the PR, not the service name that
sounds like it matches the subject. With no linked work item the `[PBI ...]` group is
omitted rather than printed empty, because a PR with no work item is a finding.

---

#### `pr timeline` — when the review actually happened

```bash
# One PR: created → published → every vote → completed, with day deltas
node index.js pr timeline <pr-url> [--json]

# A whole repo: review health across its PRs
node index.js pr timeline --repo <r> --project <p> [--status all|active|completed] [--top <n>] [--json]
```

| Flag | Meaning |
|---|---|
| `--repo <r>` | Switches to repo mode. Without it, the first argument is a PR URL. |
| `--project <p>` | Required in repo mode unless a default project is configured. |
| `--status` | `all` (default in repo mode), `active`, `completed`, `abandoned`. |
| `--top <n>` | How many PRs to pull. Default 50. |
| `--json` | `{ health, prs: [...] }` in repo mode; the single summary otherwise. |

**Why this exists and `pr get` is not enough.** The PR object carries each reviewer's *current*
vote but never *when* it was cast, and nothing in the API says "this PR was completed with no
review at all". Both are reconstructed from the system comments in the thread feed.

Azure's vote scale is not intuitive — the numbers are not ordered the way you would guess, and
`0` means *no vote*, not *neutral*:

| Code | Meaning |
|---:|---|
| `10` | approved |
| `5` | approved with suggestions |
| `0` | no vote (a reviewer who **cleared** their vote — not a review) |
| `-5` | waiting for author |
| `-10` | rejected |

A vote of `0` is shown in the event list but never counts as the first review, and never rescues a
PR from the no-vote tally.

Repo mode prints a row per PR, then the aggregate:

```
median age 2.5 d   max 42 d   median days-to-first-vote 0.1
merged/closed with NO vote: 12 of 18 (67%)  #1204 #1198 #1187 ...

by author:
  A. Reviewer              n= 10  median    1.6 d  max   36.8 d  no-vote 10
```

Reach for it when the question is *"is this repo actually being reviewed?"* — the no-vote count is
the answer, and no per-PR view can show it.

---

### `wi` — Work Item (PBI / Bug) operations

All commands accept a standard Azure DevOps work item URL:
`https://dev.azure.com/{org}/{project}/_workitems/edit/{id}`

---

#### Get work item data

```bash
node index.js wi get <wi-url>
node index.js wi get <id> [--project "<project>"]
```

Output: ID, type, state, title, assigned to, area, iteration, priority, description, acceptance criteria, tags.

Examples:
```bash
node index.js wi get https://dev.azure.com/contoso/Platform/_workitems/edit/62576
node index.js wi get 64891 --project "MyBoard"
# if a default project is configured (config --project or AZURE_PROJECT):
node index.js wi get 64891
```

> Work item commands accept either a **full Azure DevOps URL** or a **bare numeric id**. When using a bare id, the project is resolved from `--project`, `AZURE_PROJECT`, or the configured `project` default.

---

#### Search work items (`search`)

Run a [WIQL](https://learn.microsoft.com/azure/devops/boards/queries/wiql-syntax) query and
print the matching work items. WIQL only returns ids, so the command hydrates them with the
requested fields in batches of **200** (the `workitemsbatch` page-size limit) — you never hit
the *"you requested N work items which exceeds the limit of 200"* error, even for large
result sets.

```bash
node index.js wi search [<title-term>] --project <p> [--type <t>] [--state <s>] \
  [--wiql "<query>"] [--fields <a,b,c>] [--json]
```

- `<title-term>` — the positional argument is the **title search term**, not the project.
  Optional; omit it to list everything matching the other filters.
- `--project <p>` — the team project (e.g. `"MyBoard"`). Required, but falls back to
  `AZURE_PROJECT` or the default saved with `config --project`.
- `--title-contains <t>` — explicit alias for the positional term (passing both is an error
  unless they are identical).
- `--type <t>` / `--state <s>` — convenience filters; the command builds the WIQL `WHERE`
  clause from them (single quotes are escaped for WIQL).
- `--wiql "<query>"` — supply a full WIQL query instead, overriding the filters above.
- `--fields <a,b,c>` — comma-separated field reference names to hydrate
  (default: `System.Id,System.Title,System.State,System.WorkItemType`).
- `--json` — machine-readable output (`[{ id, ...fields }]`); otherwise prints `id [state] title`.

Examples:
```bash
# All Features whose title contains "PN1" in the MyBoard project
node index.js wi search "PN1" --project "MyBoard" --type Feature

# Same, as JSON, pulling description + acceptance criteria too
node index.js wi search "PN1" --project "MyBoard" --type Feature \
  --fields System.Id,System.Title,System.Description,Microsoft.VSTS.Common.AcceptanceCriteria --json

# Full control via raw WIQL
node index.js wi search --project "Platform" --wiql "SELECT [System.Id] FROM WorkItems WHERE [System.State] = 'Active'"
```

> Programmatic use: the underlying `searchWorkItems({ config, org, project, wiql, fields })`
> in `lib/workitem.js` is reusable from other Node scripts (returns the raw work item
> objects with the requested fields).

---

#### Discover & edit custom fields (`layout`, `fields`, `field`, `set-field`)

A custom process relabels and adds fields, so the label on the form is not the name the API
wants — a section shown as "Root Cause" may be backed by `Custom.RootCause`, and one shown
under a localized label may be a built-in like `Microsoft.VSTS.TCM.ReproSteps`. **Empty fields
are not returned by the API**, so you cannot discover an empty custom field from
`wi get`/`wi fields` — use `wi layout`, which reads the work item form definition.

> Rule of thumb: before editing or commenting on a work item, run `wi layout` to learn the
> real field reference names instead of guessing.

> **The form is the item's project's, and a field can be on it and still hidden.** Two
> projects may use different processes; the same field (say `Microsoft.VSTS.TCM.SystemInfo`)
> can be a visible "Fix applied" section in one and a hidden control in the other. The API
> accepts a write to a hidden field with a 200, and the text is then invisible on the item.
> So `wi layout`, `wi fields`, `wi field` and `wi set-field` resolve the project from the
> item's Area path (an explicit `--project` still wins), `wi layout` marks `HIDDEN` controls
> and shows `[page › group]`, and `wi set-field` **refuses** a hidden field, or long text
> for a field with no control, listing the long-form fields the form does show and whether
> each is empty. `--allow-hidden` writes anyway; clearing a field is never refused. After a
> write it says where the field shows and prints the item URL in the item's own project.

> **Fallback when the field doesn't exist (work items only):** work item *types* differ — a
> "Bug" may carry `Custom.RootCause` / `Custom.ImplementedSolution` while a
> "Bug Task" (or Task/PBI) does **not**. If `wi layout` shows the requested custom field is
> **not on that WIT**, do **not** try to `set-field` it (it will fail) and do **not** silently
> retarget another item — post the content as a **`wi comment`** instead, and tell the user the
> field was absent so it went to a comment. This fallback is specific to **work items**; it does
> not apply to pull requests (PRs have descriptions + inline/thread comments, no custom fields).

```bash
# Map form labels -> field reference names (the reliable way to find custom fields)
node index.js wi layout <wi-url> [--type <wit>]

# List the fields that currently have a value (ref name = value; HTML stripped)
node index.js wi fields <wi-url> [--all] [--filter <substr>]

# Print one field's raw value (use for an edit round-trip)
node index.js wi field <wi-url> <fieldRef>

# Set ANY field by reference name (HTML/plain). Prefer --body-file for HTML.
node index.js wi set-field <wi-url> <fieldRef> ["<value>"]
node index.js wi set-field <wi-url> <fieldRef> --body-file <path>
node index.js wi set-field <wi-url> <fieldRef> --body-file <path> --from-markdown
node index.js wi set-field <wi-url> <fieldRef> --body-file <path> --verify [--against <path>]
node index.js wi set-field <wi-url> <fieldRef> --body-file <path> --dry-run
node index.js wi set-field <wi-url> <fieldRef> --body-file <path> --attach-images   # local <img> → attachment url
node index.js wi set-field <wi-url> <fieldRef> --allow-empty       # clear a field
node index.js wi set-field <wi-url> <fieldRef> --body-file <path> --allow-hidden   # write a field the form hides (on purpose)
```

> **`--attach-images` — prints inside a field.** A body that points at a local file
> (`<img src="./print.png">`, or `![alt](./print.png)` with `--from-markdown`) is **refused**
> without the flag: Azure cannot reach a file on this machine and would store a broken picture
> without any error. With it, before anything is written, every image is checked (type, name,
> size, item attachment count). A file whose name matches an existing attachment is downloaded
> and compared byte for byte: identical bytes reuse that attachment, so a re-run adds no copy;
> different bytes stop the write (rename the file or `wi detach` the old one). Then the new
> files are uploaded **and linked** to the item (an unlinked blob is collected by Azure), and each
> `src` becomes the attachment url with the project **name**. That is the form a field renders.
> Relative paths resolve against the `--body-file` folder. `--dry-run` lists what would be
> attached or reused and uploads nothing; `--verify` and the render guard see the final urls.
> A comment takes the same attachment url with `wi comment --attach-images` (or base64 by default
> for a Markdown body; see [Add a comment](#add-a-comment-to-a-work-item)).

> **`--from-markdown` — author in Markdown, store field HTML.** Converts the body with the
> **`field` profile**: no `style=` attribute anywhere and every pipe table rendered as a `<ul>`,
> because the work-item form strips inline styles and renders tables inconsistently. This is a
> *different* profile from the one `wi comment` uses (which keeps a styled `<table>` — the
> discussion pane renders that fine). Same source, two surfaces, two outputs.
>
> **Links:** `[text](https://…)` becomes `<a href>` (in both profiles), and an inline
> `<a href="https://…">text</a>` written in the Markdown is kept as a tag instead of being escaped
> into visible text. Only `http(s)` and `mailto` targets become links; anything else stays as text
> and the guard below reports it. A link written inside a code span stays literal.
>
> **A multi-line field write that still carries raw Markdown is refused**, before the request is
> sent and before a `--dry-run` preview claims success. The check runs in `lib/workitem.js`
> (`assertRenderableFieldValue`), not in the CLI, so a one-off script calling `setField` /
> `createWorkItem` directly is covered too — a guard that only exists one layer above the API is
> a guard that scripts skip. It rejects inline `style=`, `<table>`, raw Markdown
> headings/bold/bullets/numbered lists/inline code/links, code fences, plain-text paragraphs with
> no tag at all (the form joins the lines) and emoji, and each rejection names a remedy. Single-line
> values are never inspected. Override with `--force` (CLI) or `{ force: true }` (lib) once you
> have decided the body is right as-is.

##### `--verify` — refuse a rewrite that loses a fact

```bash
# Compare the draft against the field's CURRENT live value
node index.js wi set-field <wi-url> Custom.RootCause --body-file ./draft.html --verify

# Compare against a local baseline instead (an offline report, a wiki page)
node index.js wi set-field <wi-url> Custom.RootCause --body-file ./draft.html \
  --against ./previous.html
```

A rewrite that reads better can silently drop a number, a quoted value, a link or a
`!id`/`#id` reference. Prose review does not catch that; a machine comparison does. Facts
are compared as a **multiset** over four categories — numbers, `!id`/`#id` references,
links, and `"quoted"` spans — with HTML stripped from both sides, so a pure markup change
is not read as a content change. Losing one of three identical numbers still fails.

The verdict goes to stderr:

```
verify "Custom.RootCause": 4120 -> 3980 chars
  ✗ numbers present now and missing from the draft: 500, 22838
  ✗ table — tables render inconsistently — use a <ul> list.
```

Nothing is written on a failed verdict; `--force` proceeds anyway.

> ⚠️ **The history cut.** The *current* value of a field is stored and returned whole —
> values past 10 000 characters are common. What Azure cuts is the **history**:
> `/revisions/{n}`, `/updates` (`oldValue`/`newValue`) and `?asOf=` return a long text cut at
> exactly **8192 characters** (characters, not bytes). The live baseline `--verify` reads is
> therefore always complete. An `--against` baseline at exactly 8192 characters may have been
> copied out of the history, so fact-loss checking is **skipped** for it and said so loudly.
> `wi updates --all-fields` marks such values `[cut at 8192 chars by the history]`. Keep a full
> copy before overwriting a long field: the history will not give it back.

##### Always-on content checks

Every `wi set-field` (dry-run included) also refuses, before writing:

- **a broken generated block** — another tool owns a block inside the field, written between
  two visible marker lines, and reads it back later. The live value has the block and the draft
  drops it, or the draft duplicates it, loses one marker or reverses them. Write around the
  block, never through it. The markers are configured, not built in: list them under
  `generatedBlocks` in `~/.azure-connector.json`, or in a `generated-blocks.json` next to
  `index.js` (for a team that ships the tool with its markers). Both lists are merged; with
  neither, there is nothing to check.

  ```json
  { "generatedBlocks": [
      { "name": "triage", "start": "[triage-bot] generated block start", "end": "[triage-bot] generated block end" }
  ] }
  ```
- **text shaped like personal data** — CPF, phone number, bare 11-digit number, e-mail. A field
  is a document; real personal data of a customer or employee does not go into it (LGPD).
  Ids, versions (`20261112.4-rc`), `Migration…` names, dates, GUIDs and links are ignored. Only
  the kind and the count are printed, never the matched text.

`--force` proceeds once you have checked it is test data or the block change is intended.

Examples:
```bash
node index.js wi layout https://dev.azure.com/contoso/MyBoard/_workitems/edit/65130
#   "Root Cause"  ->  Custom.RootCause
#   "Test Reproduction Steps"  ->  Microsoft.VSTS.TCM.ReproSteps
node index.js wi set-field https://dev.azure.com/contoso/MyBoard/_workitems/edit/65130 \
  Custom.RootCause --body-file root-cause.html
```

> Long-form fields like `Microsoft.VSTS.TCM.ReproSteps` and rich-text `Custom.*` controls are
> **HTML** fields — confirm with `GET /_apis/wit/fields/<ref>` → `type: html`. Write HTML for
> these: Markdown written into an HTML field is stored literally and its special chars get
> escaped (e.g. `"` → `&quot;`), so it renders as raw text.
> Check the field type (`wi layout` shows the control, or inspect an existing value with
> `wi field`) before writing, so your formatting renders instead of showing as literal text.

---

#### List work item comments

```bash
node index.js wi comments <wi-url>           # rendered, with [1]/[2] display indices
node index.js wi comments <wi-url> --ids      # one line per comment: id=<n> author date (newest first)
node index.js wi comments <wi-url> --raw      # dumps the raw HTML source of each comment
```

Lists all comments with author and date. Use `--ids` to get the real comment IDs needed by
`wi edit-comment`, and `--raw` to retrieve the exact HTML before editing it.

---

#### Add a comment to a work item

```bash
node index.js wi comment <wi-url> --body-file ./update.html --html
node index.js wi comment <wi-url> --body-file ./update.md
node index.js wi comment <wi-url> --body-file ./root-cause.html --field Custom.RootCause  # route into a field instead
node index.js wi comment <wi-url> --body-file ./update.html --as-comment                 # post even though fields exist
node index.js wi comment <wi-url> --body-file ./update.md --mention creator,ana@example.com  # @mention people (they get notified)
node index.js wi comment <wi-url> --body-file ./demo.html --html --attach-images          # local <img src="./shot.png"> attached to the item
```

**Pictures.** A local picture in a Markdown body (`![alt](./shot.png)`) is inlined as base64 by
default; base64 costs 4/3 of the file against the 65,536-character comment cap, so a few
screenshots overflow it. With `--attach-images` (`wi comment` and `wi edit-comment`) each local
picture, in HTML (`<img src="./shot.png">`) or in Markdown, is attached to the work item and its
`src` points at the attachment, exactly as `wi set-field --attach-images` does: every file is
checked before any upload, an attachment with the same name and bytes is reused (a re-run adds
no copy), and a Markdown body is converted and sent as HTML. Without the flag an HTML body with a
local `src` is refused. Measured on a live item: the attachment url is accepted in a comment with
the project name, the project GUID or no project segment. `--attach-images` cannot be combined
with `--field` (use `wi set-field --attach-images`).

Work item comments require `--body-file` — Markdown, or HTML with `--html`. Inline text arguments are not supported.

A body is read one of three ways. `--html` stores the file as written (the same contract as
`wi set-field`, which never converts unless told to); `--markdown` converts it even if it starts
with a tag. With neither flag the body is classified: one that **starts** with a tag and **ends**
with a tag — closing (`</ol>`), void (`<img ...>`, `<br>`) or self-closing (`<hr/>`), HTML
comments ignored at either end — and carries no Markdown (`##`, `- `, `1. `, `| |` rows,
fences, `**bold**`, `[link](url)`) outside `<pre>`/`<code>`/`<style>`/`<script>` is HTML and stored as written; one
that does not start with a tag is Markdown; one that starts with a tag but is neither (loose text
at the end, `<b>x</b> and **y**`) is **refused before any write**, asking for `--html` or
`--markdown`. A whole HTML page (`<!DOCTYPE>`, `<html>` or `<head>` first) is refused too unless
`--html`: measured on a live item, Azure drops `<!DOCTYPE>` and `<script>` from a comment but keeps
`<head>` and `<style>` blocks as written, so the stored text is not the page a browser shows.
`--from-markdown` on `wi set-field` and `wi create --body-field` reads the body the same way and
refuses an ambiguous body or a whole page before any request (drop the flag to store HTML as written). An HTML body whose `<img src>` points at a local file is refused too (attach the
file with `wi attach` and use its url, or write Markdown `![alt](./file.png)` to inline it as
base64). After the write the stored comment is read back: if a body sent as HTML comes back with
its tags escaped (`&lt;h2&gt;`), the command exits **1** and says so instead of reporting success.

##### Mentioning people (`--mention`)

A typed `@Name` in the body is plain text: it notifies nobody. `--mention` (on `wi comment` and
`wi edit-comment`) adds a first paragraph with real mentions — the anchor Azure itself writes,
`<a href="#" data-vss-mention="version:2.0,<identity id>">@Name</a>` — which is what sends the
notification. It takes a comma-separated list; each entry is:

- `creator` — the item's `System.CreatedBy`;
- `assignee` — the item's `System.AssignedTo` (refused when the item is unassigned);
- an email or a name — looked up in the organization's identities (vssps). It must match exactly one
  active identity; zero or several matches stop the command before anything is posted.

The same person reached twice is mentioned once. After the write the comment is read back, and the
command prints `Mentioned: <name> (<entry>)`; if Azure dropped an anchor it says so and exits 1.
`--mention` is refused with `--field` (a form field notifies nobody). An edit that adds a mention
may not notify: to be sure the person is told, post a new comment.

##### The project comes from the item, not from your config

`wi comments`, `wi comment`, `wi edit-comment` and `wi delete-comment` resolve the project from
the work item's **Area path** root, exactly like `wi attach`, and print a note when that differs
from the project you passed or have saved. An explicit `--project` still wins.

This is not cosmetic. A work item id is unique across the org, so Azure happily answers a comment
call sent through the *wrong* project's endpoint — and then resolves anything the body references
inside that wrong project. A comment carrying an attachment url used to die with
`Sequence contains no elements` **after** storing the comment, because the attachment lived in the
item's real project. The same mismatch also made the field-routing gate read the wrong project's
work-item type definition.

##### A failed comment write may already have been written

Azure can fail a comment POST/PATCH *after* it stored the text. Believing the error and retrying
posts the same comment twice. So on failure both calls re-read the item and say so:

```
HTTP 400 Bad Request
...
The comment WAS stored anyway (id 185980) — Azure failed after writing it.
Do NOT retry, that posts a duplicate. Edit it with "wi edit-comment 66360 185980 --body-file <path>"
or remove it with "wi delete-comment 66360 185980 --yes".
```

The check matches on a tag-stripped fingerprint of the body, because Azure rewrites attachment
urls inside the HTML it stores.

##### Images

Two ways to put a picture in a comment or a long-form field. Both are supported here.

**By attachment (preferred).** `wi attach` prints the url to use:

```bash
node index.js wi attach <wi-url> ./shot.png --yes
# Attached "shot.png" to #66360 — 17807 bytes, 3 relation(s) on the item now.
# https://dev.azure.com/acme/c2d5f3a7-…/_apis/wit/attachments/d165eb1a-…
#
# To show it inside a comment or a field, use this url (the one above carries the
# project guid, which a comment body refuses):
# https://dev.azure.com/acme/Platform/_apis/wit/attachments/d165eb1a-…?fileName=shot.png
```

Then reference it: `![alt](<that url>)`. Full resolution, and it costs the body nothing.

> ⚠️ **The project segment must not be a guid.** This is the whole trap, and it is not
> documented anywhere: a comment body carrying
> `…/{projectGuid}/_apis/wit/attachments/{id}` answers HTTP 400 (`Sequence contains no
> elements`, or `TF401349`) **after** storing the comment, with the tag escaped and the query
> string stripped. The *same attachment* referenced with the project **name**, with no project
> segment, or as a site-relative path is accepted and rendered. And the guid form is exactly what
> Azure hands back from the upload — so `wi attach` prints the usable one for you.
>
> Measured on a live work item on 2026-09-23, holding everything else constant: api-versions `7.0-preview.3`
> and `7.1-preview.4`, `format=html` and `format=markdown` on the query (the parameter the
> official *Add Work Item Comment* reference documents), markdown and raw HTML. Only the project
> segment changes the outcome. A control with the same request and no attachment url returns 200.

**By base64.** `![alt](./shot.png)` reads the local file and embeds it as a `data:` URI; the note
on stderr says what it cost. Useful when the picture should not also be an attachment.

```bash
node index.js wi comment <wi-url> --body-file ./update.md
# note: embedded ./crop.png — 17807 bytes on disk, 23744 as base64.
```

> ⚠️ **Base64 has a ceiling, and overflowing it is silent.** It costs 4/3 of the file, and a
> comment body is capped at **65.536 characters** — measured, 65.461 kept its image, 65.596 lost
> it. Over the cap Azure does **not** fail: it drops the `src` and saves `<img alt="…">`, so the
> comment looks posted and has no picture. `wi comment` / `wi edit-comment` refuse an oversized
> body for that reason. To fit a screenshot, crop it and cut the palette —
> `ffmpeg -i in.png -vf "crop=W:H:X:Y,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse" out.png`
> took a 126 KB capture to 17,8 KB.

**Fields behave differently from comments**, so pick per surface:

| | attachment url | `data:` base64 |
|---|---|---|
| **long-form field** (Description, Causa Raiz, …) | ✅ any form, guid included | ❌ `TF401324: Value … is too long` — loud, nothing written |
| **comment** | ✅ project **name** / no project · ❌ project **guid** | ✅ up to 65.536 chars of body |

##### Field-routing gate

Analysis (root cause, solution, requirements) belongs in a work item's **dedicated
custom fields**, not in a loose comment. So `wi comment` runs a pre-flight check: if the
target WI has long-form custom fields (rich-text / multiline `Custom.*` controls such as
`Root Cause` → `Custom.RootCause` or `Implemented Solution` →
`Custom.ImplementedSolution`), it **lists them and stops without posting**:

```
Work item #1234 (Bug) has content fields that may be the right home for this text:

  "Root Cause"            ->  Custom.RootCause            [empty]
  "Implemented Solution"  ->  Custom.ImplementedSolution  [empty]

Root-cause / solution / analysis usually belongs in a field, not a comment. Choose one:
  --field <ref>    put this body into that field (e.g. --field Custom.RootCause)
  --as-comment     post it as a plain comment anyway
```

Then decide explicitly:

- **`--field <ref>`** — route the `--body-file` into that field (same as `wi set-field`, one call).
- **`--as-comment`** (alias `--force`) — post it as a plain comment anyway (progress notes, QA
  instructions, discussion — content that genuinely *is* a comment).

Work items with no long-form custom fields (most Tasks/PBIs) post with no friction. The check is
**generic** — it reads the WIT's form layout via the process API, so it works on any work item type
in any project and any process. If the layout can't be fetched, the check is skipped rather than
blocking a legitimate comment. This makes the routing decision **tool-enforced and agent-agnostic**:
every caller is confronted with the field options, instead of relying on remembering them.

Azure DevOps renders WI comments as **HTML**. The tool accepts either an HTML file (`--html`) or a Markdown file; Markdown is converted to HTML automatically. For polished delivery notes, write HTML directly and pass `--html`. For quick updates, Markdown is fine.

##### HTML formatting reference

Use these tags when writing HTML directly:

- **Line breaks:** use `<br>` (not bare newlines; they collapse in the rendered view).
- **Headings:** use `<h2>` and `<h3>` instead of Markdown `##`/`###`.
- **Bold:** use `<strong>`.
- **Inline code / field names / paths:** use `<code>`.
- **Code blocks:** use `<pre><code>...</code></pre>`.
- **Lists:** use `<ul>` + `<li>`.
- **Dividers:** use `<hr>`.
- **Pull-request links:** in work items, the `!id` shorthand does **not** auto-link. Use an explicit `<a>` tag:
  ```html
  <a href="https://dev.azure.com/contoso/Contoso%20Labs/_git/my-repo/pullrequest/21412"><strong>!21412</strong></a>
  ```
- Work items and changesets *do* auto-link with `#id`, so plain `#id` is fine in prose.

##### Markdown convenience

If you pass a Markdown file via `--body-file`, it is converted to HTML automatically. The conversion supports headings, bold, inline code, fenced code blocks, lists and horizontal rules. It is intended for quick updates; for polished delivery notes, prefer writing HTML directly.

> **Note:** Markdown is converted to HTML. An HTML file passes through unchanged (newlines normalized) with `--html`, or without a flag when it starts and ends with a tag and has no Markdown in it; a body that starts with a tag but is not clean HTML is refused until you choose `--html` or `--markdown`.

---

#### Edit a work item comment in place

```bash
# find the comment id first
node index.js wi comments <wi-url> --ids
node index.js wi edit-comment <wi-url> <commentId> --body-file ./update.html --html
node index.js wi edit-comment <wi-url> <commentId> --body-file ./update.md
```

Edits require `--body-file` with Markdown, or HTML with `--html` (same rules and read-back check as `wi comment`). Inline text arguments are not supported. Get `<commentId>` from `wi comments --ids`, and grab the current HTML with `wi comments --raw` so you can edit it minimally. Preserve the same HTML tags listed above.

---

#### Delete a work item comment

```bash
node index.js wi delete-comment <wi-url> <commentId> [--yes]
```

Removes one of **your own** comments (Azure soft-deletes it — it disappears from the thread view).
Without `--yes` it prints the comment and writes nothing; a comment another identity wrote is refused. Get
`<commentId>` from `wi comments --ids`. Useful when content was moved into a structured
custom field (e.g. `Root Cause` / `Implemented Solution` via `wi set-field`) and the loose
comment is now redundant. Prefer custom fields over comments when the work item type exposes
them — run `wi layout` first to discover the field reference names.

---

#### Change a work item's state

```bash
node index.js wi set-state <wi-url> "Code Review"
node index.js wi set-state <wi-url> "Done" --field "Custom.Outcome=Fixed" --field "System.AssignedTo=dev@example.com" --dry-run
```

`--field <Ref>=<value>` (repeatable) sends the fields a transition requires in the same PATCH as the state.

Sets `System.State`. The value must be one of the states that work item type actually defines
(a custom process can name them anything — `To Do`, `In Progress`, `Code Review`, `Done`, …)
or the API rejects it. A rejected transition is preflighted and reports the blocking field
and its allowed values rather than a bare rule error.

---

#### Link a pull request to a work item

```bash
node index.js wi link-pr <wi-url> <pr-url> [--yes]
```

Adds an ArtifactLink relation from the work item to an existing PR (the same link
`pr create --work-items` creates at creation time). Previews unless `--yes`; a PR already linked is left alone. Resolves the PR's project/repo ids
automatically. Works across projects in the same org.

---

#### Link two work items

```bash
node index.js wi add-link <wi-url|id> <target-url|id>                    # dry-run: Related
node index.js wi add-link 68619 67781 --yes                               # Related (default)
node index.js wi add-link 68619 67484 --type parent --yes                 # also child, predecessor, successor, duplicate, duplicate-of
node index.js wi add-link 68619 67781 --comment "twin item" --yes         # comment shown on the link
```

Adds a work item → work item relation. `wi create --parent` covers only the parent at creation
time; this covers every link type afterwards. **Dry-run unless `--yes`.** Idempotent: an
existing link of the same type to the same target is reported and nothing is written. Refuses a
self link and a second parent (a work item has only one). Ids are org-level, so a bare id works
across projects; a URL takes the org from the URL.

##### Same-level hierarchy guard

A parent and a child on the **same backlog level** — a Bug under a Product Backlog Item when the team
manages bugs as requirements, a Task under another Task type — are stored by Azure without error.
The sprint backlog then hides both, blocks reordering for everyone and shows *"There is same
category hierarchy on this backlog"*. So every parent/child link the CLI writes (`add-link --type
parent|child`, `relink --to parent|child`, `wi create --parent`, `create-task`, `create-tasks`) is
checked first against the project's backlog configuration, preview included, and refused with
exit 1:

```
ERROR: Refusing to make the new Bug a child of #1180 (Product Backlog Item): both are on the
"Backlog items" backlog level (bugs are managed as requirements on this team). ...
```

Link a Bug to the item it came from as `related`. `--allow-same-level` skips the check when the
hierarchy is intended; `--team <t>` reads that team's configuration (bugs-as-requirements is a team
setting; the default team is used otherwise).

#### Change or remove a link

```bash
node index.js wi relink 1201 1180 --to related              # dry-run: parent → related
node index.js wi relink 1201 1180 --to related --yes
node index.js wi relink 1201 1180 --to related --type parent --yes   # several links to 1180: pick one
node index.js wi unlink 1201 1180 --yes                     # remove the only link to 1180
```

`relink` turns one existing link to the target into another type; `unlink` removes it. Each is
**one** PATCH that first tests the item's revision (unchanged revision = same link at that position), so an item edited since it
was read is left untouched (re-run). With several links to the same target, `--type` picks the one
to change, otherwise the call is refused and lists them. Only work item links are touched — PR,
commit, attachment and hyperlink relations never are. **Dry-run unless `--yes`.** This is the repair
for a same-level hierarchy that is already on the board: `wi relink <bug> <pbi> --to related --yes`.

---

#### Create a work item of any type

```bash
node index.js wi create --project <p> --type "<Work Item Type>" --title "<t>" \
  [--body-file <path> [--from-markdown]] [--desc "<text>"] \
  [--area "<path>"] [--iteration "<path>"] [--assignee <email>] [--activity <name>] \
  [--body-field <Ref>] [--field <Ref>=<value>]... [--no-validate] [--no-preflight] \
  [--parent <id> [--allow-same-level] [--team <t>]] [--yes]
```

`create-task` only makes Tasks, and only under a parent. `wi create` opens a Product
Backlog Item, Bug, Feature or any other type the process defines, with the previews and guards
`raw` does not have. `--parent` goes through the same-level hierarchy guard above.

- **Previews unless `--yes`.** Without it the resolved plan (org, project, type, title and
  every field) is printed and nothing is created.
- The body (`--body-file`, or `--desc` inline) goes to `System.Description`, or to the field
  named by `--body-field <Ref>` (some processes keep a Bug's body in
  `Microsoft.VSTS.TCM.ReproSteps`). With `--from-markdown` it is converted with the `field`
  profile, nested lists included.
- **`--field <Ref>=<value>`, repeatable,** sets any other field — the custom fields a process
  makes required included. The value is cut at the first `=`, so it may contain `=`. A field
  that has its own flag (`--title`, `--area`, the body…) is refused here so the two never
  disagree.
- **Picklist values are checked before anything is written.** For each `--field`, the field's
  definition is read from the type: a value outside its allowed values is refused with the
  list; a value that differs only in case is stored with the list's spelling (the preview says
  so); a field the type does not have is refused. `--no-validate` skips these reads.
- **The preview runs Azure's rules.** The exact patch is sent with `validateOnly=true`, which
  creates nothing. A required field left out (`TF401320`) stops the preview with the fields
  named, missing ones first, each with its accepted values and the `--field` that adds it. The
  same explanation is printed if the create itself is refused (`--no-preflight` skips the
  check; a transport error only warns).
- **The render guard and the personal-data check run before the preview,** on every field
  (title, body and each `--field`). Raw markdown is refused, and so is text shaped like a CPF,
  phone or e-mail — only the kind and count are printed (`--force` once you checked it is test
  data). Person fields (`System.AssignedTo`…) are not checked: an e-mail is their value.
- `--parent <id>` links the new item as a child of `<id>`.

```bash
node index.js wi create --project Platform --type "Product Backlog Item" \
  --title "Bulk transfer of cards" --body-file ./pbi.md --from-markdown \
  --area 'Platform\Team A' --iteration 'Platform\Sprint 12' --assignee dev@contoso.com
# DRY RUN — nothing was created. Re-run with --yes to create.
```

A Bug in a process with required custom fields, body in Repro Steps:

```bash
node index.js wi create --project Platform --type Bug --title "Report filter shows the generic error" \
  --body-file ./bug.md --from-markdown --body-field Microsoft.VSTS.TCM.ReproSteps \
  --field Custom.Customer="Acme" --field Custom.Severity=Normal --field Custom.Module=Reports
# Azure refuses this Bug — nothing was created.
#
#   missing: Product (Custom.Product)
#     accepts: "Platform", "App"
#     add: --field Custom.Product="<one of the values above>"
#
# ERROR: 1 field(s) missing, 0 refused — re-run with the flags above.
```

---

#### Create a child Task

```bash
node index.js wi create-task <parent-url> "<title>" \
  [--estimate <hours>] [--desc "<text>"] [--assignee <email>] [--activity <name>] [--field <Ref>=<value>]... [--yes]
```

**Previews unless `--yes`** (since 2026-10-27 — it used to create on the spot, and an agent
that only meant to check left a Task behind).

Creates a `Task` linked as a child (`System.LinkTypes.Hierarchy-Reverse`) of the
parent work item (PBI/Bug). The new Task **inherits the parent's Area Path,
Iteration Path, and Assignee** unless `--assignee` overrides it.
The Task is created in the **parent's own project** (`System.TeamProject`), also for a bare
id: until 2026-11-11 a bare id created it in the configured default project (`create-tasks` too),
which put the child in another project or failed with an Activity "not in the list of supported
values" from that project's process.

- `--estimate <hours>` sets both `OriginalEstimate` and `RemainingWork` (hours).
- `--field <Ref>=<value>` (repeatable; on `create-tasks` it applies to every Task) sets any
  other field, with the same picklist check and content checks as `wi create`.
- `--desc "<text>"` sets `System.Description`.
- `--activity <name>` sets `Microsoft.VSTS.Common.Activity`. **Defaults to `Development`**
  because some processes have a rule that makes Activity required —
  creating a Task without it fails with `TF401320: Rule Error for field Activity`.

Example — break a PBI into child tasks:
```bash
node index.js wi create-task https://dev.azure.com/contoso/MyBoard/_workitems/edit/64898 \
  "[A] BillingJobService: TimerTrigger" --estimate 4 --desc "Create the TimerTrigger function..." --yes
```

#### Create the Tasks of a plan

```bash
node index.js wi create-tasks <parent-url|id> --plan <file.json> [--assignee <email>] [--activity <name>] [--yes]
```

Breaks a PBI into estimated Tasks from one file. The plan is a list of tasks, or an object
keyed by parent id, so one file can carry a whole Feature:

```json
{
  "69426": [ { "title": "[DEV] T1 · Contrato", "hours": 4, "desc": "..." } ],
  "69427": [ { "titulo": "[DEV] T1 · Serviço", "horas": 6 } ]
}
```

- `title`/`titulo` is required; `hours`/`horas` fills `OriginalEstimate` and `RemainingWork`;
  `desc`, `activity` and `assignee` are optional per task (`--assignee`/`--activity` are the default).
- The whole plan is checked before the first create; a bad entry rejects the plan with nothing created.
- With `--yes` the Tasks go in order and the run stops at the first failure, listing what was
  already created, so a re-run takes only the rest.
- **Previews unless `--yes`.**

---

#### Set / update an estimate

```bash
node index.js wi set-estimate <wi-url> <hours>
node index.js wi set-estimate <wi-url> <hours> --dry-run   # validated by the board, nothing written
```

Sets `OriginalEstimate` and `RemainingWork` (hours) on an existing work item. Before the
PATCH (and before the dry-run preview) the same hours guard as `wi complete` runs: a type
without `OriginalEstimate` is refused, a type without `RemainingWork` gets `OriginalEstimate`
only, and the board validates the exact PATCH. `--no-preflight` skips the guard.
Use this instead of an inline `node -e` PATCH — the PAT stays inside the tool and is
never exposed on the command line (inline PATs get blocked as credential leaks).

> ⚠️ **This is the *opening* move, not the closing one.** `set-estimate` writes
> `OriginalEstimate` + `RemainingWork` — it never touches `CompletedWork`, despite a name that
> reads like it might. To **close** a task use `wi complete <wi-url|id> --hours N --state "Done"`, which sets
> `CompletedWork = N`, `RemainingWork = 0` (or empty, see below) and the state in one PATCH. Boards that require `CompletedWork` to reach
> `Done` (`Task`, and `Bug Task`) will reject the transition if you only ran `set-estimate`.

---

#### `wi complete` — close a task with the work it took

```bash
node index.js wi complete <wi-url|id> --hours 6                          # hours only, state unchanged
node index.js wi complete <wi-url|id> --hours 6 --state "Done"           # hours and state, one PATCH
node index.js wi complete <wi-url|id> --hours 6 --state "Done" --assignee someone@example.com
node index.js wi complete <wi-url|id> --hours 6 --dry-run                # validated by the board, nothing written
```

Sets `CompletedWork = n` and `RemainingWork = 0` — the closing move to `set-estimate`'s
opening one. When the preflight shows the board rejects any value in `RemainingWork`
(`TF401320 … InvalidNotEmpty`, e.g. a `Done` that keeps it empty), the field is left out of the
PATCH and stays empty; the output says so. A board that gates `Done` on `CompletedWork` rejects the transition until this
has run.

**The state moves only with `--state`.** Without it the command records the hours and the
task stays in its current state; stderr says so. With `--state`, the hours, the optional
`--assignee` and the state are sent in **one** PATCH after the same rule preflight as
`wi set-state` — two calls would leave the hours written and the state refused. Some boards
refuse `Done` on a Task with nobody assigned (`TF401320`, Assigned To); the rejection then
names `--assignee`.

**The hours guard runs with or without `--state`.** The item is read for its type and its
project (Area path root), and the type's fields are listed:

- A type **without `CompletedWork`** is refused (exit 1, nothing written). Some processes log
  hours only on a child Task (a Bug with an effort field and no `CompletedWork`); the message
  names the type, the project and the field, and the route:
  `wi create-task <id> "<title>" --estimate <h> --yes`, then `wi complete <task-id> --hours <h> --state "Done"`.
- A type **without `RemainingWork`** gets `CompletedWork` only, and the output says so.
- Then the exact PATCH goes to the board with `validateOnly=true`. A rejection writes nothing.

`--dry-run` runs after both checks and says `(validated by the board)`: it never promises a
write the board would refuse. `--no-preflight` skips the guard — no read, the PATCH as given.

> Pass `--hours 0` when the task was closed without delivery. The record should not claim
> work that did not happen.

---

#### `wi missing` — which fields the form declares but the item never answered

```bash
node index.js wi missing <wi-url|id>            # custom long-form controls (default)
node index.js wi missing <wi-url|id> --all      # every control on the form
node index.js wi missing <wi-url|id> --json
```

The API omits empty fields entirely, so `wi fields` cannot answer "what is unanswered?" —
this joins the **form layout** to the current values and reports three states:

```
#1234 (Bug) — 2 answered, 1 empty, 1 placeholder.

EMPTY:
  "Implemented Solution"  ->  Custom.ImplementedSolution

PLACEHOLDER (counts as filled on the board, says nothing):
  "Root Cause"  ->  Custom.RootCause
```

`placeholder` is reported separately on purpose: a field holding a lone `.`, `-`, `n/a`,
`tbd` or `none` reads as filled everywhere else on the board while saying nothing.

---

#### List attachments

```bash
node index.js wi attachments <wi-url>
```

Output: index, name, comment, download URL for each attachment.

---

#### Attach a file

```bash
# Preview only — nothing is uploaded
node index.js wi attach <wi-url|id> ./report.pdf

# Actually attach it, with a comment describing what it is
node index.js wi attach 66360 ./report.pdf --comment "Analysis of 2026-09-17"  --yes

# Store it under a different name on the item
node index.js wi attach 66360 ./out/final.pdf --name "Royalties-66360.pdf" --yes
```

An upload is a write everyone watching the item sees, and removing the link (`wi detach`)
does not remove the blob, so the command **previews unless `--yes`** — the preview names the
target item, the resolved project, the byte count and the attachments already there.

Two behaviours worth knowing:

- **The project comes from the work item, not from your config.** A bare id would
  otherwise resolve to whatever `config --project` was last set to, and uploading the
  blob under one project while the item lives in another fails confusingly. The command
  reads the item's `System.AreaPath` and uses its root; `projectSource` in the preview
  says which it used.
- **A name already on the item is refused.** Azure accepts duplicate attachment names
  without complaint, and then `wi download <name>` silently resolves to whichever copy
  comes first. Rename with `--name`, or pass `--allow-duplicate` when you really do
  want two.

Refused before any bytes are sent: a missing file, a directory, a 0-byte file (Azure
stores it and the item shows an attachment that downloads as nothing), a file over
**60 MB**, and an item that already holds **100** attachments. Those last two are Azure
DevOps Services limits and are not raisable, so spending the upload first only buys a
rejection. (The 130 MB in the REST reference is the chunked-upload threshold, not the
attachment cap — it applies to an on-prem Server whose limit was raised.)

Also refused: `--name` on `wi download`, where the selector is positional. Left
accepted-and-ignored it would silently fetch a different file.

| Flag | Effect |
|---|---|
| `--yes` | Actually upload. Without it the command previews and exits 0. |
| `--name <n>` | Name on the work item (default: the file's basename). |
| `--comment "<text>"` | Attachment comment, shown next to the name in `wi attachments`. |
| `--allow-duplicate` | Permit a name that is already attached. |
| `--json` | Print `{ id, url, name, relations }` instead of the human line. |

---

#### Remove an attachment

```bash
# Preview only — nothing is removed
node index.js wi detach <wi-url|id> "report.html"

# Remove it, by exact name or by the 1-based index of `wi attachments`
node index.js wi detach 66360 "report.html" --yes
node index.js wi detach 66360 3 --yes
```

The usual reason is replacing a stale file: `wi detach` the old one, then `wi attach` the
new one under the same name. The command **previews unless `--yes`**; the preview names
the attachment, its comment and url, and the revision the item was read at.

What it does and does not do:

- **Only the link goes.** The file stays in the item's history and is still served at its
  url. Removing an attachment does not retract something that should never have been
  published.
- **The selector is required**, even when the item has one attachment, and two
  attachments with the same name are refused by name — pass the index instead.
- **The removal is pinned to the revision it was read at.** Azure removes relations by
  position, and positions shift when anyone adds or removes a link, so the PATCH carries a
  `test` of `/rev`. If the item changed in between, Azure rejects the whole patch and
  nothing is removed; read it again and repeat.
- **A picture shown in a field is reported.** When a field's HTML points at the
  attachment (an image pasted into the description, say), the command warns on stderr:
  that picture may stop showing once the link is gone. Comments are not checked.

| Flag | Effect |
|---|---|
| `--yes` | Actually remove. Without it the command previews and exits 0. |
| `--json` | Print the preview fields with the new `rev` and `attachmentsAfter`. |

---

#### Download an attachment

```bash
# Download by index (1-based)
node index.js wi download <wi-url> 1

# Download by exact file name
node index.js wi download <wi-url> "screenshot.png"

# Specify output directory
node index.js wi download <wi-url> 1 --out ./downloads
```

If the work item has only one attachment, the selector can be omitted.

---

#### `wi updates` — how the item moved (state history)

```bash
# Every System.State transition on one item
node index.js wi updates <wi-url|id> [--project <p>]

# Track a different field
node index.js wi updates <wi-url|id> --field System.IterationPath

# Discovery: every field every revision touched
node index.js wi updates <wi-url|id> --all-fields

# How long it sat in each state (the open one is measured to now)
node index.js wi updates <wi-url|id> --time-in-state

# When did it first/last reach a given state?
node index.js wi updates <wi-url|id> --entered "Ready for Test"

# Bulk: one TSV row per transition, across many items
node index.js wi updates --ids 61683,62845,63049 --project <p>
node index.js wi updates --ids @sprint-ids.txt --project <p> > transitions.tsv
```

| Flag | Meaning |
|---|---|
| `--field <ref>` | Field to track. Default `System.State`. |
| `--all-fields` | Every changed field, every revision. Use to find which field carries the signal. |
| `--time-in-state` | Spans per value, in days. The final span is open and measured against now. |
| `--entered "<v>"` | Just the first and last time the field took that value. |
| `--ids <a,b,c\|@file>` | Bulk mode. `@file` accepts ids separated by newlines, spaces or commas. Needs `--project`. |
| `--json` | Machine output for every mode above. |

**Why this exists.** A work item carries only its *current* state. Every question about the path it
took — cycle time, how often it bounced back, when it reached QA, whether it arrived before the
sprint ended — has to come from the revision feed, and there is no other way to get it.

Bulk output is a TSV (`id · at · from · to · by`) designed to be piped straight into `awk`/`sort`:

```bash
node index.js wi updates --ids @ids.txt --project <p> \
  | awk -F'\t' '$3=="Ready for Test" && $4=="In Test"' | wc -l
```

Two things the raw feed will trip you on, both handled here: a revision that rewrites a field with
the **same value** is not a transition (counting those inflates every total), and Azure stamps the
newest revision with a **year-9999** date meaning "still current", which is reported as no date
rather than making every open item look 8000 years old.

> Scope the call to the project the item lives in. The org-level `workItems/{id}/updates` endpoint
> can return a truncated history for an item that moved between projects — `--project` (or a
> configured default) avoids it.

#### `wi relations` — typed links on a work item (the ticket→code bridge)

Lists a work item's relations with the `vstfs:///` artifact URLs **decoded**: linked PRs,
commits and branches come back as usable ids (`pr 21308  repo=<repoId>`), not opaque URIs.
This is the first step of any ticket→code measurement — from here, `pr get` / `pr diff`
take over.

```bash
# One item, human-readable
node index.js wi relations 64891 --project Platform

# Only the PR links
node index.js wi relations 64891 --project Platform --type pr

# Bulk: one TSV row per relation (id, kind, target, repoId, name).
# Uses workitemsbatch ($expand=relations, errorPolicy omit): 200 ids per API call.
node index.js wi search --project Platform --json --wiql "SELECT [System.Id] FROM WorkItems WHERE …" \
  | jq -r '.[].id' > ids.txt
node index.js wi relations --ids @ids.txt --project Platform --type pr > links.tsv
```

Kinds: `pr`, `commit`, `branch`, `build`, `parent`, `child`, `related`, `duplicate`,
`duplicate-of`, `successor`, `predecessor`, `attachment`, `hyperlink`; an unknown `rel`
passes through verbatim rather than being dropped. `--type` takes a comma list of kinds.
Ids missing from the batch response (deleted, or living in another project) are reported
on stderr, never silently dropped — the same lesson as `wi updates --project`.

---

---

### `sprints` — Iterations and their dates

```bash
node index.js sprints <project> [--team <t>] [--filter <pattern>] [--depth <n>] [--current] [--json]

# Every iteration whose path matches
node index.js sprints Fabrikam --filter "Sprint Corp"

# Only the ones containing today
node index.js sprints Fabrikam --current

# One team's subscribed sprints, rather than everything defined in the project
node index.js sprints Fabrikam --team "Fabrikam Team"
```

| Flag | Meaning |
|---|---|
| `--team <t>` | Switch source: the flat list one team subscribed to, instead of the project tree. |
| `--filter <p>` | Case-insensitive regex; retried as a literal substring if it matches nothing. |
| `--depth <n>` | Tree depth. Default 4 (project → release → sprint → sub). |
| `--current` | Keep only iterations whose window contains today, boundaries inclusive. |
| `--json` | `[{ path, name, start, finish }]`. |

Alias: `iterations`.

Sprint **dates live here and nowhere else** — a work item carries only its `IterationPath` string,
so any "was this delivered inside the sprint?" question needs this command to supply the window.
Paths are printed backslash-separated exactly as `System.IterationPath` stores them, so a row can be
pasted straight into a WIQL `UNDER` clause.

> `--filter` tries regex first and falls back to a literal substring. That matters because a pasted
> path like `Fabrikam\2026\Sprint 1` is *valid* regex that silently matches nothing (`\2` is a
> backreference, `\S` is non-whitespace) — the fallback is what makes pasting a path work.

An undated node is normal, not an error: folders exist purely to group sprints and print as
`(undated)`.

---

### `build` — Pipeline build operations

List, inspect, **re-run** and **cancel** pipeline builds, and see an agent pool's queue. Generic across every project pipeline: a
re-run replays the source build's runtime variables (`parameters`) and `templateParameters`
verbatim — a pipeline **with** variables (e.g. `ui-customer`: `clientName`, `platformName`,
`deployMode`…) is replayed with those exact values; a pipeline **without** variables just
re-queues with none. Requires `--project` (or a configured default / `AZURE_PROJECT`).

```bash
# Recent builds on a branch (newest first)
node index.js build list --project Platform --branch features/1234-new-widget --top 10

# Filter by pipeline (name or numeric id) and/or repo; --json for raw objects
node index.js build list --project Platform --definition web-ui --repo web-ui --json

# Most-recent build matching the filters — full detail incl. its variables
node index.js build last --project Platform --branch features/1234-new-widget --definition web-ui

# Re-run the latest build on a branch with the SAME config/variables.
# Previews by default (dry run); add --yes to actually queue.
node index.js build rerun --project Platform --branch features/1234-new-widget --definition web-ui
node index.js build rerun --project Platform --branch features/1234-new-widget --definition web-ui --yes

# Re-run one specific build id
node index.js build rerun 40587 --project Platform --yes

# Re-run the same config against a different ref
node index.js build rerun 40587 --project Platform --branch releases/rc/202606_1 --yes

# Queue a FRESH run of a pipeline on a branch (pipeline defaults; no earlier build on the branch needed).
# Previews by default; --yes queues; --wait follows it and exits 1 unless it succeeds.
node index.js build queue --project Platform --definition web-ui --branch releases/rc/202606_1
node index.js build queue --project Platform --definition web-ui --branch releases/rc/202606_1 --yes --wait

# Wait for a build already queued (exit 0 only on "succeeded"; --timeout in minutes, default 60)
node index.js build wait 40588 --project Platform --timeout 30

# Cancel builds (previews by default; --yes cancels). --stages also cancels every stage not yet
# completed, even on a build already "completed": a stage or job whose custom `condition:` has no
# status function (succeeded(), not(canceled()), always()) is NOT cancelled with its build, and
# the jobs it already queued keep being handed to agents.
node index.js build cancel 40588,40590 --project Platform --stages
node index.js build cancel 40588,40590 --project Platform --stages --yes

# Read-only view of an agent pool: running jobs and the queue in hand-out order.
# Default pool "Azure Pipelines"; --builds marks where your builds sit; jobs whose build is
# already completed/cancelling are flagged GHOST.
node index.js pool queue --builds 40588,40590
node index.js pool queue --pool "Self-hosted Linux" --json
```

Notes:
- **`rerun` is a write** (it triggers CI). It previews the payload and does nothing unless you pass
  `--yes`.
- Without a `<buildId>`, `rerun` resolves the latest build matching `--branch`/`--definition`/`--repo`,
  fetches its full config, and re-queues it — so the new run picks up the branch's current HEAD.
- `--branch` accepts a short name (`features/x`) or a full ref (`refs/heads/features/x`).
- The Build REST API has no repo filter, so `--repo` narrows results client-side by repository name.

---

### `repo` — Repository metadata and refs

```bash
node index.js repo list [--project <p>] [--json]                        # omit --project only if no default is configured
node index.js repo get  <name|repo-url> [--project <p>] [--json]
node index.js repo refs <name|repo-url> [--filter heads/<b>] [--json]
```

These come up constantly in promotion and merge-back flows — resolve a repo's default branch before
targeting a PR, confirm a source branch exists before creating one, get the repo **id** (several
repo-property writes reject the name and only accept the id).

`repo get` prints exactly the fields callers use:

```
Web  (Fabrikam)
  id             abc-1234-…
  defaultBranch  main
  size           12286251 bytes
  disabled       false
  remoteUrl      https://…/_git/Web
  webUrl         https://…/_git/Web
```

**Does a branch exist?** Ask `repo refs` and read the count — an empty result is the answer:

```bash
node index.js repo refs Web --project Fabrikam --filter heads/release/2026-06
# 0 ref(s) …  → the branch does not exist
```

Gotchas:
- **`repo list` without `--project` sweeps the org only when no default project is set.** It falls
  back to the configured `project` (or `AZURE_PROJECT`), so on a configured machine it silently lists
  one project and a repo that lives elsewhere looks like it does not exist. Enumerate projects with
  `whoami`, then `repo list --project "<p>"` for each.
- **A wrong `--project` reads as "does not exist", never as "wrong project".** Repo names, pipeline
  definition names and bare PR/WI ids are all resolved *inside* a project:
  `repo get "<r>" --project <wrong>` → `HTTP 404 … TF401019: The Git repository with name or
  identifier <r> does not exist or you do not have permissions…`, and
  `build last --definition "<d>" --project <wrong>` → `No pipeline definition named "<d>" in project
  <wrong>`. Before concluding something was deleted, confirm which project owns it.
- **Changing a repo's default branch is a repo-property PATCH and needs the repo *id* in the URL,
  not the name** — by name the API returns a misleading `HTTP 400 "The request is invalid."` (not a
  404). Body: `{ "defaultBranch": "refs/heads/main" }`. Get the id from `repo get`. It also requires
  the Git **`RenameRepository`** ("Edit repository properties") permission on that repo — the *Code
  Full* PAT scope is not enough if the identity lacks the ACL (fails `403 TF401027`).
- **Bulk creation/linking** (`pr create`, `wi link-pr`) is one-at-a-time. For fan-out — one PR per
  repo across a sprint's release branches — script over `lib/`, reusing the transport and the
  configured PAT so the secret never reaches a command line:

```js
// require by absolute path to your azure-connector folder (<AZC>), or a path relative to your script
const { request } = require('<AZC>/lib/api.js');
const { loadConfig } = require('<AZC>/lib/config.js');
const cfg = loadConfig(); const base = `${cfg.baseUrl}/${cfg.org}`;
const enc = encodeURIComponent;

// active PRs source->target (dedup before creating)
const prs = await request(`${base}/${enc(project)}/_apis/git/repositories/${enc(repoName)}/pullrequests?searchCriteria.status=active&searchCriteria.sourceRefName=${enc('refs/heads/'+src)}&searchCriteria.targetRefName=${enc('refs/heads/'+tgt)}&api-version=7.1`, { pat: cfg.pat });
```

---

## Agent recipes — measuring a team from the board

Three end-to-end pipelines. Every step is a **read**; nothing here writes to Azure DevOps. Measure
per sprint and per demand — the numbers below are about a *process*, and none of them are a
per-person productivity metric.

**1. Throughput by month and work-item type.** Did the queue actually grow, and of what?

```bash
node index.js wi search --project "<project>" --json --fields System.WorkItemType,System.State,Microsoft.VSTS.Common.ClosedDate \
  --wiql "SELECT [System.Id] FROM WorkItems
          WHERE [System.AreaPath] UNDER '<project>\\<area>'
            AND [System.State] = 'Done'
            AND [Microsoft.VSTS.Common.ClosedDate] >= '2025-09-01'" \
  > done.json
# then group by month × type
```

A field trap worth knowing: the closed date lives in `Microsoft.VSTS.Common.ClosedDate`.
`System.ClosedDate` does **not** exist in the stock processes, and a WIQL naming it fails — so
don't "simplify" the example above, and don't substitute `System.ChangedDate`, which moves on
any edit. Custom fields go by their reference name, which `wi layout` discovers.

Watch for a **taxonomy change** mid-window: if the team started filing "Support Request" where it
used to file "Bug", a bug count that falls is not quality improving. Group by type before concluding
anything.

**2. When work actually reached the next stage.** The sprint window comes from `sprints`, the
arrival moment from `wi updates`.

```bash
node index.js sprints "<project>" --filter "<sprint prefix>" --json > sprints.json
node index.js wi search --project "<project>" --json --wiql "…" | jq -r '.[].id' > ids.txt
node index.js wi updates --ids @ids.txt --project "<project>" > transitions.tsv

# how many items reached test in the last 2 days of the sprint, or after it closed?
awk -F'\t' '$4=="<ready-for-test state>"' transitions.tsv
```

`--entered "<state>"` gives the same answer for a single item.

**3. Is the repo actually being reviewed?**

```bash
node index.js pr timeline --repo <r> --project <p> --status all --top 100
```

Read the `NO vote` line first. A high count means merges are not being reviewed at all, which is a
different problem from *slow* review and needs a different fix — and it is invisible in any per-PR
view.

**4. Release cadence that survives history cleanup.** Build **records** may be retained for as
little as 30 days (the org maximum is 731), so counting build records months back silently
undercounts. The build **number** (`AAAAMMDD.N`) encodes the date and a daily sequence and is
carried by whatever records survive retention — measure cadence from the numbers (max `N` per
date), never from the record count:

```bash
node index.js build list --project "<p>" --definition "<pipeline>" --top 200 --json \
  | jq -r '.[].buildNumber'
# 20260830.2 = at least 2 packages generated on 2026-08-30.
# This measures packages BUILT, not production deployments.
```

> **A caution that belongs with the numbers.** Commit counts, PR counts and transition counts
> measure activity, not value. They are sound for spotting a *process* failure (no reviewers, work
> arriving after the sprint closed, a state nobody uses) and unsound as a measure of an individual.
> If a metric here is about to be attached to a person's name, that is the moment to stop.

---

## URL formats

| Resource | URL pattern |
|---|---|
| Pull Request | `https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{prId}` |
| Work Item | `https://dev.azure.com/{org}/{project}/_workitems/edit/{id}` |

URL-encoded project/repo names are handled automatically (e.g. `Contoso%20Labs`).

> **PowerShell note:** `%20` and other `%xx` sequences in URLs are expanded by PowerShell before
> reaching this native tool. Double the percent signs (`%%20`) or put the command in a `.bat` file.
> If calls fail with HTTP 400 / "project does not exist", the URL was likely mangled.

---

## Azure DevOps API reference

All calls use API version `7.1`. Key endpoints used:

| Operation | Method | Endpoint |
|---|---|---|
| Validate PAT / identity | GET | `/_apis/connectionData` (returns `authenticatedUser`; anonymous = bad PAT) |
| Get PR | GET | `/_apis/git/repositories/{repo}/pullRequests/{prId}` |
| Update PR (desc/title) | PATCH | `/_apis/git/repositories/{repo}/pullRequests/{prId}` |
| List PR threads | GET | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads` |
| Add PR thread | POST | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads` |
| Edit PR comment | PATCH | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads/{threadId}/comments/{commentId}` |
| Reply in a PR thread | POST | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads/{threadId}/comments` |
| Get / set PR thread status | GET / PATCH | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads/{threadId}` (the thread id is **not** checked against `{prId}`) |
| Get work item | GET | `/_apis/wit/workItems/{id}?$expand=all` |
| List WI comments | GET | `/_apis/wit/workItems/{id}/comments` |
| Add WI comment | POST | `/_apis/wit/workItems/{id}/comments` |
| Edit WI comment | PATCH | `/_apis/wit/workItems/{id}/comments/{commentId}` |
| Create work item | POST | `/_apis/wit/workitems/${type}` (JSON Patch body) |
| Update work item | PATCH | `/_apis/wit/workItems/{id}` (JSON Patch body) |
| Upload attachment | POST | `/_apis/wit/attachments?fileName=...` (raw bytes, `application/octet-stream`) |
| List PR attachments | GET | `/{project}/_apis/git/repositories/{repo}/pullRequests/{id}/attachments` |
| Upload PR attachment | POST | `/{projectId}/_apis/git/repositories/{repoId}/pullRequests/{id}/attachments/{fileName}` (raw bytes; name in the **path**) |
| Link attachment | PATCH | `/_apis/wit/workItems/{id}` (JSON Patch, `AttachedFile` relation) |
| Remove attachment | PATCH | `/_apis/wit/workItems/{id}` (JSON Patch: `test /rev`, then `remove /relations/{n}`) |
| Download attachment | GET | attachment URL from work item relations |
| Work item change history | GET | `/_apis/wit/workItems/{id}/updates` (paginated `$top`/`$skip`) |
| Iteration tree | GET | `/_apis/wit/classificationnodes/iterations?$depth=N` |
| Team iterations | GET | `/{team}/_apis/work/teamsettings/iterations` |
| List repos | GET | `/_apis/git/repositories` (project optional — omit for the whole org) |
| Repo metadata | GET | `/_apis/git/repositories/{repo}` |
| List refs | GET | `/_apis/git/repositories/{repo}/refs?filter=heads/{branch}` |

---

## File structure

```
azure-connector/
├── index.js          # CLI entry point and command router
├── package.json
├── README.md         # this guide
├── AGENTS.md         # operating contract for agents/scripts: flags, exit codes, guards
├── test/
│   ├── connector.test.js   # unit tests (node:test)
│   ├── analytics.test.js   # unit tests for the measurement helpers
│   ├── guardrails.test.js  # unit tests for the pre-write guards
│   ├── pr-vote.test.js     # pr vote, pr comments --json, the --json guard
│   └── pr-threads.test.js  # pr thread-status, pr reply --batch, pr edit-comment --append
└── lib/
    ├── config.js     # PAT/org config, URL parser
    ├── api.js        # HTTP transport (no external deps)
    ├── pr.js         # Pull request operations + review timeline / vote events
    ├── workitem.js   # Work item operations, attachment upload/download, change history
    ├── iteration.js  # Iterations (sprints) and their date windows
    ├── repo.js       # Repository metadata and refs
    ├── build.js      # Pipeline build list/last/rerun (generic variable replay), queue and wait
    ├── links.js      # Canonical Azure DevOps URLs and reference lines
    ├── verify.js     # Fact-loss and unrenderable-markup checks
    └── format.js     # Pretty-print helpers
```

## Tests

```bash
npm test   # or: node --test
```

Unit tests (Node built-in `node:test`, no network, no PAT). `connector.test.js` covers `parseArgs`,
`normalizeAzureRepoPath` and `demangleMsysArg` (MSYS path de-mangling, `raw` refusal), `parseUrl`, `buildThreadBody` (inline-anchor
threadContext, right/left side), `markdownToHtml` / `stripHtml`, `loadConfig` profile resolution,
and the `build` helpers `normalizeBranchRef` / `buildRerunPayload` (generic variable replay, incl.
pipelines with no variables) / `summarizeBuild`.

`analytics.test.js` covers the measurement helpers behind `wi updates`, `wi relations`,
`sprints`, `pr timeline` and `repo`. Anything that needs the clock takes `now` as an **argument** rather than reading it —
that is what keeps the suite deterministic and what lets an old measurement be re-run and produce
the same numbers. The cases worth knowing about are the ones asserting what must *not* count: a
same-value rewrite is not a state transition, a year-9999 date is no date, a human comment reading
"Bob voted 10" is not a vote, and a cleared vote (`0`) is not a review.

`guardrails.test.js` covers the checks that run before a write: inline-anchor duplicate
detection, head-movement detection, project resolution from an Area path, the canonical link
lines, and the field-write verifier (fact loss as a multiset, unrenderable markup, the
8192-character history-cut signature that makes a fact-loss comparison meaningless, the
configured generated-block markers and where they are loaded from, and personal-data-shaped
text reported by kind and count).

`pr-vote.test.js` covers `pr vote` and `pr comments --json`: vote parsing (numbers and names,
everything else refused), the blockers (closed PR, moved head), the comment summary that drops
the author e-mail, which commands accept `--json`, and the CLI end to end against a fake Azure on
an ephemeral port — the preview writes nothing, `--yes` writes once and reads the PR back, a vote
Azure did not keep is a failure, and `--json` on a text-only command is refused before any request.

`pr-threads.test.js` covers `pr thread-status`, `pr reply --batch`, `pr edit-comment --append` and
`pr delete-thread` against a fake Azure that, like the real one, accepts a thread id of another PR: an
invalid status makes no request, the preview writes nothing, `--yes` writes once and reads the thread
back, a foreign thread is refused, one bad batch item or a moved head posts nothing, a failure mid-batch
lists what landed, the batch writes nothing without `--yes`, `--append` keeps the original text,
`pr reply`, `pr edit-comment` and `pr close-thread` refuse a thread of another PR, `close-thread` previews without `--yes`, and `delete-thread`
refuses another person's comment and does not close the thread when the delete fails. It also checks
that `--help` names every subcommand the dispatcher accepts. `write-gates.test.js` covers the preview of
`pr abandon`, `wi delete-comment`, `wi link-pr` and `create-repo`, `pr create --dry-run`, `--dry-run` winning
over `--yes`, and `--patch` being refused outside `pr diff`.
