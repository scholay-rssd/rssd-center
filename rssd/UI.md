# RSSD center interface

The Center has one interface: the work centre at `/rssd`. `/` redirects a
signed-in visitor to it (keeping `view`, `workspaceId`, `embed` and `mode`, so a
link survives the sign-in page; a signed-out visitor sees the public home page),
and it has its own shell (`apps/frontend/src/components/rssd/shell.tsx`,
layout group `(rssd)`) with no application sidebar. Nothing in it links to the
application's own pages. Those pages still exist, because the application is
the engine behind channels and publishing, but they are not part of the
product; they open only by typing their address.

## Structure

One vertical sidebar on the left holds the brand, the navigation and the view
controls; the current tab fills the rest and starts with its own heading.
Nothing sits above it: there is no page title, top bar or row of counts. The
sidebar's controls appear only where they do something: the workspace filter
on the tabs that list work across workspaces (overview, tasks, calendar,
channels), and theme and refresh always. Loading shows on the refresh button,
not as a banner. Below 860px the sidebar becomes a compact bar with the
navigation scrolling sideways. The sidebar groups the tabs under three small
titles: 生产 (the work itself), 看板 (boards that watch it) and 配置 (what
configures it); the compact bar keeps the order and drops the titles. The tabs,
drawn by the view in `apps/frontend/src/components/rssd/view/`:

| Tab | What it holds | Source |
| --- | --- | --- |
| 全局总览 | Goals and progress per workspace; goals are edited in a drawer | view, `planning.tsx` |
| 需求池 | Tasks; add a task, edit a queued one, release a claim | view, `planning.tsx` |
| 作品库 | Works, the language editor, images, per-platform text | `works.tsx`, `platform-content.tsx` |
| 发布日历 | The only calendar; a drawer reschedules, retries or opens a publication. Its 日程 mode looks ahead from today, 7 or 14 days: each day lists its publications (own sites and external platforms) and the open tasks planned for delivery that day, with tasks past their day at the top. It reads every open task itself (`states=queued,claimed,blocked`, up to 1000), so a task missing from the pool's first pages still shows | view |
| 工作空间 | Board: every workspace with its sections and site; section rules; create a workspace | `workspaces.tsx`, `configuration.tsx` |
| 人格 | Board: the persona library, who signs, which sections use a persona | `persona-voice.tsx` |
| RSS 源 | Board: the feeds each workspace subscribes to, from the catalogue the owner uploads, and how each source stands (active, quiet, dormant, failing, refused). Sources only, no entries | `sources.tsx` (backend `rssd/sources.cjs`, `rssd/source-activity.cjs`, see `SOURCES.md`) |
| 平台热词 | Board: hot terms collected per platform | `labels.tsx` |
| 全网热榜 | Board: the trending boards of other sites, one card per board, read from a NewsNow service beside the Center | `hot.tsx` (backend `rssd/hot.cjs`, see `HOT.md`) |
| 站点数据 | Board: daily GA4 and Clarity aggregates per site, top pages linked to published works, traffic channels, archive freshness | `site-metrics.tsx` (backend `rssd/site-metrics.cjs`) |
| 发布渠道 | Destinations and their state; add or edit one, connect social accounts | view, `channels-admin.tsx` |
| 写作模板 | Read-only: what a writer is given per section. From the published writing-defaults catalog (`/rssd/public/v1/writing-defaults`): its version and source commit, each section's scope, required elements (long article and, where the section takes notes, the note form), picture rule, delivery format and mounted skills, each skill's full text in a drawer. From the registry: the section rules set on the 工作空间 board. The catalog changes in rssd's `contracts/` and is published under the lock; desktop notebook templates stay on each computer | `writing-templates.tsx` |
| 插件与设备 | Read-only: the published Obsidian plugin releases (`/rssd/public/v1/obsidian-plugin/releases`), with their plugin and rssd commits and how many devices run each; and every connected device with the program and version it last reported (`client` on `/workers`), and whether its plugin is current. Connecting devices and their permissions stay under 设置 | `plugins-devices.tsx` |
| 设置 | Devices, health (with the connector list: every outside service the Center calls, its configuration source, state, last success and last failure, see `CONNECTORS.md`), guestbook review, site services (registered sites, the AI upstream, each site's AI settings and usage, its accounts and members, the device relay and storage its clients use, its compliance records, and how long the records of all these are kept), account | `settings.tsx`, `health.tsx`, `guestbook.tsx`, `site-services.tsx` (see `SITE-SERVICES.md`) |

The first four are the 生产 group, the six boards the 看板 group, and the last
two the 配置 group. A board is handed to the view through `live.boards`; the
view draws its tab and keeps it mounted once opened.

`live-center.tsx` supplies the data and actions through the signed-in owner's
`/rssd/v1` session and opens the drawers. `/rssd/authorize` (device consent)
uses the same shell and styles.

The view is owned here. It began as a copy of the desktop client's view; the
desktop client is frozen and keeps its own copy, and the two are not
synchronized.

## What still comes from the application

- Connecting a social account. `channels-admin.tsx` lists platforms from
  `/integrations` and starts sign-in with `/integrations/social/:provider`,
  the same requests the application makes. The platform's own page then takes
  over, followed by the application's short "connecting" page, and for
  platforms that need a page or account choice (Facebook, Instagram, LinkedIn
  pages, YouTube, Google Business, Tumblr) the application's dialog, mounted by
  the shell. `proxy.ts` sends the return (`/launches?added=…`) to
  `/rssd?view=channels`, where the accounts drawer opens. Platforms that need
  a browser extension or wallet signature are listed as not connectable here.
- The sign-in pages under `/auth`.

## Style

A quiet paper palette in light and dark, Inter Tight for interface text, thin
separators and one muted green accent. The sidebar opens with the RSSD mark
(`BrandMark`, the desktop client's letterforms, drawn in the text colour) beside
the name, and the browser tab uses the app icon at `/rssd-ui/rssd-icon.svg`. Tokens are scoped to `.rssd-desktop`.
The view's classes are `cp-*`; forms, lists and the editor of the Center's own
screens use `ca-*` in `center-admin.css`. Light/dark is the `mode` cookie and a
class on `<body>` (`mode.ts`), toggled from the top bar.

## Layout

Widths and spacing are decided in three places, not block by block:

- **The page.** `.cp-main` carries `data-tab` and sets `--cp-page`: 1360px for
  lists, boards and the calendar, 1080px for the pages that are mostly text and
  forms (settings, writing templates, plugins and devices). Everything on a
  page runs to that edge. A new tab is wide unless it is added to the narrow
  rule in `preview.css`.
- **Forms and prose.** `.ca-wide`, `.ca-card` and `.ca-facts` share one measure,
  `--cp-form` (720px). Do not give a block a `max-width` of its own.
- **Tables.** A table fills its page. Mark a column `<th className="cp-fit">`
  when its cells are short and must not wrap (numbers, dates, states, actions):
  it takes the width of its content. Unmarked columns share what remains, so
  leave names and free text unmarked. Do not set column widths in percent.
- **Long lists.** A list that can pass fifty rows shows fifty a page with
  `usePaged` (`view/center/preview/parts.tsx`): it slices rows already in the
  browser and returns the pager to place right after the table. Pass the
  filters as its reset key so a new filter starts on the first page. The task
  pool, the hot terms and the sources use it; the works library pages on the
  server.

- **Cards.** A set of things of one kind that are each read on their own is a
  card grid, not a table: workspaces, personas, devices, connectors,
  destinations, the platforms of the hot terms, the sections of the writing
  templates. `.ca-cards` is the grid and `.ca-item` the card, with
  `.ca-item-head` (mark, title, small line, state), `.ca-chips`,
  `.ca-figures`, `.ca-meta` and `.ca-item-foot` (`center-admin.css`). What
  needs a look comes first and is outlined. A list that runs to hundreds of
  rows stays a table (the task pool, the works library, the sources).
- **Marks and icons.** Everything with a name carries a mark: a workspace its
  site image (`WorkspaceIcon`; pass `name` so one without an image gets a
  one-letter tile), a destination its platform image (`DestinationIcon`), a
  platform or service its logo (`PlatformMark`: the files under
  `/rssd-ui/platforms`, a letter tile for the rest), and a persona the picture
  the owner gave it (`PersonaMark`, else a letter tile). Persona pictures are
  the owner's data on the Center and never files in this repository. Lines of detail (time, mode,
  version, state) start with an icon from `view/components/Icon.tsx`. A page's
  own rules go in a `cards-*.css` file beside it.

**Order on a page.** A page opens on what it is for: its heading (title, one
line, the main action), at most one row of figures, then the filters and the
main list. Everything else follows the list, under a `.ca-subheading` when it
is a table of its own: notes on how a file is made or uploaded, how fresh the
data is, a table that summarises or configures the list (per-workspace counts,
collection state, release history, the tag list). A table below the list that
filters it brings the list back into view. Only what the reader must not miss
stays above the list: errors, notices, and drafts kept in the browser.

A page starts at the main area's padding whatever its first block is, so a page
heading needs no top margin of its own. A second section on a page gets its gap
from being a `<section>` inside the panel; a table's subheading is
`.ca-subheading`. Inline `style` margins are not used for either.

## Links

`?view=overview|demands|works|calendar|channels|workspaces|personas|sources|labels|hot|metrics|templates|plugins|settings`
selects a tab.
`?calendar=agenda|week|month|list` opens the calendar in that mode; with
`view=calendar&calendar=agenda` the page opens on today's agenda.
Earlier `?tab=` links keep working: `goals` opens the goals drawer on the
overview; `demands`, `works` and `calendar` open their tabs; `publications`
opens the calendar; `destinations` opens the channels; `settings` opens the
workspaces board and `labels` the labels board; `workers`, `health` and
`guestbooks` open the matching settings section.

`workspaceId` in an earlier link selects that workspace in the library or the
shared overview, tasks, calendar and channels filter. Unknown workspaces fall
back to the signed-in account's available workspaces; the link grants no access.

## Sidebar modes

The sidebar folds to icons only: the button at its foot (`收起侧边栏`) switches
it, and the browser remembers the choice (`localStorage` `rssd-side`). Each
tab then shows its name as a tooltip.

A window that brings its own navigation (an application or an editor that shows
one tab of the Center in a container) asks for the panel alone with
`?nav=hidden`: the sidebar, and below 860px the navigation bar, are not drawn,
and `view=` chooses the tab. `?nav=ribbon` starts on the icon-only sidebar.
Like `embed`, the tab remembers `nav` for its session; `?nav=full` forgets it.
`nav` and `embed` are independent and can be combined
(`apps/frontend/src/components/rssd/embed.ts`).

## Embedded in Obsidian

The RSSD Obsidian plugin opens the work centre in a tab of its own (an Electron
`<webview>` with a persistent session, so one sign-in lasts) at
`/rssd?view=…&embed=obsidian&mode=light|dark`. `embed=obsidian` hides the brand
row and the light/dark switch and narrows the sidebar; `mode` sets light or dark
for this page without changing the browser's own choice. The tab remembers
`embed` for its session, so a reload or the return from the sign-in page stays
embedded (`apps/frontend/src/components/rssd/embed.ts`).

The plugin then posts Obsidian's theme into the page, on load and whenever
Obsidian's theme changes:

```js
window.postMessage({ type: 'rssd-embed:theme', theme: { mode, background,
  backgroundAlt, sidebar, text, muted, faint, border, hover, accent, accentText,
  font } }, location.origin);
```

Every field is optional. Colours are CSS colours as computed by the host, `font`
is a font-family list. The page accepts the message only from its own window
(a frame it shows is another source), drops any value with semicolons, braces
or `url(` (and colours with quotes or colons), and sets the rest as its palette variables
(`--panel`, `--paper`, `--ink`, `--accent`, `--ui` and the like). Any other
`embed` value is ignored.

## Interaction

Active navigation is underlined, rows enter with a short fade, and controls
give restrained hover/focus feedback. Reduced-motion preferences disable
movement. A task cannot be started from the browser, which has no local
worker, and no assistant is offered there. Network uncertainty keeps the
original submission and offers recovery rather than showing success; a retried
change reuses its request id, and a refused change stays open in its drawer
with the Center's reason.
