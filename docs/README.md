# azure-connector documentation

The guide for people, with worked examples. Agents and scripts should read
[AGENTS.md](../AGENTS.md) instead: it is the exact contract (every flag, exit codes, which
commands write).

In these pages, `node index.js …` assumes the current directory is the tool's folder, or that
you defined the alias from [Getting started](getting-started.md#setup).

## Start here

- [Getting started](getting-started.md): requirements, setup, PAT, profiles, retries, exit codes,
  `config` / `pat check` / `whoami`
- [Formatting](formatting.md): work items render HTML, pull requests render Markdown. Read this
  before writing any rich text.
- [Safety guards](safety-guards.md): what can refuse a write, and why each guard exists

## Commands

- [Pull requests](pull-requests.md): get, list, create, diff, comment (inline, batch), reply,
  edit, thread status, close/delete thread, attach, describe, abandon, complete, vote, link, timeline
- [Work items](work-items.md): get, search, comments, mentions, images, state, links, create,
  tasks, estimates, `complete`, `missing`
- [Work item fields](work-item-fields.md): discover custom fields, read and write any field,
  `--verify`, content checks
- [Work item attachments](attachments.md): list, attach, remove, download
- [Sprints, builds and repositories](sprints-builds-repos.md): `sprints`, `build`, `pool`,
  `repo`, `create-repo`, `wiki`
- [Team metrics](team-metrics.md): `wi updates`, `wi relations` and recipes for measuring a team
- [Raw REST and API reference](raw-rest.md): `raw`, URL formats, endpoints used

## Project

- [Contributing](contributing.md): code layout, tests, workflow
