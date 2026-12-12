# Team metrics

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

Four commands answer the questions the board cannot: `wi updates` (how an item actually moved), `wi relations` (ticket → code), [`sprints`](sprints-builds-repos.md#sprints--iterations-and-their-dates) (the sprint window) and [`pr timeline`](pull-requests.md#pr-timeline--when-the-review-actually-happened) (whether a repo is really being reviewed).

## `wi updates` — how the item moved (state history)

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

Alias: `wi history`.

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

## `wi relations` — typed links on a work item (the ticket→code bridge)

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
A linked PR or commit carries the repository GUID; it is resolved to `project/repo` with one
lookup per distinct GUID, cached in `~/.azure-connector-repos.json` (safe to delete), and
`--no-resolve` skips that and prints the raw GUIDs.
Ids missing from the batch response (deleted, or living in another project) are reported
on stderr, never silently dropped — the same lesson as `wi updates --project`.

---

## Agent recipes — measuring a team from the board

Four end-to-end pipelines. Every step is a **read**; nothing here writes to Azure DevOps. Measure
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
undercounts. The build **number** (`YYYYMMDD.N`) encodes the date and a daily sequence and is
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
