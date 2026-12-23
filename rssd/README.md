# RSSD Center

RSSD extends the pinned Postiz v2.25.1 product with a multilingual work library,
workspace-scoped demand pool, device credentials, immutable revisions and durable
publication intents and verified site delivery. It retains Postiz authentication and integrations. This is an
AGPL-3.0 derivative; see the repository LICENSE and upstream notices.

The owner interface is `/rssd`. The backend routes are `/rssd/v1`; the existing
reverse proxy exposes these as `/api/rssd/v1`. Browser requests use the existing
Postiz session and organization. Devices use separately generated, revocable
`Bearer` credentials scoped to selected workspaces. Device tokens are displayed
once and stored as SHA-256 fingerprints on the server.

`schema.sql` is an additive migration only. Its tables are also represented in
the main Prisma schema so the existing Postiz startup procedure cannot treat
them as unknown tables. Back up the existing database before applying changes.
Do not use schema reset or accept-data-loss to deploy this change.

For a new self-hosted installation only, set `RSSD_INITIALIZE_EMPTY_DATABASE=1`.
CI generates the initial schema from the pinned Prisma model and packages it in
the image. Startup uses that SQL without downloading a Prisma engine. Initialization
refuses a partially populated database; an existing Postiz database receives only
the additive RSSD migration. The first-install flag does not reset existing data.

`protocol.cjs` is a versioned MIT protocol dependency from the RSSD core repository;
`protocol.source.json` records its source fingerprint. Core maintains its source.

The same holds for every file listed in `protocol.source.json` and for
`writing-defaults-v1.cjs` (`writing-defaults.source.json`): they are byte copies of files under
`contracts/` in core, written by core's `scripts/sync-rssd-protocol.mjs` and
`scripts/sync-writing-defaults-contract.mjs`. Do not edit them here. Change the file in core,
merge that, then run the sync script against a Center checkout and open a pull request with the
result. `protocol-source.test.cjs` fails when a copy no longer matches its recorded hash.

## Verification

An edition that goes out for publication is held to delivery rules in one of two ways.
A claim that froze rules is checked against them from the edition's notebook
(`validateWritingDelivery`). A demand may set its own picture minimum (`images`), for
example 0 for a topic with no picture that may be used; that is the only task adjustment
to pictures Center accepts. An edition that records a task picture adjustment must record
the demand's, or it is refused with `writing_defaults_conflict` (409); one that records
none is still held to the demand's minimum. Every other publishing edition (an edit made outside a
claim, through `/submissions` or the editorial bridge; a translation; an update; a saved
draft published by a visibility action; a stored English revision sent to the site) is
checked against its section's current rules from its public Markdown
(`validatePublicDelivery`): picture count, alt text and captions. There a problem the
last revision that went out already had is let through, so a work written before the
rules can still be corrected; only what the new revision adds is refused, with
`writing_delivery_incomplete` (400). A work with no such revision is checked in full.
A translation's alt length is not checked. Drafts are saved unchecked. A section the
active catalog does not cover, and every section while the catalog cannot be read, is
held to nothing on this second path.

Writing defaults are a public text/data bundle compiled from the core GitHub
repository. Publish a validated catalog before starting new writing claims:
`node rssd/writing-defaults.cjs publish catalog.json /config/rssd-writing-defaults/active.json`.
Set `RSSD_WRITING_DEFAULTS_FILE` for another path. Publishing retains immutable
hash-named versions and atomically switches the active file. No database migration
or organization data is involved. The GET-only `/rssd/public/v1/writing-defaults`
and `/:workspaceId/:sectionId` routes expose only that public catalog without a
device credential. Write claims freeze the full selected rules, also when a demand
claimed before rules existed is claimed again after a release or expiry; a demand
keeps the rules frozen by its first such claim. Translations, updates, resumed claims
and write demands that already delivered an edition keep their previous contract.
A new write demand is refused with `writing_defaults_scope` (409) where the active
catalog has no rules for its section that resolve (the section is not listed, or its
rules there fail validation), and with `writing_defaults_unavailable` (503) while the
catalog cannot be read; goals queue none there and say why. A queued demand whose
rules cannot be frozen when a claim reaches it is set aside: it becomes `blocked`,
held by no device, with the reason in `payload.lastError` and the error code in
`payload.setAside`, and the claim takes the next demand. Where its section has no
rules (`writing_defaults_scope`), every queued demand there that needs them is set
aside with it, and they return to the queue at the first claim in their workspace
after a catalog resolves the section again. One whose rules, frozen by an earlier
claim, no longer validate (`writing_defaults_invalid`) stays aside and no longer
counts toward its goal. A claim that names a demand by `demandId` gets the 409 and
changes nothing. The owner may cancel a set-aside demand (撤销任务 in the work
centre) or release it, and a device may cancel it. A queued demand whose section
has left its Center workspace is set aside the same way (`section_removed`) and
returns at the first claim in its workspace after the section is back; a workspace
save that would drop a section with queued, claimed or blocked demands is refused
with `section_in_use` (409).
New baseline-bound publications check the claimed baseline,
actual notebook image references and captions. Draft storage remains available.
The portable contract and fingerprint are maintained by core's
`scripts/sync-writing-defaults-contract.mjs`.

Obsidian plugin releases are public, signed builds of the RSSD plugin; every vault
installs a newer one by itself. `node release.mjs publish` in rssd-obsidian builds,
signs and uploads a release, then runs
`node rssd/obsidian-plugin-releases.cjs publish <release folder> /config/rssd-obsidian-plugin`
here. The first publish passes `--key <release-key.pub>` to pin the release key. From
then on, a release must verify against the pinned key, a version is never lowered or
reused, publishing the same release again changes nothing, and `latest.json` is
replaced atomically. Files are kept by hash, and only the newest three releases keep
their files. After the release key is rotated, remove the pinned
`release-key.pub` from that folder, so the next publish can pin the new key. Set
`RSSD_PLUGIN_RELEASES_DIR` for another folder. No database migration
or organization data is involved. The GET-only `/rssd/public/v1/obsidian-plugin/latest`,
`/releases` (every published release, newest first, without files or signatures) and
`/files/:sha256` routes serve only those public releases without a device credential.
Vaults verify the signature themselves, against the key compiled into the plugin they
run. Once a start, a vault reports what it runs with its own device key:
`POST /rssd/v1/client` with `{kind, version, app?, platform?}` (`kind` is `obsidian`,
`desktop` or `headless`). The Center keeps the last report on the device row
(`rssd_workers.client`, added by `schema.sql`) and only shows it, on 配置 → 插件与设备.

Use Node 22.19 and pnpm 10.6.1 with the committed lockfile. Run the backend build
and frontend TypeScript check. The build packages `rssd/*.cjs` alongside the Nest
output so deployment does not rely on a sibling private checkout.

The integration tests require a disposable PostgreSQL database whose name starts
with `rssd_` and contains `test`. Set `RSSD_TEST_DATABASE_URL`, or point
`RSSD_TEST_DATABASE_URL_FILE` at a private pg connection JSON file, then run:

```sh
node --test rssd/store.test.cjs
```

Tests use synthetic organizations, works and devices. They cover concurrent
claims, request replay, stale revisions, revoked claims/credentials, partial
language submissions, frozen policies, organization isolation, rollback, fenced
publisher leases, lost delivery responses and public content verification.

## Site publishing

Configure site destinations and workspace section policies in the owner interface.
Each destination has a separate receiver credential, encrypted with AES-256-GCM.
Set a persistent `RSSD_ENCRYPTION_KEY` of at least 32 characters (otherwise the
existing `JWT_SECRET` is used). Include that key in the encrypted recovery backup;
changing it without re-encrypting credentials makes existing destinations unusable.
Device APIs never return destination secrets.

The dispatcher starts only with `RSSD_DISPATCH_ENABLED=1`. Keep it off during
migration and restore until publication identities have been reconciled. It uses
the core receiver's `/api/rssd-receiver/v1/sites/:siteId/submissions` contract and
checks the original request before retrying uncertain delivery. Publication becomes
`published` only after the receiver activates a release and the corresponding
unauthenticated `rssd-content` file matches the submitted packet. Failed builds or
missing authorization become `blocked`; an owner can resume the original request.
Discourse destinations use the existing forum API key and username, an explicit
category, and a stable external topic identity. They retain a creation intent
before sending; an uncertain missing topic needs reconciliation instead of an
automatic second creation. Updates compare the previous accepted raw body before
changing the same first post. Public readback is checked without API credentials.
The contract follows the [Discourse API](https://docs.discourse.org/), including
external-ID lookup and original-text conflict checks. Tests use a synthetic forum.
Postiz destinations send a work's per-platform text to a connected social channel
through the Postiz service that runs with the Center; see
[POSTIZ-CONNECTOR.md](./POSTIZ-CONNECTOR.md). The Postiz service's own scheduling
continues independently.

Publication intents are distinct from published receipts. Until destination
dispatch and verified readback are configured, a queued intent is not a public
publication. Migration and browser-export work remain separate delivery gates.

## Legacy cutover

`node rssd/migration-cli.cjs import ORGANIZATION PRIVATE-DIRECTORY` imports a
verified final legacy bundle without publishing it. Staged workspaces expose
`writable: false` and cannot create/claim demands or accept submissions. Lists
support bounded `limit` and `offset`; work search covers the latest full text.
Private editor branches use a separate staged-drafts API and do not grant
publication or production access. Their bases still require reconciliation with
the final legacy snapshot. An existing writable workspace with no migration row
requires a separately fenced bootstrap; a new workspace and fence are created
atomically. Import uses a renewable five-minute owner lease: concurrent attempts
are refused; an interrupted attempt can resume the same manifest after expiry.

After the original writer is disabled, in-flight publication is drained and every
pending manuscript has a recorded destination, run
`node rssd/migration-cli.cjs activate ORGANIZATION SITE PRIVATE-EVIDENCE.json`.
If private staged branches exist, first run `node rssd/migration-cli.cjs
reconcile ORGANIZATION SITE PRIVATE-EVIDENCE.json` repeatedly until its
`pending` count is zero. The first call freezes the evidence and branch-history
hash under a persistent `reconciling` fence; each later call commits at most
eight private promotions and can be retried after a crash. Ordinary writes stay
fenced until final activation verifies every promotion and the original import.
An incompatible final legacy snapshot returns `staged_reconcile_conflict`;
both the branch and snapshot must be retained for a deliberate human merge.
The operator must independently recheck the original writer's live fence,
queues and unchanged snapshot before every batch and final activation: the
evidence file and Center alone do not prove that external condition.
The private operator receipt must contain `receiptId`, `oldWriterDisabled: true`,
`inFlightCount: 0`, `pendingWorkReconciled: true`, `receiverRelease`,
`rollbackReference`, and the final `sourceDatabaseSha256`, `editionIndexSha256`,
`baselineSha256`. Activation checks these against the imported database and
preserves the evidence hash. Repeating the same activation is safe; changing its
evidence or importing over an active workspace is rejected. This operator receipt
records external cutover checks; it does not itself disable an old server.
The receipt ID must be `<runId>:<siteId>` with a valid run ID, and the receiver
release must use only letters, numbers, `.`, `_`, `:` and `-`, so that an
activated site can produce a valid scoped device proof.

Activation does not enable the dispatcher or broaden destination policies.
During isolated restoration also set `RSSD_POSTIZ_ORCHESTRATOR_ENABLED=0` and
isolate network access. Real authorization data must never be used by a test
publisher. Keep the normal Postiz orchestrator enabled in production.
