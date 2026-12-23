# Connectors

A connector is code in the Center that calls an outside service. `connectors.cjs`
lists every one of them, and the owner sees the list under 设置 → 运行状况. The
list answers, for each connector: what it is, where its configuration comes from,
whether it is configured and switched on, whether it runs on a schedule or on
demand, and when it last succeeded and last failed.

Reading the list calls no outside service. `GET /rssd/v1/health` returns it as
`connectors`; it is for the owner only.

## What an entry holds

| Field | Meaning |
| --- | --- |
| `id`, `name`, `service` | The connector, its name on the page, and the service it calls |
| `mode` | `scheduled` (a worker reads on a plan), `on_demand` (asked when a caller needs it), `outbound` (the publication queue sends to it), `inbound` (the service calls the Center), `host` (a timer on the host) |
| `schedule` | The plan in words, when there is one |
| `config` | `kind` (`private_file`, `environment` or `database`) and the names of the variables. Never a value, an address or a path |
| `switch` | The variable that must be `1` for the connector to run, or `null` |
| `configured`, `enabled` | Whether the configuration is present for this organization, and whether the connector runs |
| `state` | `healthy`, `partial`, `failed`, `stale`, `waiting` (nothing has happened yet), `disabled` (configured, switched off), `not_configured`, `unavailable` (its state could not be read), `running` (backup only) |
| `lastSuccessAt`, `lastFailureAt`, `lastError` | The last success, and the last failure still on record with its reason |
| `detail` | One line of counts, when there is something to count |

## Where the state comes from

| Connector | Read from |
| --- | --- |
| `hot`, `site-metrics-ga4`, `site-metrics-clarity`, `sources` | Their own tables: each read already records its outcome |
| `labels` | The labels ledger (SQLite), through `RssdLabels.health` |
| `publish-site`, `publish-postiz`, `publish-discourse` | `rssd_publications`, grouped by the kind of destination |
| `community` | The callbacks the forum has sent |
| `backup` | The status file the host's backup job writes |
| `minicod`, `site-ai`, `mail` | `rssd_connector_state` |

The last three keep no ledger, so each call notes its outcome through a
`ConnectorLog`. A note never fails the call it describes. Successes in a row are
written at most once a minute; a failure is written at once, and so is the first
success after it. A failure counts only when the service could not be reached or
read, or refused the Center itself (its key, its quota). A request the service
answered with "not found" or "invalid" shows the connector working.

A reason is the connector's own short wording. It must not carry a key, an
address or a file path: mail keeps only the error code, the site AI only the
HTTP status.

## Adding a connector

1. Add an entry to `CONNECTORS` in `connectors.cjs`.
2. Add its status reader there. If the connector keeps its own record of each
   read, read that; if not, give the module a `log` and note each outcome.
3. Add it to the table above and to `docs/connectors.md` in the rssd repository.

`connectors.test.cjs` fails when an entry has no status.
