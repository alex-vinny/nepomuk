# Contributing

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

## File structure

```
azure-connector/
├── index.js          # CLI entry point and command router
├── package.json
├── README.md         # overview
├── LICENSE
├── azure-connector.example.json  # sample config with profiles
├── docs/             # the guide, one page per area
├── AGENTS.md         # operating contract for agents/scripts: flags, exit codes, guards
├── scripts/          # standalone helpers that reuse lib/ (see scripts/README.md)
├── test/             # node:test suites, one file per area (list in AGENTS.md §12)
│   └── fixtures/     # payloads shaped like Azure's, with generic names
└── lib/
    ├── config.js     # PAT/org config, profiles, generated-block markers, URL parser
    ├── api.js        # HTTP transport (no external deps)
    ├── pr.js         # Pull request operations + review timeline / vote events
    ├── workitem.js   # Work item operations, attachment upload/download, change history
    ├── relations.js  # Work item → work item links
    ├── hierarchy.js  # Same-level parent/child guard
    ├── tasks.js      # Task fields, task plans, the wi complete PATCH
    ├── mentions.js   # @mentions in work item comments
    ├── iteration.js  # Iterations (sprints) and their date windows
    ├── repo.js       # Repository metadata and refs
    ├── build.js      # Pipeline build list/last/rerun (generic variable replay), queue, wait and cancel
    ├── pool.js       # Agent pool queue
    ├── links.js      # Canonical Azure DevOps URLs and reference lines
    ├── verify.js     # Fact-loss, unrenderable-markup, generated-block and personal-data checks
    └── format.js     # Pretty-print helpers
```

## Tests

```bash
npm test   # or: node --test
```

Node built-in `node:test`, no real Azure, no PAT. Most suites are pure; the ones that drive the
CLI run it against a fake Azure on a `127.0.0.1` ephemeral port. Every file and what it covers:
[AGENTS.md §12](../AGENTS.md#12-tests). The main ones:

`connector.test.js` covers `parseArgs`,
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
`pr reply`, `pr edit-comment` and `pr close-thread` refuse a thread of another PR, and `delete-thread`
refuses another person's comment and does not close the thread when the delete fails. It also checks
that `--help` names every subcommand the dispatcher accepts, that `close-thread` previews without `--yes`
and reads the thread back, and that `--dry-run` wins over `--yes`.

`write-gates.test.js` covers the writes that used to take effect at once: the preview of `pr abandon`
(a completed PR refused, an abandoned one a no-op, a status Azure did not keep a failure),
`wi delete-comment` (own comment only, missing or deleted refused), `wi link-pr` (an existing link left
alone) and `create-repo` (`--json` stays parseable), `pr create --dry-run` and a failed work-item link
exiting 1, and `--patch` refused outside `pr diff`.

## Workflow

1. Branch from `main`.
2. Keep it zero-dependency: Node built-ins only.
3. A new write path gets a preview (`--dry-run` or `--yes`), and a new guard lives in `lib/`, not
   only in the CLI, so scripts that call the library are covered too.
4. Update [AGENTS.md](../AGENTS.md) (the contract) and the matching page in `docs/`.
5. `npm test`, then open a pull request.
