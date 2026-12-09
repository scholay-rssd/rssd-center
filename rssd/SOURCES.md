# RSS sources

The RSS 源 board shows which feeds each workspace subscribes to and how each
source stands. It shows sources only, never their entries. The list is not
edited in the Center. It is one catalogue file kept with the sites
(`subscriptions.json`, version 1: workspaces, each with folders and feeds), and
the owner uploads it whole. Code: `sources.cjs`, `source-activity.cjs`,
`sources-worker.cjs`, `apps/frontend/src/components/rssd/sources.tsx`.

## What the Center keeps

One row per organization in `rssd_source_catalogs`: the latest upload, reduced to
what the board shows, with its SHA-256 and the time of the upload. Per feed that
is its ID, address, site address, title (the reader's own title for it, else the
feed's, else the address), folder, kind (`rss`, `podcast`), refresh interval,
whether it is archived and the ID of its connector. How a reader opens an entry,
translation switches and the connector list itself are dropped.

An upload replaces the catalogue. The whole file is checked first: an address
that is not `http(s)` or carries credentials, a feed naming a folder that is not
listed, or a duplicate ID refuses the file and leaves the stored catalogue as it
was. The refusal names the feed by its ID. Uploading the same content again
changes nothing. Each change is written to `rssd_audit` as
`sources.catalog.save`.

## Activity

The board also says how each source stands: whether its address still answers
and how recently it had an entry. A worker (`source-activity.cjs`,
`sources-worker.cjs`) asks every distinct address of the catalogue from time to
time and keeps, per address in `rssd_source_activity`:

- when it was last asked and when it last answered with a feed,
- how many times in a row it failed, the HTTP status and one fixed sentence
  saying why (never the address or a page's text),
- how many entries the feed lists and the dates of up to 100 of them,
- the feed's `ETag` and `Last-Modified`, so an unchanged feed answers 304.

Nothing else of a feed is kept: no title, link or text of an entry. The Center
shows sources, not what they publish.

From the dates the board derives a state: `active` (an entry in the last 30
days), `quiet` (in the last 180), `dormant` (longer ago), `undated` (a feed
whose entries carry no usable date), `refused` (the last answer turned the
Center's server away: HTTP 403, 418, 429 or 451, or the 202 that bot challenges
answer with) and `failed` (any other last answer that was not a feed). For both,
what was known of the entries stays. It also shows the newest entry's
date and how many entries fall in the last 7 and 30 days. Those counts come from
what the feed lists now, so a feed that lists only its last few entries counts
low.

What is asked:

- An address subscribed by several workspaces is asked once.
- A feed with a connector is served by a local service on a writing device. It
  is never asked and shows as 本地连接器.
- An address whose every subscription is archived is not asked.
- Only `http(s)` addresses that resolve to the public internet. An address on
  this host, a private or link-local network, or one that redirects to such a
  place, is refused before anything is sent.

The checks run from the Center's server. 读取失败 means the Center could not
read the feed. A writing device on another network may still read it. 被拦截
is the common case of that: anti-bot services (Cloudflare, AWS WAF and the
like) often turn away data-centre addresses and let a desktop through, so the
Center cannot tell whether such a feed is alive.

A feed is read within 20 seconds and 12 MB. When the time or the size runs out
first, the part that arrived is read: feeds list their newest entries first, so
it still dates the source. Its entry count is then the entries in that part.

### Turning it on

Set `RSSD_SOURCES_PROBE_ENABLED=1` on the Center's container. PM2 starts
`sources-worker.cjs` under flock (`/config/rssd/sources.lock`). No
configuration file is needed: the worker reads the stored catalogue of every
organization. `RSSD_SOURCES_PROBE_HOURS` (1 to 168, default 12) is how often an
address is asked.

Every five minutes the worker takes the addresses whose turn it is, at most 150
in a cycle and 20 of one host, asks four hosts side by side and the addresses of
one host one after another with a second between them. An address that keeps
failing is asked less often, down to once in four intervals. An address that
left the catalogue is forgotten on the next cycle. A request gives up after 20
seconds, 5 redirects or 12 MB.

Without the setting nothing is asked and every source shows 尚未探测. Switched
off later, the board keeps the state of the last check.

## API

Both owner only.

- `GET /api/rssd/v1/sources` answers `{uploaded:false, spaces:[]}` or
  `{uploaded:true, hash, uploadedAt, spaces:[{spaceId, siteId, name, folders:[{id, name, parentId}], feeds:[{id, url, siteUrl, title, folderId, sourceType, refreshIntervalMin, archived, connectorId}]}], activity}`.
  `activity` is `{enabled, intervalHours, addresses:[{url, state, checkedAt, okAt, failures, httpStatus, error, entries, latestEntryAt, recent7, recent30}]}`,
  one row per address that was asked. A feed is matched to its row by `url`.
- `POST /api/rssd/v1/sources/catalog` takes the catalogue file as its JSON body
  (up to 4 MB, 50 workspaces, 3,000 feeds in one workspace, 10,000 in all) and
  answers `{changed, hash, spaces, feeds}`.

Neither the catalogue nor the activity is exposed to devices or through MCP.
