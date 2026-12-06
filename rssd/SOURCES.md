# RSS sources

The RSS 源 board shows which feeds each workspace subscribes to. The list is not
edited in the Center. It is one catalogue file kept with the sites
(`subscriptions.json`, version 1: workspaces, each with folders and feeds), and
the owner uploads it whole. Code: `sources.cjs`,
`apps/frontend/src/components/rssd/sources.tsx`.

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

## What it does not do

The Center does not fetch the feeds. The board says what is subscribed, not
whether a source still answers or when it last had a new entry; the feeds are
read by the writing devices. A feed with a connector is served by a local
service on a writing device and could not be fetched from the Center at all.

Fetch state would need a fetcher beside the Center. Two facts from the current
catalogue matter for that: an address subscribed by several workspaces is one
feed to fetch, so the fetcher's list is the distinct addresses, with the
catalogue saying which workspaces use each; and a fetcher that allows an address
once per account (Miniflux does) cannot mirror the catalogue workspace by
workspace under one account.

## API

Both owner only.

- `GET /api/rssd/v1/sources` answers `{uploaded:false, spaces:[]}` or
  `{uploaded:true, hash, uploadedAt, spaces:[{spaceId, siteId, name, folders:[{id, name, parentId}], feeds:[{id, url, siteUrl, title, folderId, sourceType, refreshIntervalMin, archived, connectorId}]}]}`.
- `POST /api/rssd/v1/sources/catalog` takes the catalogue file as its JSON body
  (up to 4 MB, 50 workspaces, 3,000 feeds in one workspace, 10,000 in all) and
  answers `{changed, hash, spaces, feeds}`.

The catalogue is not exposed to devices or through MCP.
