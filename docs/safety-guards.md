# Safety guards

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

Azure DevOps accepts many writes that are wrong: a comment on a line that moved, a field value
the form can't display, a link that hides two items from the backlog. Each guard below exists
because the failure it prevents gives no error. This page is the overview; the exact rules and
override flags are in [AGENTS.md §8](../AGENTS.md#8-guards-that-can-refuse-a-write).

## Before anything runs

| Guard | What it stops |
|---|---|
| **Unknown flags abort** | A misspelled flag exits 1 and nothing runs. Without it, a dropped `--yes` becomes a silent dry run and a misspelled guard flag is simply ignored. |
| **`--json` only where it exists** | Asking a text-only command for JSON exits 1 instead of handing a parser text. |
| **`--yes` on high-impact writes** | Merges, abandons, votes, thread status and closing, CI re-runs and cancels, attachments, links, new items, new repos, comment deletion, batch replies and any `raw` call that writes print a preview and stop until you add `--yes`; `--dry-run` wins over `--yes`. Comments, field edits, state and hours changes and new PRs take `--dry-run` instead. The full table: [AGENTS.md §6](../AGENTS.md#6-which-commands-write). |
| **Strict mode** (opt-in) | With `AZURE_CONNECTOR_REQUIRE_YES=1` or `"requireYes": true` in the config, the `--dry-run` writes preview too until you add `--yes`, so every write follows one rule. Every command accepts `--yes`. |
| **`raw` reads vs writes** | `raw` GET/HEAD/OPTIONS and the POSTs that only read (WIQL, work items by id, commit and item batches, PR queries, search) run at once; any other method previews until `--yes`. |

## Pull requests

| Guard | What it stops |
|---|---|
| **Inline anchor check** (on by default) | Resolves the file and line against the PR's latest iteration, fixes path casing, chooses the side, and refuses a line that doesn't exist. |
| **`--expect-head <sha>`** | Refuses to post or vote when the PR head moved since you read the diff. A moved anchor still validates, so this is the only way to be sure the comment lands where you meant. |
| **Duplicate threads** (on by default) | A second thread on the same file:line is almost always a repeated finding: it stops and lists the existing ones. |
| **Thread belongs to the PR** (always on) | Azure applies a reply, edit, status change or delete to whichever PR owns the thread id. `pr reply`, `edit-comment`, `close-thread`, `thread-status` and `delete-thread` refuse a thread missing from the PR's own listing. |
| **Your own comments only** (`pr delete-thread`, `wi delete-comment`) | Deleting someone else's comment loses their text: only a comment the PAT's identity wrote is deleted. A failed `delete-thread` leaves the thread open. |
| **One active PR per branch pair** (always on) | `pr create` lists the active PRs from the same source to the same target first and names the one it finds, with its url, before any upload or create. Azure would refuse the create anyway, later and less clearly. |
| **All-or-nothing batches** | `pr comment --batch` and `pr reply --batch` validate every item before posting the first, so a review lands whole or not at all. |
| **`pr complete` checks** | Refuses a draft, inactive or conflicting PR, pending policies without `--bypass`/`--auto`, and a bypass over a negative vote without `--force`. |

## Work items

| Guard | What it stops |
|---|---|
| **Render guard** (always on) | Multi-line field values with markup the form drops: `style=`, `<table>`, raw Markdown, code fences, emoji. It runs inside the library, so scripts that call it directly are covered too. |
| **`--verify`** | A field rewrite that loses a fact (numbers, `#123`/`!123` references, links, quoted text) compared with the live value or a baseline file. A baseline file of exactly 8192 characters (the length Azure's revision history cuts long text to) fails the check instead of inventing losses. |
| **Form placement** (on by default) | Writing to a field the item's form hides, or long text to a field with no control on the form. `wi comment --field` runs it too, with the other field checks below. |
| **Generated blocks** (when configured) | A field rewrite that drops, duplicates, reverses or breaks a block another tool writes between marker lines (`generatedBlocks` in the config). |
| **Personal-data check** | Text shaped like personal data (national id numbers, phone numbers, e-mails) in fields and new items. Only the kind and count are printed, never the text. |
| **Field routing** (`wi comment`, exit 2) | Analysis posted as a loose comment when the item's type has dedicated long-form fields (root cause, solution): it lists those fields, with whether each is empty, and posts nothing. |
| **State rule preflight** (on by default) | The transition is checked with `validateOnly=true` first. On rejection it names the blocking field and its allowed values instead of a bare `TF401320`. |
| **Same-level hierarchy** (on by default) | A parent and child on the same backlog level, e.g. a Bug as child of a PBI while bugs are managed as requirements, which hides both items from the backlog. |
| **Create preflight** | `wi create` and `create-task(s)` check field syntax, content and picklist values before the preview, and `wi create` also runs the board's rules, so its dry run never promises a create that Azure would refuse. |
| **Hours guard** (on by default) | `wi complete` and `wi set-estimate` refuse a type without the hours field and check the board's rules first. |

Most guards can be overridden with an explicit flag (`--force`, `--no-validate`,
`--allow-duplicate`, `--no-preflight`, `--allow-same-level`, `--allow-hidden`). An override is
always a deliberate choice, never what a typo produces. The thread check, the own-comment
rule of `pr delete-thread` and `wi delete-comment`, and the one-active-PR check of `pr create` have no override.
