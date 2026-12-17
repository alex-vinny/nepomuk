# Work items

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

All commands accept a standard Azure DevOps work item URL:
`https://dev.azure.com/{org}/{project}/_workitems/edit/{id}`

---

## Get work item data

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

## Search work items (`search`)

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

## List work item comments

```bash
node index.js wi comments <wi-url>           # rendered, with [1]/[2] display indices
node index.js wi comments <wi-url> --ids      # one line per comment: id=<n> author date (newest first)
node index.js wi comments <wi-url> --raw      # dumps the raw HTML source of each comment
```

Lists all comments with author and date. Use `--ids` to get the real comment IDs needed by
`wi edit-comment`, and `--raw` to retrieve the exact HTML before editing it.

---

## Add a comment to a work item

```bash
node index.js wi comment <wi-url> --body-file ./update.html --html
node index.js wi comment <wi-url> --body-file ./update.md
node index.js wi comment <wi-url> --body-file ./root-cause.html --field Custom.RootCause  # route into a field instead
node index.js wi comment <wi-url> --body-file ./update.html --as-comment                 # post even though fields exist
node index.js wi comment <wi-url> --body-file ./update.md --mention creator,ana@example.com  # @mention people (they get notified)
node index.js wi comment <wi-url> --body-file ./demo.html --html --attach-images          # local <img src="./shot.png"> attached to the item
node index.js wi comment <wi-url> --body-file ./update.md --as-comment --dry-run          # every check, nothing posted
```

`--dry-run` runs every check the write runs (body format, the field-routing gate, mentions resolved),
holds the converted body to the 65,536-character cap, plans pictures without uploading them, and posts
nothing.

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

### Mentioning people (`--mention`)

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

### The project comes from the item, not from your config

`wi comments`, `wi comment`, `wi edit-comment` and `wi delete-comment` resolve the project from
the work item's **Area path** root, exactly like `wi attach`, and print a note when that differs
from the project you passed or have saved. An explicit `--project` still wins.

This is not cosmetic. A work item id is unique across the org, so Azure happily answers a comment
call sent through the *wrong* project's endpoint — and then resolves anything the body references
inside that wrong project. A comment carrying an attachment url sent that way dies with
`Sequence contains no elements` **after** storing the comment, because the attachment lives in the
item's real project. The same mismatch would also make the field-routing gate read the wrong
project's work-item type definition.

### A failed comment write may already have been written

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

### Images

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

### Field-routing gate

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

- **`--field <ref>`** — route the `--body-file` into that field, with every check `wi set-field` runs: the
  field must be shown on the item's form (`--allow-hidden` overrides), `--verify`/`--against`, the generated
  blocks, personal-data-shaped text and the render guard (`--force` overrides). `--dry-run` previews it.
- **`--as-comment`** (alias `--force`) — post it as a plain comment anyway (progress notes, QA
  instructions, discussion — content that genuinely *is* a comment).

Work items with no long-form custom fields (most Tasks/PBIs) post with no friction. The check is
**generic** — it reads the WIT's form layout via the process API, so it works on any work item type
in any project and any process. If the layout can't be fetched, the check is skipped rather than
blocking a legitimate comment. This makes the routing decision **tool-enforced and agent-agnostic**:
every caller is confronted with the field options, instead of relying on remembering them.

Azure DevOps renders WI comments as **HTML**. The tool accepts either an HTML file (`--html`) or a Markdown file; Markdown is converted to HTML automatically. For polished delivery notes, write HTML directly and pass `--html`. For quick updates, Markdown is fine.

### HTML formatting reference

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

### Markdown convenience

If you pass a Markdown file via `--body-file`, it is converted to HTML automatically. The conversion supports headings, bold, inline code, fenced code blocks, lists and horizontal rules. It is intended for quick updates; for polished delivery notes, prefer writing HTML directly.

> **Note:** Markdown is converted to HTML. An HTML file passes through unchanged (newlines normalized) with `--html`, or without a flag when it starts and ends with a tag and has no Markdown in it; a body that starts with a tag but is not clean HTML is refused until you choose `--html` or `--markdown`.

---

## Edit a work item comment in place

```bash
# find the comment id first
node index.js wi comments <wi-url> --ids
node index.js wi edit-comment <wi-url> <commentId> --body-file ./update.html --html
node index.js wi edit-comment <wi-url> <commentId> --body-file ./update.md
```

Edits require `--body-file` with Markdown, or HTML with `--html` (same rules, read-back check, `--attach-images` and `--mention` as `wi comment`). `--dry-run` checks the body and writes nothing; without it the edit is written at once. Inline text arguments are not supported. Get `<commentId>` from `wi comments --ids`, and grab the current HTML with `wi comments --raw` so you can edit it minimally. Preserve the same HTML tags listed above.

---

## Delete a work item comment

```bash
node index.js wi delete-comment <wi-url> <commentId>         # preview: author, date, text
node index.js wi delete-comment <wi-url> <commentId> --yes   # delete it
```

Removes one of **your own** comments (Azure soft-deletes it — it disappears from the thread view and
its text is cleared). Previews unless `--yes`; a comment another identity wrote, a missing one and an
already deleted one are refused. Get
`<commentId>` from `wi comments --ids`. Useful when content was moved into a structured
custom field (e.g. `Root Cause` / `Implemented Solution` via `wi set-field`) and the loose
comment is now redundant. Prefer custom fields over comments when the work item type exposes
them — run `wi layout` first to discover the field reference names.

---

## Change a work item's state

```bash
node index.js wi set-state <wi-url> "Code Review"
node index.js wi set-state <wi-url> "Done" --field "Custom.Outcome=Fixed" --field "System.AssignedTo=dev@example.com" --dry-run
```

`--field <Ref>=<value>` (repeatable) sends the fields a transition requires in the same PATCH as the state.

Sets `System.State`. The value must be one of the states that work item type actually defines
(a custom process can name them anything — `To Do`, `In Progress`, `Code Review`, `Done`, …)
or the API rejects it. The transition is preflighted with `validateOnly=true` (nothing written),
and a rejection reports the blocking field and its allowed values rather than a bare rule error.
`--dry-run` stops after the preflight; `--no-preflight` skips it; `--type <wit>` gives the type for
the allowed-values lookup instead of reading it from the item.

---

## Link a pull request to a work item

```bash
node index.js wi link-pr <wi-url> <pr-url|pr-id>         # preview: item and PR titles
node index.js wi link-pr <wi-url> <pr-url|pr-id> --yes   # link it
```

Adds an ArtifactLink relation from the work item to an existing PR (the same link
`pr create --work-items` creates at creation time). Resolves the PR's project/repo ids
automatically. Works across projects in the same org. Previews unless `--yes`; a PR already linked is
left alone.

---

## Link two work items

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

### Same-level hierarchy guard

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

## Change or remove a link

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

## Create a work item of any type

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

## Create a child Task

```bash
node index.js wi create-task <parent-url> "<title>" \
  [--estimate <hours>] [--desc "<text>"] [--assignee <email>|--unassigned] [--area "<path>"] [--iteration "<path>"] \
  [--activity <name>] [--field <Ref>=<value>]... [--yes]
```

**Previews unless `--yes`**, so an agent that only meant to check leaves no Task behind.

Creates a `Task` linked as a child (`System.LinkTypes.Hierarchy-Reverse`) of the
parent work item (PBI/Bug). The new Task **inherits the parent's Area Path,
Iteration Path, and Assignee** unless `--area`, `--iteration` or `--assignee` overrides it;
`--unassigned` creates it with nobody on it (refused together with `--assignee`). The preview
shows the area and iteration the Task will get. `--field System.AreaPath=…` is refused: use the flag.
The Task is created in the **parent's own project** (`System.TeamProject`), also for a bare
id (`create-tasks` too). The configured default project would put the child in another project,
or fail with an Activity "not in the list of supported values" from that project's process.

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

## Create the Tasks of a plan

```bash
node index.js wi create-tasks <parent-url|id> --plan <file.json> [--assignee <email>|--unassigned] [--area "<path>"] [--iteration "<path>"] [--activity <name>] [--field <Ref>=<value>]... [--yes]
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

## Set / update an estimate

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

## `wi complete` — close a task with the work it took

```bash
node index.js wi complete <wi-url|id> --hours 6                          # hours only, state unchanged
node index.js wi complete <wi-url|id> --hours 6 --state "Done"           # hours and state, one PATCH
node index.js wi complete <wi-url|id> --hours 6 --state "Done" --assignee someone@example.com
node index.js wi complete <wi-url|id> --hours 6 --dry-run                # validated by the board, nothing written
```

Sets `CompletedWork = n` and `RemainingWork = 0` — the closing move to `set-estimate`'s
opening one. When the preflight shows the board rejects any value in `RemainingWork`
(`TF401320 … InvalidNotEmpty`, e.g. a `Done` that keeps it empty), the field is left out of the
PATCH and stays empty; the output says so. A board that gates `Done` on `CompletedWork` rejects
the transition until this has run.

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

## `wi missing` — which fields the form declares but the item never answered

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
