# Formatting: work items vs pull requests

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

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
    Supported constructs: `##`/`###`/`####` headings, `**bold**`, `` `inline code` ``, `[text](url)` links, `-` lists (nested by indentation — two spaces under `-`, three under `1.`),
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
