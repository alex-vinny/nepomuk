# Getting started

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

## Requirements

- Node.js 18+
- No `npm install` needed — uses only Node built-ins (`https`, `http`, `fs`, `path`, `os`, `crypto`)

---

## Setup

Put the folder anywhere — the CLI resolves its own directory, so you can invoke it
by absolute path from any working directory (no `cd` required). In the examples
below, `<AZC>` stands for the path to your `azure-connector` folder; substitute
your own (e.g. `~/tools/azure-connector`, `C:\tools\azure-connector`).

```bash
# POSIX (Linux / macOS / Git Bash / WSL) — optional: mark executable + alias
chmod +x "<AZC>/index.js"
alias azure-connector='node "<AZC>/index.js"'
```

```powershell
# Windows PowerShell — define a function (add to $PROFILE to persist)
function azure-connector { node "<AZC>\index.js" @args }
```

> All examples in these docs write `node index.js …` for brevity — that assumes
> the current directory is the folder, or that `index.js` is replaced by
> `<AZC>/index.js` (or your `azure-connector` alias).

### Configure a PAT

An Azure DevOps Personal Access Token (scopes: *Code* Read/Write, *Work Items* Read/Write) is
required. Set it any one of these ways:

```bash
# Persist a PAT + org in ~/.azure-connector.json
node index.js config --pat <your-token> --org <your-org> --pat-valid-to <YYYY-MM-DD>

# Set a default project so bare work item ids work
node index.js config --project "MyBoard"

# Or use environment variables (highest priority)
export AZURE_PAT=<token>
export AZURE_ORG=<org>
export AZURE_PROJECT="MyBoard"
export AZURE_BASE_URL=https://dev.azure.com
```

Config is saved to `~/.azure-connector.json` (override the path with `AZURE_CONFIG_FILE`).
Priority order: env vars → resolved profile → top-level config. Verify with `whoami`.

### Profiles (multiple orgs)

A PAT is scoped to a single Azure DevOps org, so multi-org support is one profile per org. Add a
`profiles` map (and an optional `defaultProfile`) to `~/.azure-connector.json`:

```jsonc
{
  "defaultProfile": "contoso",
  "profiles": {
    "contoso": { "org": "contoso", "project": "Platform", "pat": "...", "patValidTo": "2030-01-31" },
    "other":   { "org": "other-org", "patEnv": "AZURE_PAT_OTHER" }
  }
}
```

- A **PR/WI URL carries its org**, so `pr`/`wi`/… auto-select the matching profile — paste any org's
  URL and the right PAT is used, no flag.
- Other commands pick the profile from `--profile <name>`, `AZURE_PROFILE`, or `defaultProfile`.
- `pat` stores the token inline; **`patEnv` names an env var instead**, so no secret sits on disk —
  inject it at runtime from whatever secret store you use (`AZURE_PAT_OTHER=$(...) node index.js …`).
- A single top-level `{ pat, org, … }` with no `profiles` behaves exactly as one profile.

### Transient-failure retries

Every HTTP call retries transient failures with exponential backoff (~0.5s → 1s → 2s → 4s,
capped at 8s, plus jitter), so a burst of writes survives a single hiccup:

- **Retried:** `429` (Azure throttling — the usual cause of "had to try several times"), `500/502/503/504`
  (transient server errors, common on preview endpoints like the WI-comments API `7.1-preview.3`),
  `409` (optimistic-concurrency contention on rapid work-item PATCHes), `408` (request timeout), and transient network errors
  (`ECONNRESET`, `ETIMEDOUT`, …). A `Retry-After` header is honoured when present.
- **Never retried:** auth failures (`401/203`) and other `4xx` — those won't fix themselves.
- Each retry prints a one-line note to **stderr**; the final failure surfaces the real error.
- Attempt count is `1 + AZURE_MAX_RETRIES` (default **3** → up to 4 tries). Set `AZURE_MAX_RETRIES=0`
  to disable retries, or higher for flakier networks.

### PAT identity & expiry

A PAT without token-management scope can't read its own expiry from the API, so the expiry date is tracked locally in config and checked offline (record it with `--pat-valid-to`).

- A warning is printed to **stderr** on every run within `--pat-warn-days` (default 30) of expiry — and a louder one once it has expired. This never touches the network, so it adds no latency.
- `pat check` validates the PAT over the network (see below).
- Set `AZURE_PREFLIGHT=1` to network-validate the PAT before *every* command (off by default — a failed real call already reports auth errors clearly).
- Set `AZURE_CONNECTOR_REQUIRE_YES=1` (or `"requireYes": true` in the config file or a profile) for strict mode: the
  writes that otherwise run at once (`pr create`, comments, `set-desc`, field, state and hours changes) preview until
  `--yes`. The env var wins over the config key. Every command accepts `--yes`, so a caller can pass it uniformly.

When you rotate the PAT, record the new expiry so the warnings stay accurate:

```bash
node index.js config --pat <new-token> --pat-valid-to <YYYY-MM-DD> --pat-name "<label>"
```

Expiry overrides via env: `AZURE_PAT_VALID_TO`, `AZURE_PAT_NAME`, `AZURE_PAT_WARN_DAYS`.

### Unknown flags abort the run

`parseArgs` accepts anything starting with `--`, so an unrecognised flag would otherwise be
dropped in silence and the command would run **without it** — a dropped `--yes` becomes a
dry run, a dropped `--project` changes which project is addressed. So an unknown flag is a
hard failure:

```
$ node index.js wi get 1234 --porject Platform
ERROR: Unknown flag(s) — nothing was run:
  --porject   did you mean --project?
```

Exit 1, and no request is made. The suggestion is the closest known flag within two edits,
or `(no close match)`. `--no-strict-flags` downgrades this to a warning for an unattended
pipeline — don't reach for it to get past a typo.

Flag validity is **global, not per-command**: passing a flag some other command reads is
accepted and ignored.

### Exit codes

| Code | Meaning |
|---:|---|
| `0` | Success. |
| `1` | Any error — bad arguments, unknown flag, auth failure, HTTP error, or a guard refusing a write. |
| `2` | Only from `wi comment`: the work item has long-form custom fields and neither `--field` nor `--as-comment` was given. Nothing was posted; see [Field-routing gate](work-items.md#field-routing-gate). |

**stdout carries the answer; stderr carries everything else** — PAT-expiry warnings, retry
notices, anchor corrections, progress and verdicts. A non-empty stderr does not mean
failure, so read the exit code. `--json` output is therefore always safe to parse.

---

## Configuration and identity commands

### `config` — Show or set configuration

```bash
node index.js config                              # show current config (PAT masked) + expiry status
node index.js config --pat <token>                # set PAT
node index.js config --org <org>                  # set organization
node index.js config --project "<project>"        # set default project for bare work item ids
node index.js config --repo "<repo>"              # set default repo for bare PR ids
node index.js config --base-url <url>             # set base URL
node index.js config --pat-valid-to <YYYY-MM-DD>  # record PAT expiry (drives the warning)
node index.js config --pat-name "<name>"          # label the PAT (shown in warnings / pat check)
node index.js config --pat-warn-days <n>          # warning window in days (default 30)
```

---

### `pat check` — Validate the PAT

```bash
node index.js pat check
```

Tests the PAT with a cheap, low-scope call (`connectionData`) and reports the authenticated identity, plus the configured name, expiry date, and days remaining. A valid PAT resolves to a real identity; an invalid/expired/revoked one resolves to the anonymous identity and is reported as a failure. Run this whenever a command starts returning auth errors, or to confirm a freshly-rotated PAT.

---

### `whoami` — Verify auth and list projects

```bash
node index.js whoami [--profile <name>]
```

Confirms the active profile's PAT works and prints the org plus every project it can see. Use it to check reachability and to discover project names for `--project`.
