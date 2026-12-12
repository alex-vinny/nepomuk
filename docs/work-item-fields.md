# Work item fields

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

## Discover & edit custom fields (`layout`, `fields`, `field`, `set-field`)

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
> for a Markdown body; see [Add a comment](work-items.md#add-a-comment-to-a-work-item)).

> **`--from-markdown` — author in Markdown, store field HTML.** Converts the body with the
> **`field` profile**: no `style=` attribute anywhere and every pipe table rendered as a `<ul>`,
> because the work-item form strips inline styles and renders tables inconsistently. This is a
> *different* profile from the one `wi comment` uses (which keeps a styled `<table>` — the
> discussion pane renders that fine). Same source, two surfaces, two outputs. The body is read
> the way `wi comment` reads one: clean HTML passes as written, Markdown is converted, and a body
> that is neither, or a whole HTML page, is refused before any request (drop `--from-markdown` to
> store it as HTML).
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

### `--verify` — refuse a rewrite that loses a fact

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
> copied out of the history, so fact-loss checking is **skipped** for it, said so loudly, and
> the verdict fails (nothing is written without `--force`).
> `wi updates --all-fields` marks such values `[cut at 8192 chars by the history]`. Keep a full
> copy before overwriting a long field: the history will not give it back.

### Always-on content checks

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
