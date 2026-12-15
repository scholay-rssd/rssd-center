# Minicod

Writers look journals and papers up in [Minicod](https://www.minicod.com):
journal metrics and rankings (JCR, the CAS and Xinrui zones, SJR, CWTS, the
early-warning list), the submission experiences researchers left on sites such
as 发表记, MedSci and SciRev, and papers from Semantic Scholar, OpenAlex and
PubMed. The Center keeps the API key and asks Minicod for its devices and the
owner. A device needs only its Center credential; the key never leaves the
server. Code: `minicod.cjs`.

## What a caller can ask

`POST /api/rssd/v1/minicod` with `{operation, params}`:

| Group | Operations |
| --- | --- |
| Journals | `jnl/journals/search`, `batch`, `get`, `autocomplete`, `comments`, `timeline`, `compare` |
| OpenAlex works | `olx/works/search`, `get`, `doi` |
| Semantic Scholar | `stc/papers/search`, `search/match`, `get`, `doi` |
| PubMed | `pmd/papers/search`, `get`, `doi`, `fulltext` |

`params` is the JSON body Minicod documents for the operation
(<https://www.minicod.com/docs>). The answer is `{operation, readAt, data}`, with
Minicod's `data` unchanged. `GET /api/rssd/v1/minicod` says whether this Center
has a key: `{configured, operations}`. The MCP tool `rssd_minicod` takes the same
two arguments.

Devices and the owner may ask; other members of the organization may not.
Nothing Minicod answers is stored in the Center. Exports, `chat/completions` and
every operation not listed above are refused before Minicod is asked.

The comments of a journal are individual researchers' reports, each with the
site it came from (`source_name`, `source_url`). Writers cite them as reports,
not as facts about the journal.

## Limits

One key may make 3 calls a second and 60 a minute. The Center keeps to that for
all its callers together: a burst waits up to five seconds for a free second, a
full minute is refused with 429 `minicod_busy`, and one caller may use at most 40
of the 60. Minicod bills every call.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `minicod_unavailable` | 503 | No key for this organization, an unreadable configuration, or a key Minicod rejects |
| `minicod_quota` | 503 | Minicod says the key's quota is used up or its subscription has lapsed |
| `minicod_plan` | 403 | Minicod keeps this query for a higher membership tier than the key's |
| `minicod_busy` | 429 | A limit above, or Minicod's own |
| `minicod_operation` | 400 | Not one of the operations listed |
| `minicod_invalid` | 400 | Minicod refused the parameters; its message is passed on |
| `minicod_not_found`, `minicod_gone` | 404, 410 | No such journal or paper, or one that was merged away or deleted |
| `minicod_unavailable` | 502 | Minicod did not answer, answered an error or something unreadable |

No message ever contains the key or the configuration path.

## Configuration

Set `RSSD_MINICOD_CONFIG` to a private 0600 JSON file:

```json
{"orgId": "existing-owner-organization", "apiKey": "sk-…"}
```

`endpoint` is optional and defaults to `https://www.minicod.com/`. The file is
read on every call, so a new key takes effect without a restart. Keep it with the
Center's other private configuration and back it up the same way. Without the
variable, or for another organization, the routes answer 503
`minicod_unavailable` and the device connector shows Minicod as not configured.

## Writers

The rssd device connector `minicod:` (rssd `docs/mounts.md`) is the usual way
in: an order that declares `mount: minicod:journal=<ISSN>` has the device read
the journal's record and its comments through this route before the writer
starts, and freezes what it read with the task.
