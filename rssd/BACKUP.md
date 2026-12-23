# Encrypted recovery backups

`backup.py` runs on the Docker host, outside the application container. Its
configuration and rclone OAuth token are private files (0600). The host has only
an age **public recipient**; keep the recovery identity separately on an owner PC.

Prerequisites: Python 3.11+, Docker, age and rclone. Configure a dedicated Google
Drive remote with `scope=drive.file` and its own backup folder. This scope grants
access to files created by that app, rather than existing unrelated Drive files.
Use an owner-managed OAuth client; do not copy a chat connector's credentials.
See [rclone Drive configuration](https://rclone.org/drive/#scopes).

For first-time authorization on an owner PC, create a Google Cloud Desktop app
OAuth client, enable Drive API, and download its client JSON privately. Configure
only `https://www.googleapis.com/auth/drive.file` in the consent screen. For a
personal External application, complete the owner's consent and publishing steps
in Google Cloud so that a Testing-mode grant does not expire after seven days.
No payment, broad Drive scope, or shared chat-connector credential is required.
Use a current official rclone build on the PC and backup host, then run:

```sh
python3 rssd/authorize-drive.py --client-json /private/google-desktop-client.json --rclone /path/to/rclone
```

The helper protects its configuration directory, keeps the client secret out of
command arguments and output, requests `drive.file`, and lets the owner complete
Google's browser flow. The secret is stored as written in the 0600 configuration:
rclone sends a drive `client_secret` to Google unchanged, so an obscured value is
rejected as `invalid_client`.
It writes `~/.rssd-recovery/drive/rclone.conf`; do not paste that file or the OAuth
JSON into chat or a repository. Copy the verified configuration over SSH to the
backup host's private directory. Create `RSSD-recovery` through this new remote;
an existing folder created by another application may not be visible with this
scope. `--prepare-only` prepares a configuration without opening a browser.

Example `/etc/rssd-backup/config.json` (all values below are placeholders):

```json
{
  "stateDirectory": "/var/lib/rssd-backup",
  "recipient": "age1REPLACE_WITH_OWNER_PUBLIC_RECIPIENT",
  "rcloneConfig": "/etc/rssd-backup/rclone.conf",
  "remote": "rssd-drive:RSSD-recovery",
  "localKeep": 1,
  "databases": [
    {"label": "postiz", "container": "postiz-postgres"},
    {"label": "temporal", "container": "temporal-postgresql"}
  ],
  "configuration": [
    {"label": "environment", "source": "/opt/postiz/.env"},
    {"label": "compose", "source": "/opt/postiz/docker-compose.yaml"},
    {"label": "center", "source": "/opt/postiz/data/config", "exclude": ["rssd/media", "rssd/labels.sqlite*"]},
    {"label": "temporal", "source": "/opt/postiz/dynamicconfig"}
  ],
  "sqlite": [{"label": "labels", "source": "/opt/postiz/data/config/rssd/labels.sqlite"}],
  "archives": [
    {"label": "uploads", "source": "/opt/postiz/data/uploads"},
    {"label": "media", "source": "/opt/postiz/data/config/rssd/media"}
  ],
  "articles": [{"label": "articles", "container": "postiz-postgres", "database": "postiz-db-local"}]
}
```

Add the separate RSSD media directory to `archives` if it is outside uploads.
`exclude` on a `configuration` or `archives` entry lists paths relative to its
source, or glob patterns, to leave out: a folder another entry archives by
content (`rssd/media`) or a live SQLite file taken by an `sqlite` entry.
Configuration is copied into every snapshot, so it must stay small.
Do not include the backup state directory within any source directory. Article
export requires the RSSD schema; enable it after installing the center migration.
All Postiz databases and roles are dumped, including existing channel identities
and receipts. The contents of unlogged tables are left out
(`--no-unlogged-table-data`). There are two such tables, both kept in no backup
and empty after a restore: `rssd_relay_envelopes`, sealed messages that wait for
a device, and `rssd_ai_reviews`, copies of questions and answers for security
review, which are deleted after 30 days (`SITE-SERVICES.md`, The device relay
and Compliance records). Any other
dump made of this database, by the host's own script or before a switch, needs
the same option. It also needs an end, eight weeks at most: that is how long the
sites' notices and `SITE-SERVICES.md` say deleted data can still be in a backup.
Configuration is allowlisted. Article revisions are archived in
incremental JSONL batches; media is content addressed. Every object is encrypted
before upload. The recovery manifest records plaintext and ciphertext hashes.

Copy the scripts to `/opt/rssd-backup/`, run one backup manually, and verify its
Drive receipt before installing/enabling the supplied systemd service and timer.
The timer runs daily at 03:30 UTC with up to 20 minutes of jitter. A host lock
prevents overlap. Resource limits keep backup work below half one CPU and 512 MiB.

New media and article objects are encrypted into a staging folder and sent in
batches of up to 256 MiB or 1,000 files (`batchBytes`, `batchFiles`): one rclone
copy and one remote listing per batch, which checks the size and MD5 of every
file before the object index records it. A first run over a few thousand
pictures therefore takes minutes rather than hours. A restore fetches all the
objects a snapshot needs in one call as well.

A run stopped by SIGTERM (the unit's start timeout or `systemctl stop`) removes
its work folder and records `failed`. A run killed outright leaves its work
folder behind; the next run, holding the lock, removes it before it starts.

Completed recovery snapshots keep the newest `localKeep` (default 3) locally, and 14 daily plus 8 weekly
copies on Drive. An expired snapshot is deleted there for good, not moved to
Drive's trash, which would hold it another 30 days, past those eight weeks.
Historical article/media objects remain archived; retention never removes
objects required by surviving snapshots.
Uploads and receipts must pass remote size and MD5 checks before retention runs.
A missing historical object or failed upload stops cleanup and leaves the last
successful backup available. `status.json` contains a bounded health receipt;
never expose the configuration, token or `objects.json` through a public endpoint.

The Center's health panel reads that receipt. Mount the state directory
read-only into the Center container and name the file in
`RSSD_BACKUP_STATUS_FILE`, for example `/var/lib/rssd-backup:/rssd-backup:ro` and
`/rssd-backup/status.json`. Mount the directory, not the file: the backup
replaces `status.json` by renaming a new file over it, and a single-file bind
mount keeps showing the file it was first given. The directory holds only
ciphertext, hashes and the receipt; the container already holds the plaintext
it was made from. The panel
shows `healthy` for a verified snapshot under 36 hours old, `stale` after that,
and `running`, `failed` or `unavailable` (the file cannot be read) otherwise.

## Restore into isolation

Download a completed ciphertext and its receipt. On the owner PC or an isolated
restore host with the owner's key, run:

```sh
python3 restore-backup.py --config private-config.json --snapshot rssd-DATE-ID.tar.age \
  --sha256 SHA_FROM_RECEIPT --identity /private/recovery.agekey --output /private/new-restore
```

The destination must not exist. The tool rejects traversal, links and duplicate
archive entries, verifies every restored file and media object, and writes
`RESTORE-VERIFIED.json`. It does not start a database or publisher. Import the SQL
into isolated matching PostgreSQL versions, restore the allowlisted configuration
and uploads, and start the matching RSSD image with `RSSD_DISPATCH_ENABLED=0` and
`RSSD_POSTIZ_ORCHESTRATOR_ENABLED=0`. Verify works, revisions, destination identities
and uncertain receipts before enabling either dispatcher. Do not run restored
publishers while the original center is still writing to the same destinations.

Client applications have gone on since the backup was made. Before the restored
Center serves its sites, run these two in its database:

```sql
UPDATE rssd_storage_accounts SET rev=rev+1000000;
DELETE FROM rssd_account_sessions;
```

The first moves every account's change number past the cursors that were handed
out since. A client that stands ahead of its account would otherwise be told of
nothing until the number has caught up, and miss those changes for good. The
second signs everyone out: a sign-in that was ended since the backup, such as
that of a device its owner removed, would otherwise be good again.

What clients stored since the backup is not in it, and they are not told. The
devices that have it keep it. An object comes back to the Center when one of
them next changes it: that write is refused once with what the Center has, as
any write is that another device was ahead of.
# SQLite operational ledgers

Add `sqlite` entries with a unique `label` and existing host `source` path for
the migrated labels ledger. The backup uses SQLite's online backup API and
checks integrity; it includes committed WAL data without copying live files.
These snapshots are verified with the other database files during recovery.
Keep live SQLite files out of ordinary `archives` and `configuration` inputs.

