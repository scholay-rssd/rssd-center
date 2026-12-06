# Hot lists

The 全网热榜 board shows the trending boards of other sites (微博, 知乎, 百度
and so on). The Center does not read those sites itself. A
[NewsNow](https://github.com/ourongxing/newsnow) service (MIT) runs beside the
Center and does the fetching; a small worker asks it for each configured board
and stores the answer in the Center's own database, and the board reads only
that. Code: `hot.cjs`, `hot-worker.cjs`, `apps/frontend/src/components/rssd/hot.tsx`.

## What is stored

For every title on a board: its text, its links, the short note the board prints
next to it (a heat figure, usually), its rank now, its best rank, and when the
Center first and last saw it. Nothing else NewsNow answers is kept. A title that
left its board is deleted after `keepDays`; a board taken out of the
configuration is deleted on the next cycle.

Tables: `rssd_hot_sources` (the state of each board's reads) and
`rssd_hot_items` (the titles). They are ordinary Center tables, so the database
backup covers them.

## NewsNow beside the Center

NewsNow is not vendored and not built here; it runs from its published image as
one more service in the Center's compose project:

```yaml
  newsnow:
    image: ghcr.io/ourongxing/newsnow:latest   # pin a digest once it is chosen
    restart: unless-stopped
    environment:
      INIT_TABLE: "true"
      ENABLE_CACHE: "true"
    volumes:
      - newsnow-data:/usr/app/.data
```

with `newsnow-data:` under the top-level `volumes:`. Two things matter:

- **No `ports:`.** With `G_CLIENT_ID`, `G_CLIENT_SECRET` and `JWT_SECRET` left
  empty, as above, NewsNow has no login and answers anyone who can reach it. It
  must be reachable from the Center's container only, at `http://newsnow:4444`
  on the compose network, never from outside.
- **Its volume is a cache.** It holds what NewsNow last fetched and can be lost
  without harm; it is not part of the backup.

NewsNow keeps its own cache (thirty minutes by default) and refreshes a board no
more often than that board's interval, so the Center's reads do not turn into
one request to the site each.

## Configuration

Set `RSSD_HOT_CONFIG` to a private 0600 JSON file:

```json
{
  "orgId": "existing-owner-organization",
  "endpoint": "http://newsnow:4444",
  "sources": ["weibo", "zhihu", "baidu", "douyin", "bilibili-hot-search", "toutiao", "thepaper", "36kr-renqi"],
  "intervalMinutes": 30,
  "keepDays": 7
}
```

- `sources` are NewsNow source ids, at most 40. The list above is the default
  when the key is left out. An id the Center has no Chinese name for is written
  as `{"id": "v2ex-share", "name": "V2EX"}`. Use the id of the board itself:
  NewsNow answers `bilibili` with `bilibili-hot-search`, and the Center stores a
  list under the id it asked for.
- `intervalMinutes` is 10 to 1440 and `keepDays` 1 to 90.
- `endpoint` is a plain `http(s)` address without credentials or a query.

Then set `RSSD_HOT_ENABLED=1`. PM2 starts `hot-worker.cjs` under flock
(`/config/rssd/hot.lock`). Every five minutes the worker reads the boards whose
last read is one interval old, one after another. It stops when the
configuration file changes and PM2 starts it again with the new one.

Without `RSSD_HOT_CONFIG` the worker does not start and the board says that
collection is not set up. With the configuration but without
`RSSD_HOT_ENABLED=1` nothing is read: a board never read stays 尚未读取, and
one read earlier keeps its last list and ages to 等待更新.

## Reading

`GET /api/rssd/v1/hot`, owner only, for the organization the configuration
names:

```json
{
  "configured": true,
  "intervalMinutes": 30,
  "keepDays": 7,
  "sources": [{"id": "weibo", "name": "微博", "state": "ready", "lastAttemptAt": "…", "lastSuccessAt": "…", "listedAt": "…", "items": 30, "error": null}],
  "lists": [{"sourceId": "weibo", "items": [{"id": "…", "title": "…", "url": "…", "mobileUrl": null, "info": "…", "rank": 1, "bestRank": 1, "firstSeenAt": "…", "fresh": false}]}]
}
```

A source is `waiting` before its first read, `failed` when its last read failed
(its last list stays, `error` says why without naming the endpoint), `stale`
when the last good read is more than three intervals old, otherwise `ready`.
`listedAt` is when NewsNow itself last refreshed the board. An item is `fresh`
when it joined its board within the last two intervals and the Center was
already watching that board before.

The lists are not exposed to devices or through MCP. Handing them to a writer
for topic selection is a separate decision.
