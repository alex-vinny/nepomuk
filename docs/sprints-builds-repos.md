# Sprints, builds and repositories

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

## `sprints` — Iterations and their dates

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

## `build` — Pipeline build operations

List, inspect, **re-run** and **cancel** pipeline builds, and see an agent pool's queue. Generic across every project pipeline: a
re-run replays the source build's runtime variables (`parameters`) and `templateParameters`
verbatim — a pipeline **with** variables (e.g. a deploy pipeline: `environment`, `region`,
`deployMode`…) is replayed with those exact values, except a template parameter left blank,
which Azure refuses on a queue and is left out so the pipeline default applies; a pipeline
**without** variables just re-queues with none. Requires `--project` (or a configured default / `AZURE_PROJECT`).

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
- `rerun --yes --wait [--timeout <min>]` follows the new build like `build wait` (exit 1 unless it succeeds).
- `build list` shows 10 builds unless `--top <n>` says otherwise. `build wait` polls every 20 s.
- `build cancel` takes ids separated by commas or spaces; any failed request exits 1.
- `--branch` accepts a short name (`features/x`) or a full ref (`refs/heads/features/x`).
- The Build REST API has no repo filter, so `--repo` narrows results client-side by repository name.

---

## `repo` — Repository metadata and refs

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

## `create-repo` — Create an empty git repository

```bash
node index.js create-repo <name> [--project <p>]          # preview: name, project, org
node index.js create-repo <name> [--project <p>] --yes    # create it
```

Creates an empty git repo in the given (or configured default) project and prints its id and remote URL.
Previews unless `--yes`. With `--json` the created repository is the only output (the preview is
`{"dryRun":true,…}`).

---

## `wiki` — Read project wikis

```bash
# The wikis of a project
node index.js wiki list --project Platform

# Every page path in one wiki
node index.js wiki pages --project Platform --wiki Platform.wiki

# One page, printed as Markdown
node index.js wiki get --project Platform --wiki Platform.wiki --page "/Guides/Onboarding"
```

Read-only. `--project`, `--wiki` and `--page` are required where shown; `--org` picks another
organization.

> In Git Bash a `--page "/A/B"` value is rewritten into a Windows path before Node sees it.
> `wiki get` recovers it from the Git root, or exits 1 before the request; exporting
> `MSYS_NO_PATHCONV=1` avoids the rewrite.
