# Labels ledger handoff

The existing labels collector is vendored unchanged from the public core revision
in `legacy-labels/SOURCE.json`, with its MIT license. Its cost ceilings, endpoint
price checks, four-hour windows, uncertain reservations and stable request IDs
are preserved; the Center only decides when, within them, to ask. The ledger
remains SQLite, located on the center's persistent volume; it is separate from
article data. It is not recreated from feed JSON.

Stop the original labels timer and wait for its current collector process to
finish. Use SQLite's online backup API to copy the entire database, verify
integrity, every table's row count/hash, monthly spent/reserved totals and request
identities. Keep the original stopped database as recovery material. Do not run
two collectors against divergent copies of the same billing ledger.

Set `RSSD_LABELS_CONFIG` to a private 0600 JSON file:

```json
{
  "orgId": "existing-owner-organization",
  "database": "/config/rssd/labels.sqlite",
  "collectionEnabled": false,
  "tokenFile": "/config/rssd/labels-token",
  "collectAt": ["09:00", "15:00"],
  "monthLimitMicros": 1500000
}
```

The last two settings are optional; see "When it collects".

The center's authenticated `/api/rssd/v1/labels` reads only the existing database.
It retains the old feed schema, permits the matching organization's owner and
scoped devices, and limits reads to 90/minute per actor. Reads do not import the
provider or create a blank ledger. The provider token is never read by the HTTP
path and never returned in a feed.

After the final handoff is verified, set `collectionEnabled: true` and
`RSSD_LABELS_COLLECTION_ENABLED=1`. PM2 starts the existing collector under flock.
The token file is private 0600 and contains only the existing TikHub token. Each
loop checks the current enable flag; stopping waits for the platform being asked
and leaves the rest due. Paid requests still require their original persistent
reservation and price check.

## When it collects

The vendored ledger allows one paid request per platform in each four-hour
window (starting 00:00, 04:00, … UTC) and five US dollars a month. Within those
limits two optional settings make collection rarer and cheaper:

- `collectAt` lists times of day in Beijing time (UTC+8), the clock the ledger
  already uses for its months, for example `["09:00", "15:00"]`. One to six
  times, each in a four-hour window of its own. Without it the worker asks at
  the start of every window, as the original collector did.
- `monthLimitMicros` is the Center's monthly limit in millionths of a US dollar,
  from 1 to `5000000`. A platform whose maximum price no longer fits is held
  back before any network request, and the board shows this limit. Without it
  the ledger's five dollars apply.

The worker reads the ledger every minute and contacts the provider only for a
platform that is due. A request, whatever its outcome, covers the planned time
in its own four-hour window, whether it came before or after that time, and the
platform is next asked at the first planned time after that window. With
`["09:00", "15:00"]`, a request at 08:00 or a catch-up at 08:30 therefore
counts for 09:00, and a catch-up at 12:30 counts for 15:00. A platform that
missed a time, for example while the worker was stopped, is asked once when the
worker is back, not once for every missed time. A platform the monthly limit
holds back is looked at again at the next planned time, also after the month
turns or the limit is raised, and follows an edited `collectAt` at once. A
failed price check reserves nothing and is tried again fifteen minutes later.
The board's next update (下次更新) shows when each platform is asked next: its
planned time, or the retry after a failed price check. A bad `collectAt` or
`monthLimitMicros` stops both the worker and the board until it is fixed.

At most one request per platform falls between two planned times, so the
monthly maximum is about the number of planned times in the month multiplied
by the per-cycle maximum: with the current endpoints 16,500 millionths of a
dollar a cycle, about 1.02 US dollars a month at two times a day.

Backups must use `sqlite: [{"label":"labels","source":"HOST-PERSISTENT-PATH/labels.sqlite"}]`
in the encrypted backup configuration. This creates an online, integrity-checked
SQLite snapshot including committed WAL rows. Do not copy the live database as
an ordinary archive file. Include the private labels configuration and token in
the protected configuration allowlist. Restore the verified ledger before
enabling the collector.
