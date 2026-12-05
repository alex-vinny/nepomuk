# Work item attachments

> [Docs home](README.md) · [Agent contract (AGENTS.md)](../AGENTS.md)

Pictures and files on a pull request: [Pull requests → Attach a file or a screenshot](pull-requests.md#attach-a-file-or-a-screenshot-to-a-pr).

## List attachments

```bash
node index.js wi attachments <wi-url>
```

Output: index, name, comment, download URL for each attachment.

---

## Attach a file

```bash
# Preview only — nothing is uploaded
node index.js wi attach <wi-url|id> ./report.pdf

# Actually attach it, with a comment describing what it is
node index.js wi attach 66360 ./report.pdf --comment "Analysis of 2026-09-17"  --yes

# Store it under a different name on the item
node index.js wi attach 66360 ./out/final.pdf --name "Royalties-66360.pdf" --yes
```

An upload is a write everyone watching the item sees, and removing the link (`wi detach`)
does not remove the blob, so the command **previews unless `--yes`** — the preview names the
target item, the resolved project, the byte count and the attachments already there.

Two behaviours worth knowing:

- **The project comes from the work item, not from your config.** A bare id would
  otherwise resolve to whatever `config --project` was last set to, and uploading the
  blob under one project while the item lives in another fails confusingly. The command
  reads the item's `System.AreaPath` and uses its root; `projectSource` in the preview
  says which it used.
- **A name already on the item is refused.** Azure accepts duplicate attachment names
  without complaint, and then `wi download <name>` silently resolves to whichever copy
  comes first. Rename with `--name`, or pass `--allow-duplicate` when you really do
  want two.

Refused before any bytes are sent: a missing file, a directory, a 0-byte file (Azure
stores it and the item shows an attachment that downloads as nothing), a file over
**60 MB**, and an item that already holds **100** attachments. Those last two are Azure
DevOps Services limits and are not raisable, so spending the upload first only buys a
rejection. (The 130 MB in the REST reference is the chunked-upload threshold, not the
attachment cap — it applies to an on-prem Server whose limit was raised.)

Also refused: `--name` on `wi download`, where the selector is positional. Left
accepted-and-ignored it would silently fetch a different file.

| Flag | Effect |
|---|---|
| `--yes` | Actually upload. Without it the command previews and exits 0. |
| `--name <n>` | Name on the work item (default: the file's basename). |
| `--comment "<text>"` | Attachment comment, shown next to the name in `wi attachments`. |
| `--allow-duplicate` | Permit a name that is already attached. |
| `--json` | Print the upload result (`id`, `url`, `name`, `relations`) plus `embedUrl`, the url to use inside a comment or field, instead of the human line. |

---

## Remove an attachment

```bash
# Preview only — nothing is removed
node index.js wi detach <wi-url|id> "report.html"

# Remove it, by exact name or by the 1-based index of `wi attachments`
node index.js wi detach 66360 "report.html" --yes
node index.js wi detach 66360 3 --yes
```

The usual reason is replacing a stale file: `wi detach` the old one, then `wi attach` the
new one under the same name. The command **previews unless `--yes`**; the preview names
the attachment, its comment and url, and the revision the item was read at.

What it does and does not do:

- **Only the link goes.** The file stays in the item's history and is still served at its
  url. Removing an attachment does not retract something that should never have been
  published.
- **The selector is required**, even when the item has one attachment, and two
  attachments with the same name are refused by name — pass the index instead.
- **The removal is pinned to the revision it was read at.** Azure removes relations by
  position, and positions shift when anyone adds or removes a link, so the PATCH carries a
  `test` of `/rev`. If the item changed in between, Azure rejects the whole patch and
  nothing is removed; read it again and repeat.
- **A picture shown in a field is reported.** When a field's HTML points at the
  attachment (an image pasted into the description, say), the command warns on stderr:
  that picture may stop showing once the link is gone. Comments are not checked.

| Flag | Effect |
|---|---|
| `--yes` | Actually remove. Without it the command previews and exits 0. |
| `--json` | Print the preview fields with the new `rev` and `attachmentsAfter`. |

---

## Download an attachment

```bash
# Download by index (1-based)
node index.js wi download <wi-url> 1

# Download by exact file name
node index.js wi download <wi-url> "screenshot.png"

# Specify output directory
node index.js wi download <wi-url> 1 --out ./downloads
```

If the work item has only one attachment, the selector can be omitted.
