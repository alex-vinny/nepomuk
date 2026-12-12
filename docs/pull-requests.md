# Pull requests

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

## Get PR metadata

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

## Create a pull request

```bash
# Branches via flags, body from a file, link a work item
node index.js pr create "<repo-url>" \
  --source users/me/my-branch --target releases/rc/202606_1 \
  --title "[BUG 1234] Fix ..." --desc-file ./pr-body.md --work-items 1234

# Branches taken from a pullrequestcreate URL (sourceRef/targetRef in the query)
node index.js pr create "<pullrequestcreate-url>" --title "..." --desc "short text"

# Every local check, then what would be created; nothing is written
node index.js pr create "<repo-url>" --source my-branch --target main --title "..." --body-file ./pr-body.md --dry-run
```

> The description can come from `--desc "<text>"`, `--desc-file <path>`, or `--body-file <path>`
> (the latter is an alias so the same flag works as in `pr comment`/`pr set-desc`). The
> **4000-character** limit is enforced before the call.
>
> A description with local images (`![alt](./shot.png)`) needs `--attach-images`: every file is
> checked before the PR is created, then uploaded to the new PR, and the description is
> rewritten with the urls (the 4000-character limit counts them). `--dry-run` shows the plan. If an
> upload fails, the PR exists, the command exits 1, and the error names the
> `pr set-desc <id> --body-file <path> --attach-images` that finishes it.
>
> Azure keeps one active PR per source and target. Before anything is created, `pr create` lists the
> active PRs from the same source to the same target; if it finds one, it names it with its url and
> creates nothing (push to the branch to update it, or `pr set-desc` to change its text). `--dry-run`
> says the create would be refused. A lookup that fails only warns on stderr, since Azure's create
> call refuses the duplicate anyway.

Accepts a repo URL (`.../_git/{repo}`) or a `pullrequestcreate` URL. `--source`/`--target`
take a bare branch or a full `refs/heads/...` ref; if omitted, they are read from a
`pullrequestcreate` URL. `--work-items` is a comma-separated list of numeric IDs linked to the new PR
(ArtifactLink); anything else is refused before the call, and a link that fails exits 1 after the PR
is created, naming the `wi link-pr <id> <pr> --yes` that finishes it. `--draft` opens it as a draft.
Prints the new PR id and web URL. `pr create` writes without `--yes` (it is often printed as a
ready-to-run line); `--dry-run` previews.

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

## List PR comment threads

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
> accepted and ignored, it would hand a parser text. The error lists the commands that do emit
> JSON.

---

## List pull requests

```bash
# By repo URL, or --project/--repo; filter by status/target/date; --json for machine output
node index.js pr list <repo-url>
node index.js pr list --project Platform --repo api --status completed --since 2026-06-01
node index.js pr list --project Platform --repo web --status active --target releases/rc/202607_1 --top 20 --json
```

`--status` = `active|completed|abandoned|all` (default `completed`). `--since <YYYY-MM-DD>` filters
client-side by closed/creation date. `--top <n>` caps how many are fetched (default 50).
Useful for finding a PR by branch/date or harvesting recent PRs.

---

## Add a PR comment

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
> **Self-correcting inline anchor.** For inline comments, the tool validates the anchor against the PR's **latest iteration** before posting: it auto-corrects the file path's casing/leading slash, picks the correct side (**right** for added/edited lines, **left** for deleted lines), and **refuses a line that doesn't exist** with a clear message (re-read the PR diff and use the new right-hand line numbers). Use `--dry-run` to preview where a comment would land without posting. Pass `--no-validate` to skip validation and post blindly.
>
> Line numbers are the **new (right-hand) file** line numbers — the same ones `pr diff` prints.
>
> An **inline** comment does not reliably render a leading `###` heading: open it with a bold line instead
> (`**Severity — Title**`). Keep each inline comment self-contained (snippet, problem, proposed fix); a reader
> landing on one thread never sees the others, so "see item #N" leads nowhere.

### Guards on an inline comment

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

### Post a whole review atomically (`--batch`)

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

## Reply inside an existing thread

```bash
node index.js pr reply <pr-url> <threadId> --body-file ./reply.md
node index.js pr reply <pr-url> <threadId> --body-file ./reply.md --comment 2
```

Adds a comment inside thread `<threadId>` rather than starting a new one — the right call
when answering a reviewer. Thread ids come from `pr comments`. `--comment <n>` sets the
parent comment (default 1). Markdown body, `--body-file` only.

> ⚠️ **Azure does not check that the thread belongs to the PR in the URL.** A thread id from another PR is accepted
> and the reply lands on that other PR, silently. Take the id from
> `pr comments` of the same PR right before replying. The same holds for `edit-comment` and any raw PATCH on a thread.
> `pr reply` (single and `--batch`), `pr edit-comment`, `pr close-thread`, `pr thread-status` and `pr delete-thread` check it for you: a
> thread that is not in the PR's own listing is refused before anything is written.

### Answer several threads at once (`--batch`)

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

## Edit a PR comment in place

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

## Set a thread's status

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

### Close or delete a thread

```bash
node index.js pr close-thread <pr-url> <threadId>                 # preview: status → closed
node index.js pr close-thread <pr-url> <threadId> --yes           # mark it closed
node index.js pr delete-thread <pr-url> <threadId> [--comment <n>]  # preview: the comment (default 1) and the status change
node index.js pr delete-thread <pr-url> <threadId> [--comment <n>] --yes  # delete it, then close the thread
```

`close-thread` is `thread-status <threadId> closed`: it previews unless `--yes`, leaves a thread that
is already closed alone, and reads the thread back after the write. Both refuse a thread that is not
in the PR's own listing.

`delete-thread` previews unless `--yes`: the thread, the comment's first 300 characters, how many
other comments stay, and the status change. It deletes only **your own** comment (the PAT's
identity): another person's finding is refused, since deleting it loses their text; resolve
their thread with `close-thread` or `thread-status` instead. A missing or already deleted comment
is refused too. If the delete fails the command exits 1 and the thread is **not** closed; the
close is read back.

---

## Attach a file or a screenshot to a PR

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

## Update a PR's description or title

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

## Abandon a pull request

```bash
node index.js pr abandon <pr-url|pr-id>          # preview: title, branches, status → abandoned
node index.js pr abandon <pr-url|pr-id> --yes    # abandon it
```

Sets the PR status to `abandoned` (soft close). Previews unless `--yes`. A completed PR is refused, an
abandoned one is left alone, and the status is read back after the write. Branches are left in place —
delete them separately if needed. Handy for tearing down throwaway PRs created while testing a review flow.

---

## Complete a pull request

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

## Vote on a pull request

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

## Show changed files / diff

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

> `--patch` is accepted as a no-op, since the unified diff is already the default. Only `pr diff`
> accepts it: on any other command it is an unknown flag (exit 1).

---

## `pr link` / `wi link` — the canonical reference line

```bash
node index.js pr link <pr-url|id>            # resolves the linked work item too
node index.js pr link <pr-url|id> --wi 1234  # name the work item explicitly
node index.js pr link <pr-url|id> --no-wi    # omit the [PBI ...] tag
node index.js wi link <wi-url|id>            # work item counterpart
node index.js wi link <wi-url|id> --no-type  # omit the [Bug] tag
```

Prints one line, ready to paste into a review or a report:

```
[Pull Request 22838](https://dev.azure.com/contoso/Platform/_git/api/pullrequest/22838 "https://dev.azure.com/contoso/platform/_git/api/pullrequest/22838"): [api][PBI 67209] Fix list ordering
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

## `pr timeline` — when the review actually happened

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
