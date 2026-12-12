# Raw REST and API reference

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

## `raw` — Raw REST passthrough

```bash
node index.js raw <METHOD> <path|url> [<json>|@<file>] [--content-type <t>] [--out <file>] [--yes] [--dry-run] [--json]
node index.js raw GET "/Platform/_apis/git/repositories"
node index.js raw POST "/Platform/_apis/wit/wiql" '{"query":"SELECT [System.Id] FROM WorkItems"}'          # a read: runs at once
node index.js raw PATCH "/Platform/_apis/git/repositories/<repo>" '{"defaultBranch":"refs/heads/main"}'        # preview
node index.js raw PATCH "/Platform/_apis/git/repositories/<repo>" '{"defaultBranch":"refs/heads/main"}' --yes  # sends it
node index.js raw GET "_apis/wit/attachments/<guid>?fileName=shot.png" --out ./shot.png   # binary: bytes to a file
```

For any endpoint not yet wrapped. A `path` is appended to the org base (`https://dev.azure.com/<org>`); a full `https://` URL is used as-is. `api-version=7.1` is added unless the URL already has one. The body is inline JSON or `@file`. Auth, retry/backoff, and profile selection are shared with every other command.

> **Writes wait for `--yes`.** GET, HEAD and OPTIONS run at once, and so do the POSTs that only
> read: `/_apis/wit/wiql`, `/_apis/wit/workitemsbatch`, a repo's `commitsbatch`, `itemsbatch` and
> `pullrequestquery`, and `/_apis/search/{code,workitem,wiki,package}searchresults` (the list is
> `RAW_READ_POSTS` in `index.js`, matched on the url path). Any other method prints the method, url,
> content type and the first lines of the body, sends nothing and exits 0; `--yes` sends it and
> `--dry-run` wins over `--yes`. Under `--json` the preview is `{"dryRun":true,"method","url","contentType","body"}`;
> a response is printed as Azure sent it, with or without `--json`.

> **Binary responses.** JSON and text (`application/json`, `*+json`, `text/*`, XML) are printed.
> Anything else — `image/*`, `application/octet-stream`, `application/zip`,
> `application/pdf`, or no content-type with bytes that are not valid UTF-8 — would be corrupted by
> printing it as text (every invalid byte becomes U+FFFD: a PNG starts `ef bf bd 50 4e 47` instead
> of `89 50 4e 47`), so `raw` exits **1**, prints nothing on stdout and suggests `--out`.
> `raw GET … --out <file>` writes the bytes untouched through the same binary path as
> `wi download` (same retries, 401/203 handling and automatic `api-version`) and prints only the
> path, size and content-type. `--out` is GET-only; any other method is refused before the request.

> From Git Bash (MSYS), a leading-slash path like `/Platform/...` is rewritten to a Windows path (`C:/Program Files/Git/Platform/...`) before Node sees it. `raw` undoes that from the Git root (`EXEPATH`); when it cannot, it exits 1 before any request and says so, instead of sending `C:` to Azure (which answers 400 "potentially dangerous Request.Path value"). `wiki get --page` does the same. A full URL, a path without the leading slash, `MSYS_NO_PATHCONV=1` or PowerShell avoid the rewrite altogether.

> `raw` sends `application/json`, except a work item create or update (`POST …/_apis/wit/workitems/$Type` or `%24Type`,
> `PATCH …/_apis/wit/workitems/<id>`), which goes as `application/json-patch+json` — Azure refuses plain JSON
> there. `--content-type <t>` overrides either. A wrapped command (`wi set-field`, `wi set-state`, `wi relink`, …)
> is still the better route: it previews and guards the write. Only `raw` reads the body from the positional
> (`'<json>'` or `@file`); `--body-file` is ignored here.

---

## URL formats

| Resource | URL pattern |
|---|---|
| Pull Request | `https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{prId}` |
| Work Item | `https://dev.azure.com/{org}/{project}/_workitems/edit/{id}` |

URL-encoded project/repo names are handled automatically (e.g. `Contoso%20Labs`).

> **PowerShell note:** `%20` and other `%xx` sequences in URLs are expanded by PowerShell before
> reaching this native tool. Double the percent signs (`%%20`) or put the command in a `.bat` file.
> If calls fail with HTTP 400 / "project does not exist", the URL was likely mangled.

---

## Azure DevOps API reference

All calls use API version `7.1`, or its preview where Azure has no released version (work item
comments `7.1-preview.3`, policy evaluations and build stages `7.1-preview.1`). Key endpoints used:

| Operation | Method | Endpoint |
|---|---|---|
| Validate PAT / identity | GET | `/_apis/connectionData` (returns `authenticatedUser`; anonymous = bad PAT) |
| Get PR | GET | `/_apis/git/repositories/{repo}/pullRequests/{prId}` |
| Update PR (desc/title) | PATCH | `/_apis/git/repositories/{repo}/pullRequests/{prId}` |
| List PR threads | GET | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads` |
| Add PR thread | POST | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads` |
| Edit PR comment | PATCH | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads/{threadId}/comments/{commentId}` |
| Reply in a PR thread | POST | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads/{threadId}/comments` |
| Get / set PR thread status | GET / PATCH | `/_apis/git/repositories/{repo}/pullRequests/{prId}/threads/{threadId}` (the thread id is **not** checked against `{prId}`) |
| Get work item | GET | `/_apis/wit/workItems/{id}?$expand=all` |
| List WI comments | GET | `/_apis/wit/workItems/{id}/comments` |
| Add WI comment | POST | `/_apis/wit/workItems/{id}/comments` |
| Edit WI comment | PATCH | `/_apis/wit/workItems/{id}/comments/{commentId}` |
| Create work item | POST | `/_apis/wit/workitems/${type}` (JSON Patch body) |
| Update work item | PATCH | `/_apis/wit/workItems/{id}` (JSON Patch body) |
| Upload attachment | POST | `/_apis/wit/attachments?fileName=...` (raw bytes, `application/octet-stream`) |
| List PR attachments | GET | `/{project}/_apis/git/repositories/{repo}/pullRequests/{id}/attachments` |
| Upload PR attachment | POST | `/{projectId}/_apis/git/repositories/{repoId}/pullRequests/{id}/attachments/{fileName}` (raw bytes; name in the **path**) |
| Link attachment | PATCH | `/_apis/wit/workItems/{id}` (JSON Patch, `AttachedFile` relation) |
| Remove attachment | PATCH | `/_apis/wit/workItems/{id}` (JSON Patch: `test /rev`, then `remove /relations/{n}`) |
| Download attachment | GET | attachment URL from work item relations |
| Work item change history | GET | `/_apis/wit/workItems/{id}/updates` (paginated `$top`/`$skip`) |
| Iteration tree | GET | `/_apis/wit/classificationnodes/iterations?$depth=N` |
| Team iterations | GET | `/{team}/_apis/work/teamsettings/iterations` |
| List repos | GET | `/_apis/git/repositories` (project optional — omit for the whole org) |
| Repo metadata | GET | `/_apis/git/repositories/{repo}` |
| List refs | GET | `/_apis/git/repositories/{repo}/refs?filter=heads/{branch}` |
| Set your PR vote | PUT | `/_apis/git/repositories/{repo}/pullRequests/{prId}/reviewers/{reviewerId}` |
| Policy evaluations (`pr complete`) | GET | `/_apis/policy/evaluations?artifactId=...` |
| Backlog levels (hierarchy guard) | GET | `/{team}/_apis/work/backlogconfiguration` |
| List / get / queue builds | GET / POST | `/_apis/build/builds` |
| Build timeline | GET | `/_apis/build/builds/{id}/timeline` |
| Cancel a build | PATCH | `/_apis/build/builds/{id}` (`status: cancelling`) |
| Cancel a stage | PATCH | `/_apis/build/builds/{id}/stages/{stage}` |
| Agent pool queue | GET | `/_apis/distributedtask/pools/{poolId}/jobrequests` (org level) |
