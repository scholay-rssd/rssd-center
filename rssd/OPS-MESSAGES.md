# Operations messages v1

Operations messages relay one allowlisted maintenance action from the owner, or from a device the owner allowed, to one receiving device, and carry that device's report back. They exist so a maintainer can ask a headless writer such as Grok to install an official release or resume a claim without an SSH session or a human relaying the instruction. Implementation: `ops-messages.cjs`. Design and owner decisions: `deploy/docs/center-ops-messages-design.md` in the private deploy repository.

## Capabilities

Both are rows in `rssd_worker_grants`, granted and revoked only by the owner (`POST /workers/:id/grants`, `POST /workers/:id/grants/:grantId/revoke`, or the device's permissions drawer). Neither has a workspace scope; `workspaceIds` must be empty.

| Operation | `destinationIds` | Allows |
| --- | --- | --- |
| `opsReceive` | empty | taking and reporting messages addressed to this device |
| `opsDispatch` | `worker:<id>` for each target | sending messages to those devices, which must hold `opsReceive` |

A device never sends to itself. Grants are read again inside each transaction, so a revoke takes effect on the next call. `GET /coordination/overview` reports `capabilities.opsDispatch`, `capabilities.opsReceive` and `contracts.opsMessages {version, actions}`.

## Actions

The allowlist is fixed in Center and in the receiving routine; anything else is refused with `unsupported_action`, and unknown parameters are refused by name.

| Action | Parameters | Center checks |
| --- | --- | --- |
| `install_release` | `commit`, `runId`, `artifactId`, `artifactName`, `zipSha256`, `expiresAt` | 40-hex commit; positive integer IDs; `artifactName` is `rssd-headless-{linux,darwin}-{x64,arm64}-<commit>`; 64-hex SHA |
| `resume_demand` | `demandId`, `workspaceId`, `sectionId`, `agent` | the demand exists, is in that workspace and section, and is claimed by the target device |
| `status_report` | none | none |

Center never downloads or runs anything. The receiving device verifies the artifact against the official repository and follows its own fixed steps.

## Endpoints

All under `/api/rssd/v1`, with the existing owner session or device bearer credential.

| Endpoint | Who | Contract |
| --- | --- | --- |
| `POST /ops/messages` | owner, or a device with `opsDispatch` to the target | `requestId, targetWorkerId, action, params?, expiresAt?` (default 72 hours, 1 minute to 14 days); 201 with the message. Same `requestId` and content replays; different content is `request_conflict` |
| `GET /ops/messages` | owner sees all; a device sees what it sent or receives | `state` (comma-separated), `targetWorkerId`, `updatedSince` (oldest change first), `stale`, `limit` 1–200 |
| `GET /ops/messages/:id` | same | message with `deliveries` (time, status, error) and `result` |
| `POST /ops/messages/:id/cancel` | owner or sender | only `queued`/`delivered`; the owner may also close an `acknowledged` message that was never reported |
| `POST /ops/messages/next` | device with `opsReceive` | takes the oldest open message: 200 `{message, ackToken}` or 204. While one is taken and unreported: 409 `ops_in_progress` |
| `POST /ops/messages/:id/result` | the device that took it | `ackToken, state (done/failed/refused), result` (≤ 64 KB). Keys such as `token`, `secret`, `password`, `cookie`, `authorization`, `apiKey` anywhere in `result` are refused with `secret_in_result`. An identical repeat is accepted |
| `GET /workers/:id/ops-webhook` | owner | `{workerId, url, enabled, hasKey, updatedAt}`; never the key |
| `PUT /workers/:id/ops-webhook` | owner | `url` (HTTPS), `key` (16–4096 characters, no whitespace; required the first time, omitted to keep it), `enabled` |

States: `queued` → `delivered` (a push got 2xx) → `acknowledged` (taken) → `done` / `failed` / `refused`; or `expired` (untaken past `expiresAt`) or `cancelled`. The `ackToken` is returned once and stored only as a hash.

MCP: `rssd_ops_list`, `rssd_ops_get` for owners and devices; `rssd_ops_send`, `rssd_ops_cancel` with `opsDispatch` or as owner; `rssd_ops_next`, `rssd_ops_result` with `opsReceive`. Webhook keys are set only in the owner's browser, never as tool arguments.

## Push

When a message is created, Center POSTs `{"messageId":"ops-…","kind":"rssd-ops","version":1}` with `Authorization: Bearer <key>` to the target's webhook, if one is set and enabled. The body never contains the action or parameters: the receiver takes them with `next`. A failed push (non-2xx, timeout of 10 seconds, or unreachable) is retried 1, 10 and 60 minutes after the first attempt, four attempts in all, and at most 20 pushes an hour go to one device. The key is sealed with the destination cipher (`RSSD_ENCRYPTION_KEY`) under `ops-webhook:<orgId>:<workerId>`.

The receiver must also call `next` on its own schedule, so a message is handled even if every push fails.

## Dispatcher

With `RSSD_DISPATCH_ENABLED=1`, `tick()` runs once a minute: due pushes, expiry, and the `stale` flag, set when a message is still untaken two hours after it was sent or still unreported a day after it was taken. The maintainer lists `stale=true` messages and asks the owner to reach the device by email.

## Audit

`ops.send`, `ops.deliver`, `ops.ack`, `ops.result`, `ops.cancel`, `ops.expire` and `ops.webhook` go to `rssd_audit` with hashes and states only, never keys or tokens.
