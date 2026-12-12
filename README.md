# nepomuk — `azure-connector`

**The Azure DevOps CLI built for AI agents, and safe enough to hand them.**

Review pull requests, file and update work items, re-run pipelines, measure how a team really
works, all from one zero-dependency Node.js script. Risky writes show you what they would do
first, and built-in guards refuse the mistakes Azure DevOps would otherwise accept without a word.

```bash
node index.js pr diff https://dev.azure.com/acme/Platform/_git/api/pullrequest/42
node index.js pr comment 42 --batch review.json --expect-head 3f9c2ab --dry-run
node index.js pr vote 42 approve-with-suggestions --expect-head 3f9c2ab --yes
```

---

## Why it exists

Coding agents are good at reading a diff and writing a review. They are less good at noticing
that the inline comment landed on the wrong line because someone pushed in the meantime, that the
work item field silently dropped half the Markdown, or that the Bug they just linked as a child of
a PBI has now hidden both items from the sprint backlog. Azure DevOps accepts all of those
without an error.

The official MCP integration is also not always there when you need it. `azure-connector` started as
the fallback for that, and grew into the safer path: a plain CLI any agent, script or human can
call, with the checks built in rather than left to the caller.

## What makes it different

- **Risky writes preview first.** Merges, abandons, votes, thread status, CI re-runs and cancels,
  attachments, links, comment deletion, new items, new repos and `raw` writes show what they would do and stop until you
  add `--yes` (and `--dry-run` wins over `--yes`). Comments, field edits, hours, state changes and new PRs
  take `--dry-run`, or wait for `--yes` too in strict mode (`AZURE_CONNECTOR_REQUIRE_YES=1`). [AGENTS.md §6](AGENTS.md#6-which-commands-write) lists every
  command that writes and how it is gated.
- **A typo never turns into a different command.** An unknown flag aborts the run with exit 1, so
  a misspelled `--yes` can't quietly become a dry run, and a misspelled guard flag can't be skipped.
- **Guards for the silent failures.** Inline comments are checked against the PR's latest iteration,
  and `--expect-head` refuses to post on a head that moved. Duplicate threads are caught, and a
  reply, status change or delete aimed at another PR's thread is refused. A field rewrite that
  would lose a fact (`--verify`), markup the form won't render, a state change the board's rules
  will reject, a same-level parent/child link: all refused before anything is written.
  See [Safety guards](docs/safety-guards.md).
- **Built for machines and people.** `--json` on read commands, a strict stdout/stderr split,
  documented exit codes, and an [operating contract](AGENTS.md) an agent can read before its first call.
- **Zero dependencies.** Node 18+ and nothing else: no `npm install`, no supply chain to audit.
  Copy the folder and run it.
- **Multi-org.** Profiles per organization, PAT expiry tracking, retries on transient failures,
  and a `raw` passthrough for any REST endpoint not wrapped yet.

## What it covers

| Area | Highlights |
|---|---|
| **Pull requests** | create, diff, inline and batch comments, replies, thread status, vote, complete (with policy checks), attachments, review timeline |
| **Work items** | get and search (WIQL), comments with mentions and images, any field by reference name, state changes, links, create items and task plans, hours |
| **Attachments** | upload, list, download and remove on work items and PRs |
| **Pipelines** | list builds, re-run with the same variables, queue, wait, cancel stages, see an agent pool's queue |
| **Sprints, repos, wiki** | iteration windows, repository refs, empty repo creation, read wiki pages as Markdown |
| **Team metrics** | how items moved between states, ticket → PR links in bulk, PR review health across a repo |

## Quick start

```bash
git clone https://github.com/alex-vinny/nepomuk.git azure-connector
cd azure-connector

# A PAT with Code and Work Items read/write
node index.js config --pat <token> --org <your-org> --project "<your project>"
node index.js whoami          # checks auth and lists your projects
node index.js wi get 1234     # any work item, by id or URL
```

Environment variables (`AZURE_PAT`, `AZURE_ORG`, `AZURE_PROJECT`) work too, and override the
config file. Profiles for several organizations: [Getting started](docs/getting-started.md).

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | install, PAT, profiles, retries, exit codes |
| [Formatting](docs/formatting.md) | why work items take HTML and PRs take Markdown, and how the CLI handles both |
| [Pull requests](docs/pull-requests.md) | every `pr` command with examples |
| [Work items](docs/work-items.md) · [Fields](docs/work-item-fields.md) · [Attachments](docs/attachments.md) | the `wi` commands |
| [Sprints, builds and repositories](docs/sprints-builds-repos.md) | `sprints`, `build`, `pool`, `repo`, `wiki` |
| [Team metrics](docs/team-metrics.md) | measuring a team from the board, with worked recipes |
| [Raw REST](docs/raw-rest.md) | the escape hatch and the API reference |
| [Safety guards](docs/safety-guards.md) | what can refuse a write, and why |
| [Contributing](docs/contributing.md) | code layout and tests |
| **[AGENTS.md](AGENTS.md)** | **the contract for agents and scripts:** every command and flag, exit codes, which commands write |

## License

[MIT](LICENSE)
