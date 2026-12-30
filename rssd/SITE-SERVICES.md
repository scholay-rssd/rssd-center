# Site services

A site may ask the Center for more than its works. The guestbook was the first
such service and keeps its own tables (`GUESTBOOK.md`). The services added here
share one registration per site: the AI relay; accounts, with the devices an
account's clients run on and a stream that tells them something waits; the
device relay, which passes sealed envelopes between one account's devices; and
storage, where a client keeps encrypted objects for its account. The design is
`docs/app-sites.md` in the rssd repository.

Three rules hold for every service:

1. Visitors and clients only talk to the site's own domain. The site's reverse
   proxy forwards a fixed set of `/api/` routes to the Center.
2. Only that proxy holds the site's credential. It sets (overwrites, never passes
   through a visitor's value) `X-RSSD-Site-Token` and `X-RSSD-Client-IP`, and for
   a site that keeps compliance records `X-RSSD-Client-Port`, the port the
   visitor's connection comes from. The Center works without the port and then
   records none; a proxy that does not set that header removes it, since a
   visitor can send one. The Center stores the credential's hash. No Center
   credential and no model key enters a page, a client or a public file.
3. A service is one module under `rssd/` with `rssd_` tables in `schema.sql`.

## Registering a site

All owner routes extend `/api/rssd/v1` and need owner access.

| Route | Contract |
| --- | --- |
| GET /site-services | The organization's AI upstream and, per registered site, `home`, `timezone`, `compliance` (whether it keeps compliance records), its AI service, and its device relay and storage with what each holds now (`relay`: `{workspaceId, enabled, settings, waiting, bytes}`; `storage`: `{workspaceId, enabled, settings, accounts, objects, bytes}`; null for one never saved). Beside the sites, `records`: how long records are kept and how many there are (see How long records are kept). No credential or token is ever returned here |
| POST /site-services/records | `days`: how long the organization keeps its records of accounts and callers, or `null` to set no period. See How long records are kept |
| POST /site-services/:siteId/compliance | `enabled`: whether the site keeps compliance records. See Compliance records, under The AI relay, which also has the routes that read them |
| POST /site-services/:siteId/access | `home` (the site's HTTPS origin), `timezone`. Creating a site returns `token`, its proxy credential, once. `rotate: true` replaces the credential and returns the new one; visitors' cookies stay valid |
| POST /site-services/upstream | `baseUrl` of the one OpenAI-compatible upstream, and `ownKeyEndpoints`, the HTTPS endpoints a visitor's own key may be sent to |
| POST /site-services/:siteId/ai | `workspaceId`, `enabled`, `settings`, `upstreamToken`. Omitted fields keep their stored values. The token is stored encrypted and never read back |
| GET /site-services/:siteId/ai/usage | `days` (30). Requests and tokens by day, model, `callerKind` (`visitor`, `account` or `platform:ID`; `signedIn` is still given), own key or not |
| POST /site-services/:siteId/account | `workspaceId`, `enabled`, `settings` (`pool`, `registration`, `clients`, `emailCodes`, `mailName`, `identities`, `membership`), `identitySecrets`, `paymentSecrets`. Omitted fields keep their stored values. A site keeps the pool it started with. A platform's client secret is stored encrypted and never read back: the answer says only `hasIdentitySecret`. `settings.membership` and `paymentSecrets` are what a membership of the site is and the payment platform's keys; see Membership and Buying a membership, under Accounts. The keys too are stored encrypted and never read back: the answer says only `hasPaymentSecret`, `{"waffo": {"test": {"apiKey", "webhookKey"}, "live": {…}}}`, each true or false |
| POST /site-services/:siteId/relay | `workspaceId`, `enabled`, `settings` (see The device relay). Omitted fields keep their stored values. Switching it on needs the site's account service (`site_account_required`, 409) |
| POST /site-services/:siteId/storage | `workspaceId`, `enabled`, `settings` (see Storage). Omitted fields keep their stored values. Switching it on needs the site's account service |
| GET /site-accounts | `mail` (whether the Center can send mail), pools with their account counts and sites, the 20 latest registrations, `memberships` (who holds the owner's grant on which site; at most 500 are listed, and `membershipCount` says how many there are), `memberSources` (how many accounts each source makes a member right now, `{siteId, source, count}`) and each registered site's account service |
| GET /site-accounts/search | `email`, or `id`, or `platform` and `name` (the user's name or number on that platform) for an account that has no address. The organization's accounts that match, each with its `identities`, its `memberships` (the owner's grants, one per site, those that have run out included; `live` says which have not), its `periods` (what it holds from the other sources of a membership, `{siteId, source, until, startedAt, updatedAt, live}`), its `payments` (the latest 20 a payment platform reported for it: `{siteId, provider, mode, paymentId, plan, period, status, currency, amount, paidAt, updatedAt}`, with `status` one of `paid`, `refunded`, `disputed`), its `notices` (the versions of each site's notice it agreed to: `{siteId, version, firstAt, lastAt}`) and its count of live sessions |
| POST /site-accounts/:id/status | `status`: `active` or `disabled`. Disabling ends the account's sessions |
| POST /site-accounts/:id/revoke | Ends the account's sessions |
| POST /site-accounts/:id/reset-code | Returns a password reset `code`, once, valid for 24 hours. A new code replaces every earlier one |
| POST /site-accounts/:id/membership | `siteId`, and `until`, `note`, `plan`. Grants the account a membership on that site, or changes the one it holds there; see Membership, under Accounts. `until`: an ISO 8601 time with its zone, still ahead, or `null` for one that does not run out. A grant must give it; left out of a change, it stays. `note`: the owner's own line, at most 200 characters, `null` to clear it; left out, it stays. It is never given to the site. `plan`: `member` when left out. Returns `{id, siteId, plan, until, note, grantedAt, updatedAt, live}` |
| POST /site-accounts/:id/membership/reconcile | `siteId`, `paymentId`, and `plan` where the platform does not say it. Has one payment looked up at the payment platform and settles it for the account as its webhook would have; see Buying a membership, "A webhook that never came". Returns `{id, siteId, paymentId, mode, platform, outcome, status, until}` |
| POST /site-accounts/:id/membership/end | `siteId`. Ends the account's membership on that site at once and removes its record; `rssd_audit` keeps what it was. Returns `{id, siteId, ended}`, with `ended` false when there was none |

A site ID is lowercase letters, digits and hyphens. A site belongs to the
organization that registered it.

## The AI relay

The site proxies these routes to `CENTER/api/rssd/public/v1/sites/SITE/ai/`; a site proxies `messages` only when a client of its uses that format:

| Site route | Center route | |
| --- | --- | --- |
| GET /api/ai/session | session | Issues the visitor cookie when there is none. Returns `csrf`, `signedIn`, `day`, `limit`, `remaining`, `windows`, `ownKey` (see Allowances) and `disclosure` (see Settings). The models the site routes to are not named |
| POST /api/ai/chat | chat | An OpenAI-compatible chat completions body. The answer is the upstream's, streamed as it arrives, except that on a paid request its `model` field carries the name the caller asked for (or `default`) instead of the site's model |
| POST /api/ai/messages | messages | The same relay for callers that speak the messages format: a `system` field, and content as text or a list of `text` and `image` blocks. The Center turns it into a chat request, sends that upstream, and turns the answer back into that format's answer or events, naming the model the caller asked for. Refusals take that format's shape: `{type: "error", error: {type, code, message}}` |

Proxy configuration for the chat and messages routes: preserve the browser's `Origin`,
`Cookie` and `X-RSSD-CSRF` headers, verify upstream TLS, switch response
buffering off, allow a long read timeout, and limit the request body to the
site's `maxBodyBytes` (the Center refuses more than 4 MiB for any site).

The visitor cookie is `__Host-rssd-visitor-SITE`, HttpOnly, Secure,
SameSite=Strict, path `/`, signed with a per-site secret. A browser request to
`chat` must carry that cookie, the site's own `Origin` and the session's `csrf`
in `X-RSSD-CSRF`.

### Formats

The upstream always speaks the OpenAI-compatible chat format. Every other
format is turned into it and back inside the Center (`FORMATS` in
`site-ai.cjs`), so allowances, model choice, usage counts and refusals are the
same whichever format a caller uses. In the messages format:

- `system`, `messages`, `model`, `max_tokens`, `temperature`, `top_p`,
  `stop_sequences` and `stream` are carried over. `metadata` and `top_k` are
  dropped. Thinking blocks a caller sends back in an earlier answer are left
  out. Tools, documents and other block types are refused with
  `ai_invalid_request`.
- `thinking: {type: enabled | disabled}` is passed on as a hint. A
  `budget_tokens` below 4096 becomes `reasoning_effort: low`, anything more
  `high`. An upstream that refuses these hints (400 or 422) is asked once more
  without them.
- The upstream's `reasoning_content` comes back as a thinking block, its text as
  a text block. An answer the upstream cut off without saying it was finished
  ends with an `error` event, never with `message_stop`.

### The upstream

The Center relays to one upstream per organization and knows nothing about the
providers behind it. In production that upstream is a self-hosted aggregator
that holds the provider keys, maps model names, fails over between channels and
enforces a money budget per token. Each site has its own upstream token, so the
aggregator's budget for that token is the site's budget. When the upstream
refuses for lack of budget the visitor gets `ai_site_budget`.

A spent budget is the owner's to act on, so the connector list shows it as a
failure with its own words (模型上游的额度已用尽), whatever status the upstream
gave the refusal: 402, or another status with the words quota, balance or 额度
in its answer. A rate limit (429 without those words) is the upstream working.

An aggregator of the new-api kind books a model that was given no price at a
fallback of 75 USD a million tokens, which empties a budget hundreds of times
too fast. Before a site's service is saved switched on, the Center reads the
aggregator's public price list (`/api/pricing` on the upstream's origin, no
token) and refuses with `ai_model_unpriced` (409) while one of the site's
models is on that fallback. A model billed by the request, a model the list
does not name, and an upstream with no such list are let through.

### Settings

| Setting | Default | |
| --- | --- | --- |
| `models`, `defaultModel` | required | A paid request asking for any other model gets the default. These are the names requests are routed by, and callers are never told them: an answer's `model` field carries the caller's own word, so a client can send a fixed name of its own and leave the choice to the site. What an application shows its users about the model is `disclosedModel`, separate text the owner writes |
| `visionModel` | none | One of `models`, or null. When set, a paid request with a picture (a message part of type `image_url`, `input_image` or `image`) always uses it, and a request without a picture never does: asking for it by name gets the default. When null, the request's own choice stands |
| `identity` | none | Text of at most 4000 characters, or null. Put first as a system message in every paid request (joined ahead of the caller's own leading system text when that is plain text), so a model asked who it is answers as the site wants instead of naming itself. Never added to own-key requests |
| `disclosedModel`, `disclosedFiling` | none | The owner's own words for the notice an application owes its users: the name of the model the service runs on, and that model's filing number (模型名称、备案号). Each is one line of at most 100 characters, or null. `GET /api/ai/session` gives them to every caller as `disclosure`, `{"model": …, "filing": …}`, with null for one that is not filled in, so an application shows what the owner wrote and need not be released again when the model changes. They are text for people: no request is routed by them, they need not be among `models`, and nothing checks them against what the upstream runs. Whoever moves the upstream to another provider, or to another vendor's model, changes both with it |
| `dailySignedIn` | 30 | Requests a day for a signed-in caller without a membership, where `monthlySignedIn` is not set |
| `dailyMember` | 200 | Requests a day for a signed-in caller whose account holds a membership on this site that entitles to `ai` (see Membership, under Accounts). A member never has less than any other signed-in caller: where this is the smaller number, `dailySignedIn` applies. A site saved before this setting existed has the default. It does not apply where the site has set a member period |
| `monthlySignedIn` | none | Requests in 30 days for a signed-in caller without a membership: an integer, or null. When set, such a caller is counted over that period alone and `dailySignedIn` no longer applies to it. 0 closes the paid relay to it |
| `memberFiveHours`, `memberWeekly`, `memberMonthly` | none | Requests in 5 hours, in 7 days and in 30 days for a member, each an integer or null. When any is set, a member is counted over every one that is set, at once, and `dailyMember` no longer applies. A shorter period may not allow more than a longer one. A member's 30 days never allow less than `monthlySignedIn` |
| `dailyAnonymous` | 3 | Requests a day for a visitor; 0 closes anonymous use |
| `dailyAnonymousPerAddress` | 30 | All visitors from one address, so clearing cookies does not reset the allowance |
| `perMinute` | 10 | Requests a minute for one caller |
| `maxOutputTokens` | 8192 | `max_tokens` and `max_completion_tokens` are lowered to this |
| `maxBodyBytes` | 1048576 | |
| `maxConcurrent` | 10 | Answers in progress for the site |
| `ownKey` | false | Whether a visitor may bring a key |
| `keepConversations` | true | Whether conversations are kept to improve the site's AI, for callers who agreed to it; see What is stored |
| `keepSignedIn` | false | Set it only where the site's sign-in and registration pages let nobody in without agreeing to the notice, and the notice says that conversations are kept to improve the AI until the user turns it off. A signed-in caller's conversations are then kept with no mark from the app, unless the account has turned it off (see Improving the site's AI, under Accounts); the row's notice version reads `sign-in` |
| `promptScan` | false | Whether every paid request is first shown to the payment platform's prompt scan; see The prompt scan |
| `platforms` | none | The outside platforms whose users may call from inside the platform; see Platform users |

The day is the site's, by its timezone. A request that gets no answer (the
upstream cannot be reached or refuses, or the Center is at its limit) does not
use up an allowance. `RSSD_AI_MAX_STREAMS` (40) caps answers in progress for the
whole Center; beyond a cap the caller gets `ai_busy` (503) at once.

### Allowances

A caller is counted against one allowance or several, each over a period:

| Period | Length | Whose | Out of it |
| --- | --- | --- | --- |
| `day` | The site's calendar day | A visitor (`dailyAnonymous`), a platform user, and a signed-in caller the site has set no other period for (`dailySignedIn`, `dailyMember`) | `ai_daily_limit` |
| `fiveHours` | 5 hours | A member, where `memberFiveHours` is set | `ai_five_hour_limit` |
| `week` | 7 days | A member, where `memberWeekly` is set | `ai_weekly_limit` |
| `month` | 30 days | A member, where `memberMonthly` is set; any other signed-in caller, where `monthlySignedIn` is set | `ai_monthly_limit` |

A period other than the day is the caller's own. It begins with the first
request counted in it and runs for its length; the first request after that
begins the next one. It does not follow the calendar week or month.

A request is let through only when it fits in every allowance the caller has,
and then counts in each. One that does not fit counts in none, and the refusal
names the longest period that is used up. A request that gets no answer is
given back in every period.

`session` lists them in `windows`, the shortest period first:

```json
{"csrf": null, "signedIn": true, "day": "2026-12-23", "limit": 100, "remaining": 37,
 "windows": [
  {"period": "fiveHours", "limit": 100, "remaining": 37, "resetsAt": "2026-12-23T11:02:10.000Z"},
  {"period": "week", "limit": 1000, "remaining": 640, "resetsAt": "2026-12-30T06:02:10.000Z"},
  {"period": "month", "limit": 3000, "remaining": 2640, "resetsAt": "2027-01-22T06:02:10.000Z"}],
 "ownKey": false}
```

| Field | |
| --- | --- |
| `period` | `day`, `fiveHours`, `week` or `month`. More may follow: a page or a client shows the ones it knows and ignores the others |
| `limit` | Requests the period allows |
| `remaining` | Requests left in it |
| `resetsAt` | When what is counted in the period is forgotten: ISO 8601 in UTC, always written as above (`YYYY-MM-DDTHH:MM:SS.sssZ`), or `null` while nothing is counted in it. For `day` it is the end of the site's day |

The `limit` and `remaining` beside `windows` are those of the allowance with
the least remaining, so `remaining` is how many requests the caller can make
now. A caller counted by the day has the one entry `day` and the numbers it
always had. A Center older than `windows` sends none: a page or a client then
reads `limit` and `remaining` as the day's.

### A visitor's own key

With `ownKey` on, a request may carry `api_key` and `base_url`. `base_url` must
equal one of the organization's `ownKeyEndpoints`. The key is used for that one
request and is never stored or logged. Such a request keeps its own model and
limits, does not count against any allowance, and is still limited by
the minute and recorded as usage.

### The prompt scan

A site that sells its membership through Waffo Pancake (see Buying a
membership, under Accounts) is asked by that platform to scan every prompt
before an AI answers it. `promptScan` turns that on for the site. It is off
until the owner turns it on, and a site that has it off asks the platform
nothing.

With it on, every request that goes to the Center's own upstream is scanned
first, whoever the caller is: a visitor, a signed-in account, a member, a
platform user, and a request a client sent by itself while its user typed. A
request with the caller's own key (A visitor's own key) is **not** scanned:
it does not go to the site's model, and the site's merchant account does not
answer for it.

- **What is sent**: every word the caller sent with the request. That is the
  text of each of its messages, whatever the role (`system`, `user`,
  `assistant`, `tool`), the messages format's own `system` field among them,
  in the order they came and a line apart. So the earlier turns of a
  conversation and the caller's own rules are scanned again with each
  request, because the model reads them again with each request. Not sent:
  the site's `identity` (it is the site's and not the caller's), pictures,
  the arguments of a tool call, who is asking and their address. A request
  with no words (a picture alone) has nothing to scan and goes on. The
  platform says it keeps no prompt. The call is
  `POST https://api.waffo.ai/v1/actions/verification/scan-prompt`, signed with
  the site's API key for the environment its membership settings name.
- **Length**: one scan takes 10,000 characters. The words are sent in as few
  scans as that allows, one after the other: one for a request of up to
  10,000 characters, which is nearly every one, and four at most (40,000
  characters). The first piece that is not allowed decides, and no later one
  is sent. A request with more words than that is not sent to a model:
  `ai_prompt_too_long` (413). A client with a long conversation sends less of
  its history.
- **Time**: all scans of one request share 3 seconds. A scan the platform
  failed on itself (a 5xx, or no connection) is tried once more inside that
  time. One it refused (a 4xx, a 429 among them) is not.
- **`allow`**: the request goes on as it would have.
- **`block`**, and **`review`** with any reason but `service_degraded`: no
  model is asked. The caller gets `ai_content_refused` (400), the same answer
  as when the model service refuses a request for its content, on every site
  that scans, whether or not it keeps compliance records. As there, the first
  five such refusals of a caller's day do not count against its allowance.
- **No verdict** (`review` with `service_degraded`, a 429, a timeout, an
  answer that cannot be read, or keys that are missing): no model is asked,
  nothing is generated, and the request does not count against any allowance.
  The caller gets `ai_scan_unavailable` (503) and may ask again.

**What is kept.** Nothing of the scan is kept by a site that keeps no
compliance records. On one that does, the call's line in `rssd_ai_calls`
carries `scanAction`, `scanReason` and `scanRequestId`: the verdict (`allow`,
`block`, `review`, `unavailable`, `too_long`), its reason code and the number
the platform gave the scan, which ties the generation to it. No word of the
prompt. A prompt that was turned down is also a row of `rssd_ai_refusals`,
with `stage` `input`, `code` `prompt_scan_` and the reason, and the question
as for any refusal. The owner reads all of it where the other compliance
records are read.

Before the switch is turned on: the site's membership settings hold the
platform's merchant number and API key, and the site's public notice says that
a prompt is sent to the payment platform's scan before it is answered.

The platform allows 100 scans a minute for a merchant. A request costs one
scan for every 10,000 characters it carries, so one for most and up to four
for a long conversation, and one more where the platform's own failure is
tried again. A site whose callers ask more often than that gets
`ai_scan_unavailable` for the rest, so the switch is not for a site with more
traffic than that until the platform has raised the limit.

### What is stored

`rssd_ai_usage` holds counts by site, day, caller (hashed), kind of caller, model:
requests and, when the upstream reports them, input and output tokens.

Questions and answers are never logged. They are kept to improve the site's AI, which this section is
about, and on a site that keeps compliance records (the next section) for security review and with a
refusal. Each of the three has a table of its own.

To improve the AI they are kept only of a caller who agreed to it:

- A signed-in caller of a site with `keepSignedIn` agreed at sign-in, and may turn it off at any
  time (Improving the site's AI, under Accounts). Its app sends nothing for it.
- Any other caller's app says so with each request: `conversation_consent`, a field of the request
  body holding the version of the notice the user agreed to (1 to 64 printable ASCII characters, the
  app's own naming). The field is read by the Center and never passed to the upstream. Without it
  nothing is kept. An account that has turned improving off keeps nothing even with it.

A site whose `keepConversations` is false keeps none at all.

`rssd_ai_conversations` then holds one row for a request that was answered: the site, the time,
the caller (the same hash as in `rssd_ai_usage`), the kind of caller, the model, the notice
version, the text of the caller's last message and the text of the answer, each cut at 20,000
characters. The system text, earlier turns, pictures, keys and the caller's own identity are not
in it. This applies to own-key requests too; the key itself is never stored.

- A row is deleted 127 days after it was written, by the backend's own timer. A deleted row is still
  in the encrypted backups for up to eight weeks (`rssd/backup.py`), so nothing is held longer than the
  six months a notice may promise. Whoever keeps more weekly backups shortens `KEPT_DAYS` by as much.
- Deleting the account deletes its rows on every site of its pool.
- `conversation_consent: "withdrawn"` takes the agreement back: every row of that caller on
  that site is deleted, an answer still coming leaves none, the model is asked nothing, no allowance
  is used, and the answer is `{"conversations":"deleted"}`. The app sends it once when its user unticks the agreement and
  then stops sending the field. It does not turn an account's switch.
- A signed-in user turns improving off in the account page or in a client, which deletes the rows too.
  The owner can delete them for an account as well, for a user who writes:
  `POST /site-services/SITE/ai/conversations/forget {"accountId":"…"}` returns `{siteId, deleted}`, how many
  there were. It does not turn the account's switch, so new ones are kept again.
- Only the owner reads the rows: `GET /site-services/SITE/ai/conversations?limit=50&before=ID`,
  newest first. No other role of the organization and no site can. `rssd_audit` records each reading
  (`compliance.read`) and each deletion by the owner (`compliance.conversations-delete`).

A site that keeps conversations says so in its notice to users, with what is kept, for how long
and who the conversation is sent to (the rssd repository's `docs/privacy-notice-template.md`).

A client may send requests by itself while its user types, with nobody asking for an answer
(意识流输入 of the input method). It says so with `request_source: "typing"`, a field of the request body
like `conversation_consent`: read by the Center, never passed on. The words of such a request are not
kept, neither to improve the AI nor as a review copy. If the model service refuses it for its content
it is recorded like any other. It counts only with a client's access token: from a page, a visitor or
a platform it changes nothing, and neither does any other value. A client sends it only where its
`account` carries `improve`. A Center from before the two passes a field it does not know on to the
model service.

### Compliance records

A site may keep what a review of its AI needs (合规记录). The owner switches it on for one site,
`POST /site-services/SITE/compliance {"enabled": true}`. Until then, and for every other site, nothing
of what follows is recorded and every answer is as described above.

| Table | A row for each | What it holds | Kept for |
| --- | --- | --- | --- |
| `rssd_ai_reviews` | Request the Center's own upstream answered, also where the answer broke off after some of it | The time, who asked, the client, the model, the text of the caller's last message and of the answer, each cut at 20,000 characters | 30 days. The number is part of the code (`REVIEW_DAYS`), not a setting. The table is unlogged, so no backup holds it |
| `rssd_ai_refusals` | Request the model service turned down for its content, or whose answer it stopped for that | The same, with the address and port it came from, `source`, which of the two did not pass (`stage`: `input`, `output`, or `unknown` where the service does not say) and the service's own code. The answer is what had come by then | The organization's period (How long records are kept) |
| `rssd_ai_calls` | Request sent to a model | No words. The time, who asked, the client, the address and port, the model, whether the key was the caller's own, `source`, `outcome`, `code`, tokens, and how long it took | The same period |

- Who asked is the account's id, or for a caller who is not signed in the hash that `rssd_ai_usage` has.
- They are kept of every caller, whatever it agreed to. Neither turning improving off nor
  `conversation_consent: "withdrawn"` deletes any of them. Deleting the account deletes its review
  copies. Its refusals and calls stay until their period is over, under an id that names nobody by then.
- Of a request with the caller's own key no words are kept. It has its line among the calls and, when it
  was refused, a refusal without them.
- `source` is `typing` for a request with that `request_source`, else null.
- `outcome` is `answered`; `refused`; `failed`; or `interrupted`. The `code` of a failure is one of those under
  Errors: the one the caller got, or `ai_upstream_error` for an answer that had begun, where the caller got the
  service's own error. That of an interruption is the reason: `caller_left`, `upstream_stopped`,
  `upstream_silent`, `time_limit`, or `too_large` for an answer that is not streamed and over 8 MiB, which the
  Center does not read. A streamed answer that never says why it ends (`finish_reason`) is `upstream_stopped`, also
  where a last `[DONE]` follows. A request that never went to a model, because it was malformed or out of its
  allowance, has no line. The site's own access log has it.
- The `account.*` rows of `rssd_audit` that a user of the site caused also hold `ip` and `port`.

**What a caller is told.** With the switch on, a refusal for content has one code, `ai_content_refused`, and
one message, never the service's own words. Before an answer has begun it is a refusal like the others, with
status 400. In a stream that has begun it takes the place of a piece,
`data: {"error": {"code": "ai_content_refused", "message": "…"}}`, and in the messages format it is an `error` event
with `{"type": "invalid_request_error", "code": "ai_content_refused", "message": "…"}`. The text that came before is
all there is of that answer.

So that a refusal gets its status, an answer that is not streamed is read to its end first. One that turns out not to
be whole is then `ai_upstream_error` (502). What the service of a caller's own key says instead of an answer is passed
on as it came, as its errors are.

A refusal uses up no allowance if it comes before any of the answer: a word, the thinking before it, or a call of a
tool. That holds for five refusals of a caller in a day. Any more use up the allowance as an answer does, since each
leaves its words in the records, and the backups. Callers who are not signed in share the five by network address.

`content-refusal.cjs` says how a refusal is told from other errors, for the services known so far. One case cannot be
seen: a channel of the aggregator that rewrites streams (new-api's `force_format`, or thinking turned into text) drops
a piece it cannot read, and the refusal with it. Leave those options off for a channel such a site uses.

The owner alone reads the records. No other role of the organization, no site and no client can.

| Route | Contract |
| --- | --- |
| GET /site-services/:siteId/compliance/refusals, `…/reviews`, `…/calls` | `account` (an id or an address), `from` and `to` (days of the site, `YYYY-MM-DD`, both included), `limit` (50, at most 200), `before` (the `next` of the page before). Returns `{siteId, items, next}`, by the time of the request with the newest first; `next` is a string to ask for the following page with, or null. Items carry no words: refusals and review copies say how many there are, `questionChars` and `answerChars`. `account` in an item is `{id, email, label, status}`, with `status: "gone"` once the account was deleted, or null for a caller who was not signed in, whose hash then begins with `caller` |
| GET /site-services/:siteId/compliance/refusals/:id, `…/reviews/:id` | Returns `{siteId, item}` with `question` and `answer`. `rssd_audit` records `compliance.read` before they are given |
| POST /site-services/:siteId/compliance/refusals/export | `id`, or `from` and `to`, with `account` if wanted. Refusals with their words, the oldest first, a hundred to a call; `next` is the `after` to ask on with, or null. Recorded as `compliance.export`, with the id of each |

**Before the switch is turned on**, in this order:

1. Every dump of the Center's database leaves out unlogged tables (`BACKUP.md`). Otherwise the backups hold review
   copies long past their 30 days.
2. The site's proxy passes `POST /api/account/improve` on, and sets `X-RSSD-Client-Port`.
3. The site keeps its own access log as long as its notice says.
4. The owner has set how long records are kept, to 183 days or more. The Center refuses the switch otherwise
   (`compliance_period_required`, 409), and while a site has it on the period cannot be made shorter than that or taken
   back (`compliance_period`, 409).
5. The site's public notice says what is kept, of whom, for how long and why.

Turned off, the switch stops the recording at once. What was recorded goes when its time is up.

**Going back to an image from before this.** That image writes nothing to these tables and deletes nothing from them.
It also does not know that an account can turn improving off, or that the period has a lower end.

1. Before: turn `keepSignedIn` off on every site. Otherwise the older image keeps the conversations of accounts that said no.
2. After: `TRUNCATE rssd_ai_reviews` once. Nothing more is written there, so this keeps the 30 days.
3. Leave the period alone until the newer image runs again. The older one takes any number from 30 and deletes the
   account rows and usage counts by it. The newer one follows none under 183 days while a site has the switch on.

### Errors

Refusals use the OpenAI error shape, `{"error": {"code", "message"}}`.

| Code | Status | |
| --- | --- | --- |
| `service_unavailable` | 403 | Service off, wrong site credential, or no trusted client address |
| `ai_session_required` | 403 | Not from the site's pages; fetch `session` again |
| `ai_sign_in_required` | 403 | Anonymous use is closed |
| `ai_invalid_request`, `ai_request_rejected` | 400 | Malformed, or refused by the model. On a paid request the model's own words are not passed on: they may name it |
| `ai_content_refused` | 400 | The model service refused the request, or stopped the answer, for its content. Only from a site that keeps compliance records (see there); any other site answers `ai_request_rejected`. Also, on any site that scans prompts, the scan turned the prompt down (see The prompt scan). Asking again with the same words will not help |
| `ai_request_too_large` | 413 | |
| `ai_prompt_too_long` | 413 | On a site that scans prompts: the request carries more words than the scan takes (40,000 characters, all its messages together). Sending less of the conversation's history helps |
| `ai_scan_unavailable` | 503 | On a site that scans prompts: no verdict could be had, so nothing was generated and nothing counted. Asking again later may help |
| `ai_rate_limited`, `ai_site_budget` | 429 | |
| `ai_daily_limit`, `ai_five_hour_limit`, `ai_weekly_limit`, `ai_monthly_limit` | 429 | Out of the allowance for that period (see Allowances); `session` says when it starts again |
| `ai_busy` | 503 | |
| `ai_upstream_unreachable`, `ai_upstream_error`, `ai_upstream_rejected` | 502 | |
| `ai_own_key_disabled`, `ai_own_key_endpoint` | 403 | |
| `ai_invalid_own_key` | 400 | |
| `ai_own_key_rejected` | 401 | The visitor's provider refused the key |
| `platform_auth_failed` | 401 | A platform route was called without a good identity from that platform. One code for every reason |
| `platform_auth_unavailable` | 503 | The platform's keys could not be fetched, so nothing can be checked |

### Signed-in callers

The account service tells the relay who a caller is: a request that carries a
live account session of the same site is counted by account, on whatever
browser: against `dailySignedIn`, or against `monthlySignedIn` where the site
has set it. An account that holds a membership on this site is counted against
the member allowances instead: the member periods the site has set, else
`dailyMember`. `session` answers with the allowances that apply (see
Allowances). A count is the account's own whichever limit it is read against:
a membership granted or ended changes the limits, not what was used, and the
30 days of a member and of any other account are one count. Where the site's account service is off, every
caller is anonymous. A browser request still needs the visitor cookie, the
site's `Origin` and the CSRF value. A client that presents its user's access
token (see Clients, under Accounts) is not a browser page and needs neither.

### Platform users

A third kind of caller is a user of an outside platform, calling from inside
that platform: an application embedded there whose every request carries the
platform's own signed identity. The design, and what is not built yet (binding
such an identity to a site account), is `docs/app-platform-callers.md` in the
rssd repository. A platform is one file that says whose request this is
(`platform-linuxdo.cjs` is the first, and the only one); the relay sees a
platform id and a user id. Each platform has a route of its own:

| Site route | Center route | |
| --- | --- | --- |
| POST /api/ai/platform/linuxdo/chat | platform/linuxdo/chat | The same relay as `chat`, same body and answer, for a user of a linux.do mini app |

A site lets a platform in with `settings.platforms`:

```json
{"linuxdo": {"enabled": true, "appId": "APPLICATION-ID", "sandbox": false, "daily": 100}}
```

| Setting | Default | |
| --- | --- | --- |
| `enabled` | false | Off, or a platform the site does not list: `service_unavailable` |
| `appId` | required | The application ID the platform assigned, as given |
| `sandbox` | false | Whether tokens of the platform's sandbox channel are let in. For testing and review only |
| `daily` | 100 | Paid requests a day for one platform user. 0 leaves only requests with the caller's own key |

Such a request is judged by the platform's identity alone. It has no visitor
cookie, no CSRF value and not the site's `Origin`, and none is looked at; an
account token is not accepted here, and a platform's token is not accepted on
any other route. A request that fails the check is refused, never served as an
anonymous visitor. The caller is counted as `platform:ID:USER` against the
platform's `daily` and the site's `perMinute`; the cap on anonymous visitors by
address is not applied. Model choice, output limit, the site's identity text,
own keys, concurrency, the upstream budget and what a failed request gives back
are the same as for every other caller. An address that sends 30 requests a
minute that fail the check waits.

**linux.do mini apps.** The forum's pages call the route from the visitor's
browser, cross-origin, with `Authorization: Bearer JWT` signed by the forum.
The check is a port of `verifyPlatformRequest` in the forum's SDK (0.4.0) and
refuses, with one error for all:

- a header that is not `ES256` / `mini-app-access+jwt`, or that carries `jku`,
  `jwk`, `x5u` or `crit`; a key id that is not the SHA-256 of a trusted key; a
  signature that does not verify;
- `iss` other than `https://linux.do`, `aud` other than the site's registered
  `home`, `app_id` other than the site's `appId`, a `channel` the site does not
  let in, `scopes` other than exactly `network.request`;
- `htm` other than `POST`, or an `htu` that is not `home` plus the site route
  above. The Center builds that address itself, from the site's `home` and the
  route's fixed path; `Host` and forwarding headers are not read. The route
  declares no query, so a request with any query is refused;
- a token that has expired, lives longer than 15 minutes or is not yet valid
  (5 seconds of clock difference are allowed); a `sub` that is not a positive
  decimal number; a malformed `jti`, `version` or `trust_level`.

A token may be used again until it expires, as the forum intends: one question
is several requests. The Center does not record `jti`. The trust level is
checked for shape and neither stored nor used.

The forum's keys come from `https://linux.do/mini-app-api/jwks`, a fixed
address; nothing in a token chooses where keys come from. They are kept in
memory, fetched again every six hours, and once more when a token names a key
not yet seen, at most once a minute. A key the forum stops listing is kept for
an hour. If the forum cannot be reached the keys already held go on being used;
with none held the answer is `platform_auth_unavailable`.

Proxy configuration for a platform route, beyond that of `chat`:

- pass `Authorization` through unchanged; set the site credential and the
  visitor's address as always; drop `Cookie`;
- answer the `OPTIONS` preflight itself with 204, and add to every answer,
  errors included, `Access-Control-Allow-Origin: https://linux.do` (the fixed
  value, not an echo), `Access-Control-Allow-Methods: POST, OPTIONS`,
  `Access-Control-Allow-Headers: Authorization, Content-Type` and
  `Vary: Origin`. No `Access-Control-Allow-Credentials`. The Center sends no
  CORS headers.

## Accounts

A site's visitors may register and sign in ("通行证"). An account belongs to a
pool and a pool to the organization. Sites that name the same pool share its
accounts, each with its own sign-in; pools know nothing of each other. These
accounts are not Center users: they are not in the Postiz user table and open
nothing under `/rssd`.

With the site's `emailCodes` setting on, and the Center able to send mail, a
visitor registers and resets a forgotten password with a six-digit code mailed
to the address (see Codes by mail). With it off, or without mail, an address
is not confirmed, so it identifies an account and proves nothing about who
registered it. Either way the owner can create a reset code and hand it over.

The site proxies these routes to `CENTER/api/rssd/public/v1/sites/SITE/account/`:

| Site route | Center route | |
| --- | --- | --- |
| GET /api/account/session | session | Issues the visitor cookie when there is none. Returns `csrf`, `signedIn`, `account` (`{email, identities, membership, improve}` or null; `email` is null for an account that has none yet, `membership` is null for one that is not a member of this site: see Membership, and for `improve` see Improving the site's AI), `registration`, `emailCodes`, `providers` (the platforms a visitor may sign in with here, such as `["linuxdo"]`), `notice` (true: a page may send the version of the site's notice; see The notice a visitor agrees to) |
| GET /api/account/membership/plans | membership/plans | What a membership of the site is and what is for sale; see Buying a membership. Needs no sign-in |
| POST /api/account/membership/checkout | membership/checkout | `plan`. Opens a checkout at the payment platform for the account that is signed in; see Buying a membership |
| POST /api/account/email-code | email-code | `email`, `purpose` (`register` or `reset`). Mails a code; see Codes by mail |
| POST /api/account/register | register | `email`, `password`, and `code` when `emailCodes` is on. Optionally `notice`; see The notice a visitor agrees to. Creates the account and signs it in |
| POST /api/account/sign-in | sign-in | `email`, `password`, and optionally `notice` |
| POST /api/account/sign-out | sign-out | Ends this browser's session |
| POST /api/account/password | password | `current`, `password`. Ends every session of the account and starts a new one here |
| GET /api/account/oauth/PLATFORM/start | oauth/PLATFORM/start | Opened by the browser itself. `return`: a path of this site to come back to. Optionally `notice`. Answers 302 to the platform; see Sign-in with a platform |
| GET /api/account/oauth/PLATFORM/callback | oauth/PLATFORM/callback | Where the platform sends the browser back. Answers 302 to the site |
| POST /api/account/credentials | credentials | `email`, `password`, and `code` when `emailCodes` is on. An account that has no address adds one, with a password |
| POST /api/account/improve | improve | `agree`: whether the account's conversations may improve the site's AI. A client calls it too; see Improving the site's AI |
| POST /api/account/password/reset | password/reset | `code`, `password` with the owner's reset code; or `email`, `code`, `password` with a mailed code. Ends every session; the visitor signs in afterwards |

The visitor cookie and its `csrf` value are the ones the AI relay uses. Every
POST must carry that cookie, the site's own `Origin` and `X-RSSD-CSRF`. The
proxy must pass the Center's `Set-Cookie` through unchanged. A page that has no
visitor cookie yet must not fetch the two `session` routes at the same moment:
each would issue a cookie, the browser keeps one, and the `csrf` from the other
answer stops matching. Fetch one and wait for it.

A session is `__Host-rssd-account-SITE`: HttpOnly, Secure, SameSite=Lax, path
`/`, 60 days. Its value is a random token. The Center keeps the token's hash
and can end a session at any time. An account keeps its 20 newest sessions.
No session starts for a password that was replaced, or an account that was
disabled, between the check and the start.

An address is trimmed and lowercased. A password has 8 to 200 characters and is
stored as a salted scrypt hash.

Limits, counted in `rssd_service_guard`:

| What | Limit |
| --- | --- |
| Registrations from one network address | 3 an hour and 5 a day |
| Sign-in attempts from one network address, right or wrong | 30 in 15 minutes |
| Failed sign-ins for one email from one network address | 10 in 15 minutes |
| Failed sign-ins for one email from anywhere | 100 an hour |
| Password changes and deletions for one account, right or wrong | 10 in 15 minutes |
| Reset attempts from one network address | 10 an hour |
| Mailed codes from one network address | 10 an hour and 30 a day |
| Mailed codes to one address | 1 a minute and 6 an hour, per purpose for the minute |
| Improving turned off or on, for one account | 30 an hour |

Beyond a limit even the right password waits. The limits on an email or an
account are counted for the pool, so a second site of the pool is not a second
set of attempts. A failed sign-in answers the same whether the address is
unknown, the password wrong or the account disabled. Registering an address
that is taken does say so.

Because an address is not confirmed, an account is cheap to make, and every
account has its own signed-in allowance at the AI relay (`dailySignedIn`, or
`monthlySignedIn`). The registration
limit is what bounds that: one network address can reach five accounts' worth a
day. The site's upstream budget remains the ceiling on cost.

`rssd_audit` records a mailed code, registration (and whether the address was
confirmed), sign-in, a sign-in with a platform, an account made that way, a
platform linked to an account and an address added to one (each with the
platform's id, never the user's name or number there), password change and reset, deletion of an account, a
visitor's agreeing to a client's sign-in, a client's sign-in and a replayed
client token, a device registered, taken over and removed (with its id and
platform; never its record or its name), improving turned off or on (with how many conversations
were deleted), and the owner's disabling, enabling, ending of sessions,
creation of a reset code, and granting, changing and ending of a membership
(with the site, the plan and when it runs out; never the owner's note), a trial started, a checkout opened, and
what a payment platform reported: a payment, a refund, a chargeback and its end (each with the payment's number at
the platform and when the purchases now run out; never a buyer's address or name). On a site that keeps
compliance records, the rows a user caused also say from which address and port.

| Code | Status | |
| --- | --- | --- |
| `service_unavailable` | 403 | Service off, wrong site credential, or no trusted client address |
| `account_session_required` | 403 | Not from the site's pages; fetch `session` again |
| `account_invalid_request`, `account_invalid_email`, `account_invalid_password` | 400 | |
| `account_registration_closed` | 403 | |
| `account_email_taken` | 409 | |
| `account_sign_in_failed` | 401 | |
| `account_sign_in_required` | 401 | Changing a password or deleting the account without a session |
| `account_wrong_password` | 403 | The current password did not match, at a change or a deletion |
| `account_no_password` | 409 | A password change for an account that has none; it sets one with `credentials` |
| `account_credentials_set` | 409 | `credentials` for an account that already has an address |
| `account_reauth_required` | 403 | Deleting an account that has no password, without a sign-in with its platform in the last ten minutes |
| `account_identity_state` | 403 | The platform's answer does not belong to a sign-in this browser started in the last ten minutes |
| `account_identity_denied` | 403 | The visitor did not agree at the platform |
| `account_identity_failed` | 502, 409 | The platform refused the code or answered something else than expected; or two first sign-ins of one person met |
| `account_identity_unavailable` | 503 | The platform could not be reached; try again |
| `account_identity_inactive` | 403 | The platform says the user's account there is not active |
| `account_identity_unknown` | 403 | Nobody here is linked to this platform user, and the site does not make accounts this way |
| `account_identity_taken` | 409 | Linking: this platform user is another account's |
| `account_identity_exists` | 409 | Linking: this account already has another user of the platform |
| `account_reset_code_invalid` | 403 | Unknown, used, replaced, expired, or from another pool |
| `account_email_code_invalid` | 403 | A mailed code that is wrong, spent, replaced, dead after five tries, or expired |
| `account_email_codes_off` | 403 | The site does not mail codes |
| `account_mail_failed` | 502 | The mail did not go out; nothing was used up, try again |
| `account_rate_limited` | 429 | Too many calls. A client's refresh is told so too in one other case; see Clients |
| `membership_purchase_unavailable` | 403 | The site sells no membership, or its settings for selling are not complete |
| `membership_plan_unknown` | 400 | `plan` is not one of the site's |
| `membership_lifetime` | 409 | The account's membership does not run out: there is nothing to add to it |
| `membership_checkout_failed` | 502 | The payment platform opened no checkout; try again |

Tables: `rssd_account_pools`, `rssd_accounts`, `rssd_account_sessions`,
`rssd_account_codes`, `rssd_account_email_codes`, `rssd_account_identities`,
`rssd_account_memberships`, `rssd_account_membership_periods`,
`rssd_membership_payments`, `rssd_payment_events`, `rssd_account_notices`,
`rssd_account_improve_off`, `rssd_account_devices`,
`rssd_account_removed_devices`.

### The notice a visitor agrees to

A site may have its visitors agree to a notice before they register or sign in
(隐私说明; in the rssd repository, `services.account.notice` of the site's
profile). Its page then sends the version they ticked as `notice`: with
`register`, with `sign-in`, and in the address of a platform's `start`. The
version is the site's own name for it, 1 to 64 characters of
`A-Z a-z 0-9 . _ -`, such as `2` or `2026-12-23`. Anything else is
`account_invalid_request`.

A page sends it only where `session` answers `notice: true`. A Center from
before this field says nothing of it and refuses it like any unknown field,
and the whole sign-in with it. So a page may be released before its Center,
and the Center put back to an earlier image, without locking anyone out.

The Center keeps, for an account on a site, each version with the first and
the latest time it was ticked there (`rssd_account_notices`, the newest 20).
The owner sees them with the account, no site and no client is told of them,
and they go when the account is deleted.

- The Center records what the page says. It does not know which version is the
  current one and refuses nobody for an old one.
- A page that sends no version signs its visitors in as before and leaves no
  record.
- A sign-in that is refused, linking a platform to an account that is signed
  in, and a client's own calls record nothing.

Nobody who is signed in is asked again: a sign-in renews itself, and the box is
ticked only at the next one. Where everybody has to agree to a new version, end
the site's sign-ins once its page shows that version. There is no button for it.
Whoever runs the Center does it in the database, with
`psql -v ON_ERROR_STOP=1 -v site=SITE -v version=VERSION`:

```sql
BEGIN;
-- Held from here on, so that no client of theirs signs in around what follows.
CREATE TEMPORARY TABLE asked ON COMMIT DROP AS
 SELECT a.id,a."orgId",a."poolId" FROM rssd_accounts a
 WHERE EXISTS (SELECT 1 FROM rssd_account_sessions s WHERE s."accountId"=a.id AND s."siteId"=:'site' AND s."revokedAt" IS NULL)
  AND NOT EXISTS (SELECT 1 FROM rssd_account_notices n WHERE n."accountId"=a.id AND n."siteId"=:'site' AND n.version=:'version')
 ORDER BY a.id FOR UPDATE OF a;
DELETE FROM rssd_account_codes k USING asked WHERE k."accountId"=asked.id AND k.kind='client' AND k.details->>'siteId'=:'site';
WITH ended AS (
 UPDATE rssd_account_sessions s SET "revokedAt"=CURRENT_TIMESTAMP,"deviceName"=NULL FROM asked
 WHERE s."accountId"=asked.id AND s."siteId"=:'site' AND s."revokedAt" IS NULL RETURNING s."accountId")
INSERT INTO rssd_audit ("orgId",id,actor,action,payload)
 SELECT asked."orgId",gen_random_uuid()::text,'owner','account.revoke',
  jsonb_build_object('accountId',asked.id,'poolId',asked."poolId",'siteId',:'site','sessions',count(*))
 FROM ended JOIN asked ON asked.id=ended."accountId" GROUP BY asked.id,asked."orgId",asked."poolId";
COMMIT;
```

It ends every sign-in on this site, the page's and the clients', of the accounts
that have not agreed to that version there, and leaves an `account.revoke` in
`rssd_audit` for each of them. Run again, it ends only what has begun without
that version since: from a page that was still open, say. A client is told
`account_token_invalid`, and `account_grant_invalid` when it refreshes, and has
its user sign in again; its device registers as before. Within a minute the
timer deletes the devices of those sign-ins and what waited for them at the
relay, and an open stream of notifications ends. The pool's other sites are not
touched, nor is anything else the Center holds of the accounts.

### Improving the site's AI

A site with the AI setting `keepSignedIn` keeps the conversations of its signed-in
callers to improve its AI, as the notice they agreed to says. That is on for every
account until the account turns it off:

`POST /api/account/improve` with `{"agree": false}`, or `true` to turn it on again.
`notice`, the version of the notice beside the switch, may be sent along. The
answer is `{"improve": false}` or `true`. The site's page calls it with its
cookie, `Origin` and `X-RSSD-CSRF`, a client with `Authorization: Bearer ACCESS`.

- `account.improve` says which it is, `true` or `false`, in the answers of
  `session`, `token` and `me`. Where it is missing there the Center is from
  before it, and a page or a client shows no switch. The other calls that name
  the account never have it: `register`, `sign-in`, `password`, `credentials`
  and `authorize/check`. It says what the account allows and not what the site
  does, so a site that keeps no conversations shows no switch either.
- Turned off, what was kept of the account on this site is deleted at once. From
  then on nothing is kept of a request sent while it is off, and nothing of an
  answer that ends while it is off.
- It is the site's own, as a membership is. Another site of the pool has its own.
- It says nothing about compliance records. A site that keeps those says beside
  the switch that a copy stays 30 days for security review.
- The Center has only the "off" on record (`rssd_account_improve_off`), and
  `rssd_audit` has each change, `account.improve`.

### Sign-in with a platform

A site may let its visitors sign in with an identity an outside platform
vouches for. The first platform is the linux.do forum ("用 LINUX DO 登录"),
through its OAuth service, LINUX DO Connect. The design is
`docs/app-platform-callers.md` in the rssd repository.

| `settings.identities.linuxdo` | |
| --- | --- |
| `enabled` | Whether the site offers it. Needs `clientId` and the secret |
| `clientId` | The application id Connect assigned. Not the mini app's application id |
| `create` (true) | Whether a platform user nobody here is linked to gets an account. Off: only linked accounts sign in this way |

The application's secret is given as `identitySecrets.linuxdo`, next to
`settings`, and kept encrypted like the AI upstream token. The callback address
to register with the platform is the site's `home` followed by
`/api/account/oauth/linuxdo/callback`; nothing else is configured.

1. A link on the site's page opens `GET /api/account/oauth/linuxdo/start`,
   optionally with `return`, a path of the site. The Center answers 302 to the
   platform with the client id, the callback address and a random `state`, and
   sets `__Host-rssd-oauth-SITE` (HttpOnly, Secure, SameSite=Lax, ten minutes),
   which holds the `state`, the return path and the `notice`, if the page sent
   one, signed with the site's secret. Nothing is stored.
2. The platform sends the browser to `…/callback?code=…&state=…`. The `state`
   must equal the cookie's. The Center trades the code for the user's number
   and name there, in its own call, and keeps no token of the platform's.
3. If that user is linked to an account of the pool, the account is signed in
   (the same session cookie and table as a password sign-in). If the browser
   is already signed in, the user is linked to that account instead, and the
   session stays; a user who is another account's is refused, and two accounts
   are never merged. Otherwise an account is made with no address and no
   password, where `registration` and `create` allow it. Such accounts count
   against the registration limits.
4. The Center answers 302 to the return path, or to `/account/`. A `return`
   that is not a path of this site is replaced by `/account/`. When something
   went wrong the address carries `account_error=CODE` (the table above) and
   no session is started. Only a site where the platform is not offered
   answers with JSON: `service_unavailable`.

The proxy must pass `Location` and `Set-Cookie` through unchanged on these two
routes, as on the others, and must not follow the redirect itself.

- An account with no address signs in only through its platform, and the owner
  cannot hand it a reset code. Its owner adds an address and a password with
  `credentials`; from then on both ways work. With `emailCodes` on, the address
  is first proved with a `register` code, which such an account may ask for
  even where registration is closed.
- Deleting an account removes its links. An account with a password is asked
  for it as before. One without is deleted only from the site's page and only
  within ten minutes of a sign-in with its platform; starting the sign-in again
  while signed in gives a fresh session that satisfies this.
- There is no unlinking yet.
- A client (Clients, below) is not involved: its user signs in on the site's
  authorize page, by whichever way, and the token routes are unchanged.

The three addresses and HTTP Basic on the token call are checked against
Connect's public discovery document (2026-12-22). Still assumed, and listed at
the top of the sign-in part of `rssd/platform-linuxdo.cjs`: the shape of the
token and user answers (a numeric `id` that is the forum's user id), and that a
request without `scope` is granted. A user the platform reports as not active is
refused; `silenced` and `trust_level` are not read. One Connect application has
one callback address, so each site registers its own application.

### Deleting an account

POST `delete` with `password` deletes the account (an account that has no
password: see Sign-in with a platform). It comes from the site's
page (signed in, with the visitor cookie, `Origin` and `X-RSSD-CSRF` as for the
other page calls) or from a client (`Authorization: Bearer ACCESS`, no cookie).
Either way the password is asked again. The answer is
`{deleted: true, signedIn: false, account: null}`. The page's answer also
clears the session cookie; a client drops its tokens.

- The account belongs to its pool, so it is gone for every site of the pool,
  not only the one where it was deleted. A page says so before the visitor
  agrees.
- What goes: the account's row (address and password hash), every web session
  and client sign-in with their used-up tokens, its links to platforms, its memberships, the versions of a notice it agreed to, its reset and sign-in codes,
  any code mailed to its address, and on every site of the pool the
  conversations and review copies the AI relay kept of it, its devices and
  the ids of those it removed, the envelopes waiting for them or sent by them,
  and everything storage holds for it. The address can then register again, as
  a new account.
- What stays: `rssd_audit` records `account.delete` with the account's id, as it
  records everything else, and `rssd_ai_usage` keeps its counts under each
  site's hash of that id. Of a site that keeps compliance records its refused
  requests, with their words, and its calls stay too, under the id. None of
  them holds the address of the account; the id names nobody once the row is
  gone. They go when the owner's period is over (How long records are kept).
- A wrong password is `account_wrong_password`. Attempts count with password
  changes, 10 in 15 minutes for one account.

### Codes by mail

The Center sends with the SMTP settings it has for its own mail
(`EMAIL_PROVIDER=nodemailer`, `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_SECURE`,
`EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME`). Without
them `emailCodes` stays off whatever a site's setting says, and `session`
answers `emailCodes: false`. A site's `mailName` (at most 40 characters) is the
sender name and the site's name in the mail; the sender address is always the
Center's. Without it the mail names the site's host.

1. The page asks for a code: POST `email-code` with `email` and `purpose`.
   The answer is `{sent: true, expiresIn: 900}`.
2. The visitor types the six digits from the mail into `register` (with
   `code`) or `password/reset` (with `email` and `code`).

- A code lasts 15 minutes and is used once. A new code for the same address
  and purpose replaces the old one. Five wrong tries kill it. A wrong code at
  `register` does not count against the registration limits.
- `register` refuses an address that is taken, as registering does. `reset`
  answers the same whether or not the address has an account, and mails only
  when it has an active one.
- The Center keeps the code's hash, never the code. A mail that does not go
  out (`account_mail_failed`) leaves no code and uses up none of the address's
  allowance.
- Registering with a code, or resetting with one, records the address as
  confirmed (`emailVerifiedAt`).
- The mail is plain text and HTML: the code, how long it lasts, the site's name
  and address, and nothing else to click.

### Membership

An account may hold a membership on one site: what it entitles to there and
the time it runs out. The site's pages and clients read it, and the Center's
own services act on it. The applications themselves are free: a membership
is for the site's own cloud services, and only for those.

**Sources.** A membership has sources, which stand side by side for one
account on one site:

| Source | Where it comes from | Runs out |
| --- | --- | --- |
| `grant` | The owner, by hand, in the Center's settings or with the two owner routes named below | When the owner said, or never |
| `trial` | The Center, once for an account, when the account first uses a member's service; see The trial | After the site's `trialDays` |
| `waffo` | What the account bought through Waffo Pancake; see Buying a membership | A calendar month or year after each payment, one after the other |
| `apple` | An App Store subscription; see Apple subscriptions. Nothing writes it yet | |

The account is a member while **any** source has not run out. Its membership
runs until the **latest** end among them, and a source with no end makes it
one that does not run out. The sources know nothing of each other: a grant
that the owner ends takes nothing from a purchase, a refund takes nothing
from a grant, and a purchase beside a grant for good is kept and counts on the
day that grant is ended.

- A membership is one site's. Sites of one pool share the account and not the
  membership: the same person signed in at another site of the pool is not a
  member there, whatever the source.
- An account with no address can hold one. The owner finds it by its name or
  number on its platform.
- One that has run out gives nothing from that moment: `membership` is null
  and the allowance is the ordinary one. The record of a grant stays for the
  owner to see until it is ended or granted anew. The record of a trial stays
  for as long as the account does, so that it has no second one.
- Deleting the account deletes what every source gave it. An account made
  afterwards, even with the same address, is not a member, and may have a
  trial again. Disabling an account leaves its membership as it is.
- A site may tell a visitor whether they are a member, what that gives, that
  a trial is to be had and what is for sale, as `GET
  /api/account/membership/plans` says. It must not promise anything else:
  nothing here would honor it.

**What a member gets.** The entitlements are the same whatever the source:

| Entitlement | |
| --- | --- |
| `ai` | The member allowances at the AI relay (`dailyMember`, or the member periods where the site has set them; see Allowances). An account without a membership keeps the allowance of a signed-in caller |
| `relay` | Sending through the device relay |
| `sync` | Writing to storage |

**Settings.** `settings.membership` of the site's account service:

| Setting | Default | |
| --- | --- | --- |
| `gate` | true | Whether sending through the device relay and writing to storage need a membership. False: every signed-in account may use both, and is no member for that: its `membership` stays null and its AI allowance the ordinary one. True is what the Center did before this setting existed |
| `trialDays` | 0 | How long a trial lasts, 0 to 90 days. 0: the site gives none |
| `waffo` | not selling | Selling the membership; see Buying a membership |

A site saved before these settings existed has the defaults, so nothing
changes for its accounts until the owner changes one.

**The trial.** On a site with `gate` on and `trialDays` above 0, an account
that is no member and never had a trial on this site starts one the moment it
first sends through the device relay or writes to storage: that call is taken,
and from then until `trialDays` later the account is a member by the source
`trial`, with every entitlement. Nothing else starts one: not signing in, not
registering a device, not fetching, not reading, not asking the AI, and not a
call of an account that is a member already. It starts once. A site that
changes `trialDays` afterwards changes nothing for a trial that was started,
and an account whose trial is over gets no other. `rssd_audit` has a row for
each start (`account.membership-trial`).

`account` in `GET /api/account/session`, in both answers of
`POST /api/account/token` and in `GET /api/account/me` (whose answer is
`{account, client: {id}}`) carries `membership`, for the site the request
came through. It is `null`, or:

```json
{"plan": "member", "until": "2027-06-30T15:59:59.000Z", "entitlements": ["ai", "relay", "sync"],
 "sources": [{"source": "grant", "until": "2027-01-31T15:59:59.000Z"}, {"source": "waffo", "until": "2027-06-30T15:59:59.000Z"}],
 "trial": false}
```

| Field | |
| --- | --- |
| `plan` | `member`, the only plan |
| `until` | When it runs out, which is the latest end among its sources: ISO 8601 in UTC, always written as above (`YYYY-MM-DDTHH:MM:SS.sssZ`), or `null` for one that does not |
| `entitlements` | What the membership gives on this site, from the table above. `relay` and `sync` are listed only where the site has that service switched on. The list may grow without anyone being granted again |
| `sources` | The sources that have not run out, each `{source, until}` with its own end, in the order `grant`, `trial`, `waffo`, `apple`. Never empty. One that has run out is not listed |
| `trial` | True when the trial is the only source: the account has neither been granted a membership nor bought one |

`plan`, `until` and `entitlements` are as they were before a membership had
sources, so a client that knows only those three reads them as it always did.
`sources` and `trial` are new beside them. A page or a client acts on the
entitlements it knows, ignores the others and reads nothing into `plan`. It
ignores a source it does not know. It learns of a change at its next `session`, `me`
or token refresh; the AI relay applies one to the next request. The other
answers that name an account (`register`, `sign-in`, `password`,
`credentials`, `authorize/check`) are unchanged and say nothing of a
membership.

The owner grants, changes and ends the source `grant` in the Center's
settings, or with
`POST /site-accounts/:id/membership` and
`POST /site-accounts/:id/membership/end` (Registering a site says what they
take). `siteId` is always given: it must be a site of the organization whose
account service draws on the account's pool, or the answer is
`account_membership_site` (409). A time that has passed is refused; to stop a
membership the owner ends it. A grant to an account whose earlier membership
there has run out starts a new one, with a new `grantedAt`. These two routes,
their answers and the rows they write (`rssd_account_memberships`) are as they
were. They touch no other source: the owner has no route that ends a trial or
takes back a purchase, which is done by a refund at the platform.

**A service that needs a membership** refuses an account that has none with
403 and a code of its own, which a client reads as "this needs a membership":
`relay_membership_required` from `POST /api/relay/send`, and
`storage_membership_required` from `POST /api/storage/write`. Both are as
before. On a site with `gate` on they are also what an account gets once its
trial is over. Reading never needs one: an envelope that was stored while the
sender was a member is still handed out and acknowledged, and what an account
stored can still be read and emptied; see The device relay and Storage.

**Storage.** One row of `rssd_account_membership_periods` for each account,
site and source other than the grant: `source`, `until`, `startedAt`,
`updatedAt`. The grant stays in `rssd_account_memberships`, untouched: every
row there is the source `grant`, and nothing was moved or copied.

**Going back to an image from before this.** That image reads the owner's
grants alone, which are where it left them. An account that is a member by a
trial or a purchase only is no member for it, and is one again when the newer
image runs. The older image writes nothing to the new tables and deletes
nothing from them, but for the rows of an account that is deleted, which go
with it. A site whose `gate` was turned off asks for a membership again under
the older image. A webhook the platform sends meanwhile finds no route, and
the platform sends it again for half an hour; what was lost for good is put
right afterwards, payment by payment, with
`POST /site-accounts/:id/membership/reconcile`.

Two things the older image does are not harmless, and nothing in the newer
one can stop them. **While an older image runs:**

1. **Do not save a site's account settings** (站点账号 → a site's settings,
   or `POST /site-services/:siteId/account`). The older image writes back
   only the settings it knows. One save drops `membership` (the gate, the
   trial days, the plans, the store) and the payment platform's keys for
   good. Back under the newer image the site then has the defaults: nothing
   is sold, no webhook is taken, no trial is given, and a site whose `gate`
   was off asks for a membership again, until the owner enters all of it
   and the keys anew. Purchases and trials on record are not lost and count
   again at once. The newer image says so when it finds such a site: a line
   in its log every hour, and a row in `rssd_audit` once a day
   (`site.membership-settings-missing`).
2. **Do not run a site with storage's `keepLapsedDays` at 0, and mind a
   small number.** The older image takes an account that is a member by a
   purchase or a trial alone for a former member. It marks what that account
   stored as lapsed, and deletes it `keepLapsedDays` later: within the hour
   at 0. Before going back, set `keepLapsedDays` on every site that sells or
   gives trials to more days than the older image will run. The newer image
   clears the mark of an account that is a member again the next time one of
   its devices asks for `GET /api/storage/status`; what was deleted meanwhile
   is gone.

### Buying a membership

A site may sell its membership through Waffo Pancake, a payment platform that
is the seller of record. Two kinds of pass are sold, each paid once and bought
again when it runs out: one for a calendar month and one for a year. Nothing
renews by itself, and the Center holds no card and no address of a buyer.

`settings.membership.waffo`:

| Setting | Default | |
| --- | --- | --- |
| `enabled` | false | Whether the site sells. Turning it on needs `merchantId`, `storeId`, a plan (`membership_purchase_incomplete`, 409) and both keys of the environment in `mode` (`membership_purchase_key_required`, 409) |
| `mode` | `test` | `test` or `live`: the platform's environment. Each has keys of its own. What was paid in one is no membership while the site is in the other: on a change of `mode` every account's `waffo` source is worked out anew from the payments of the new one |
| `merchantId`, `storeId` | none | The merchant and the store at the platform. Only events of this store are acted on |
| `currency` | `USD` | `USD`, `EUR`, `GBP`, `HKD`, `JPY` or `CNY`: what a checkout is opened in |
| `successUrl` | none | An https address the platform's page links back to after a payment, or null. The platform does not redirect by itself |
| `plans` | none | At most 8, each `{id, productId, period}`: a name of the site's own (lowercase letters, digits and hyphens), the product at the platform, and `month` or `year`. The price is the product's, set at the platform |

`paymentSecrets`, given beside `settings` and never read back:
`{"waffo": {"test": {"apiKey", "webhookKey"}, "live": {…}}}`. `apiKey` is the
RSA private key (PEM) the platform gave with its API key: the Center signs
its calls with it. `webhookKey` is the platform's public key (PEM) for that
environment, from the platform's dashboard: the Center verifies webhooks with
it. A key that is left out stays as it was.

**What is for sale.** `GET /api/account/membership/plans`, through the site's
proxy, answers:

```json
{"gated": true, "trialDays": 14, "trialAvailable": true, "purchase": true, "currency": "USD",
 "plans": [{"id": "month", "period": "month"}, {"id": "year", "period": "year"}]}
```

`gated` and `trialDays` are the site's settings. `trialAvailable` is true for
a caller who is signed in (a page's session or a client's token), is no
member, and whose first sending or writing would start a trial. `purchase`
says whether a checkout can be opened; where it cannot, `plans` is empty and
`currency` null. No price is given: the site's page says what its products
cost.

**The checkout.** `POST /api/account/membership/checkout`, from the site's
page (signed in, `Origin` and `X-RSSD-CSRF` as for every page call) or from a
client (its access token), with `{"plan": "month"}` and optionally
`language` (such as `zh-Hans`, for the platform's page). The Center asks the
platform for a checkout of that plan's product and answers
`{plan, period, checkoutUrl, expiresAt}`. The site sends the buyer to
`checkoutUrl` as it is. The order carries, as metadata the platform gives back
with every event of it, the site, the account's id, the plan and its period.
The Center gives the platform no address and no name of the account, and
neither the request nor `checkoutUrl` has one in it: the buyer types an
address at the platform. Ten checkouts an hour for an account. An account
whose membership does not run out is refused (`membership_lifetime`).

**The webhook.** The platform calls
`CENTER/api/rssd/public/v1/sites/SITE/account/membership/waffo/webhook`
itself, with no credential of the site: what is checked is its signature. A
site that would rather take it on its own domain passes the request on with
its body byte for byte and its `X-Waffo-Signature` header. The owner registers
the address at the platform, for the events `order.completed`,
`refund.succeeded`, `chargeback.filed` and `chargeback.updated`.

1. The header `X-Waffo-Signature: t=<milliseconds>,v1=<signature>` is verified
   over `t`, a full stop and the exact bytes of the body, with the public key
   of the site's environment. Without a good signature: 401, and nothing is
   read from the body.
2. `t` may be at most 24 hours behind the Center's clock and 5 minutes ahead
   of it. Otherwise: 401. The platform sends an event again up to half an
   hour later with the header of its first try, and a day also lets through
   one that was held up or sent again by hand. The age is not what stops a
   replay: step 4 is, and the rows it keeps are never deleted.
3. The event's `storeId` and `mode` must be the site's, as its settings are
   in the very transaction that acts on the event. Otherwise it is answered
   200 and left alone (`not_ours`): another store of the merchant, or the
   other environment, has this address. The Center writes one line to its log
   and one row to `rssd_audit` (`site.payment-webhook-not-ours`: the site,
   the store, the environment and the event type, nothing of a buyer), at
   most once an hour for each such store and environment.
4. Each event is acted on once. Its key is the site, the environment, the
   store, the event type and `eventId`, which the platform keeps the same when
   it sends one again; it is written to `rssd_payment_events` in the
   transaction that acts on the event. A second arrival is answered 200
   (`duplicate`). `chargeback.filed` is the one event whose `eventId` is not
   enough: it is the id of the case, and a case that enters its second cycle
   is filed again under it. Its key also has the event's `timestamp`, the
   time the platform made the event, which a second delivery repeats.
5. The answer is 200 with `{"received": true, "outcome": …}` whenever the
   event was read, acted on or not. If the Center fails while acting, nothing
   of the event is kept and the answer is 500, so that the platform sends it
   again.

| Event | What it does |
| --- | --- |
| `order.completed` | A payment. The order's metadata names the site, the account and the plan. The payment is written to `rssd_membership_payments` and the account's `waffo` source is worked out anew. An order without that metadata, or with another site's, is left alone |
| `refund.succeeded` | The payment it names is marked `refunded` and its time is taken back. A refund of a part takes the whole period back, as the platform does not say how much of a payment has been refunded in all. A refund stays a refund |
| `chargeback.filed` | The payment is marked `disputed` and its time is taken back. A second cycle of the same case does so again |
| `chargeback.updated` | With the status `Won`, `Withdrawn` or `Settled`: the payment is `paid` again and its time is back. With any other: it stays disputed |
| Any other | Nothing. `dispute.*` are complaints, which move no money; `refund.failed` changed nothing |

Webhooks are taken whether or not the site still sells (`enabled`): a site
that has stopped selling still hears of the refunds and chargebacks of what
it sold. What it takes them with is the store and the webhook key of the
environment in `mode`; a site that has neither answers 404.

The events of one chargeback may arrive in any order. The payment's row keeps
the `timestamp` of the last chargeback event that was acted on (`eventAt`),
and one the platform made before that is answered 200 and changes nothing
(`stale`). So a late "filed" does not take back what a later "won" restored.

**A webhook that never came.** The platform stops sending an event half an
hour after its first try. For what was lost, the owner has one payment looked
up: `POST /site-accounts/:id/membership/reconcile` with `siteId` and the
payment's number at the platform (`paymentId`, from the platform's dashboard
or the buyer's receipt). The Center asks the platform's read API
(`POST https://api.waffo.ai/v1/graphql`, signed as every call) what became of
it, in the environment the site is set to, and settles the answer through the
code a webhook goes through:

- paid for and not refunded: the payment is written for this account and its
  time counts from when the platform says it was paid;
- refunded, in part or whole: the payment is marked `refunded` and its time
  is taken back;
- not paid for, or not known there: `membership_payment_unknown` (404).

Where the platform gives the order's metadata, it must name this site and
this account (`membership_payment_mismatch`, 409), and the plan is the
order's. Where it does not, the owner's word stands for whom it was, and
`plan` names which of the site's plans was bought
(`membership_plan_unknown`, 400, without it). A payment on record for
another account is refused (`membership_payment_other_account`, 409). A
refund on record stays one, and a chargeback cannot be read this way: a
payment that is `disputed` here stays so. Asking twice changes nothing more.
The answer is `{id, siteId, paymentId, mode, platform, outcome, status,
until}`: what the platform said (`paid` or `refunded`), what was done, the
payment's status here, and when the account's purchases now run out.
`rssd_audit` has `account.membership-reconcile` for every call that reached
the platform's answer, and the rows a payment or refund always leaves, with
the owner as actor and `reconciled: true`. The platform not answering is
`membership_platform_failed` (502).

**Changing `mode`.** The new environment and what every account's purchases
come to under it are written in one transaction: both are there or neither
is. A webhook that is being acted on is finished first, and one that arrives
meanwhile waits and is then judged by the new environment.

**The time a payment buys.** The `waffo` source of an account is always what
its payments add up to, taken in the order they were made: each payment that
is `paid` adds its period (one calendar month, or one year) to the end the
ones before it reached, or to its own time where nothing was left by then.
The time of a payment is the platform's `paymentTimestamp`, and never later
than when the Center heard of it. A month after the 31st of a month that has
no such day is that month's last day, by the UTC calendar. Because the end is
worked out from the payments each time, a refund or a chargeback takes back
exactly the period its payment added, whenever it is heard, and the payments
after it close up. A refund or chargeback that is heard before its payment is
remembered, and the payment then adds nothing. A payment for an account that
has been deleted meanwhile is kept on record, makes nobody a member, and is
the owner's to refund at the platform.

`rssd_membership_payments` keeps one row for a payment: the site, the
environment, the payment's and the order's number at the platform, the
account's id, the plan, the period, the status, the currency and the amount as
the platform wrote it, and the times. No address and no name. The rows stay
when the account is deleted: its id then names nobody. `rssd_audit` has a row
for each change (`account.membership-payment`, `-refund`, `-chargeback`,
`-chargeback-over`, each by the actor `waffo`, or by the owner where the
owner had the payment looked up), for each checkout an account
opened (`account.membership-checkout`) and for each change of `mode`
(`account.membership-mode`).

All that the Center knows of the platform's wire is in `platform-waffo.cjs`,
whose first lines list what is still to be confirmed against a test store.

### Apple subscriptions (not implemented yet)

Kept for a later change. Nothing below exists: no route answers, nothing
writes the source `apple`, and a client must not offer a purchase in the App
Store on the strength of it. What is settled is where it will fit.

- **Source**: `apple`, one row of `rssd_account_membership_periods` for an
  account and a site, beside the others and under the same rule. `until` is
  the end of the subscription's paid period (`expiresDate`), moved on at each
  renewal.
- **Linking a purchase to an account**: the application sets
  `appAccountToken` on the purchase to a UUID the Center gave the signed-in
  account for that purpose. *Placeholder: the route that gives it, and its
  table.*
- **After a purchase**: the application sends the signed transaction
  (`JWSTransaction`) to *`POST /api/account/membership/apple/transaction`
  (placeholder)*. The Center verifies the JWS against Apple's certificate
  chain, checks the bundle id, the environment (`Sandbox` or `Production`)
  and the product id against the site's settings, and writes the period.
- **Afterwards**: App Store Server Notifications V2 arrive at
  *`CENTER/api/rssd/public/v1/sites/SITE/account/membership/apple/notifications`
  (placeholder)*: a `signedPayload` that is verified the same way. `DID_RENEW`
  and `SUBSCRIBED` move `until` on, `EXPIRED` and `GRACE_PERIOD_EXPIRED` leave
  it to run out, `REFUND` and `REVOKE` end it at once, and each
  `notificationUUID` is acted on once (`rssd_payment_events`, provider
  `apple`).
- **Settings to come**, under `settings.membership.apple`: `bundleId`,
  `productIds` with the period of each, the environment, and for calls to the
  App Store Server API the issuer id, the key id and the private key, the
  last given apart and sealed as the other keys are.
- **Open**: what an account that holds both a `waffo` pass and an `apple`
  subscription is shown and sold, and whether the application may point to
  the web purchase where the store's rules allow it.

### Clients

A client is an application that is not a page of the site: an input method, a
phone application. It signs its user in through the site's own pages and then
calls the site's `/api/` routes itself, with a token in place of the cookie.
The site's proxy adds the site credential as for any other request, so a client
never reaches the Center directly and holds nothing but its user's tokens.

The owner lists a site's clients in the account settings (`settings.clients`,
at most 10): `id`, `name` (shown to the visitor) and one to five `redirectUris`.
A redirect URI is the client's own URL scheme (`xsime://sign-in`) or a port on
the device itself (`http://127.0.0.1:PORT/…`, `localhost`, `[::1]`); it is
matched exactly. Schemes that a browser or the system answers to are refused,
and so is anything with `http` in the scheme or a user name in the address. A client has no secret: a secret shipped inside an application
is not one. PKCE is what ties a code to the client that asked for it.

| Step | Who | Call |
| --- | --- | --- |
| 1 | Client | Makes a `codeVerifier` (43 to 128 characters of `A-Z a-z 0-9 - . _ ~`) and a `state`, and opens the system browser at the site's sign-in page with `client_id`, `redirect_uri`, `code_challenge` (base64url of the verifier's SHA-256), `code_challenge_method=S256` and `state` |
| 2 | Site page | POST /api/account/authorize/check with `clientId`, `redirectUri`, `codeChallenge`, `codeChallengeMethod`, `state`. Returns `client` (`{id,name}`), `signedIn`, `account`. The page shows who is asking, and has a visitor who is signed out sign in |
| 3 | Site page | Once the visitor lets the client in: POST /api/account/authorize with the same five fields. Returns `callback`, the redirect URI with `code` and `state` added; the page sends the browser there |
| 4 | Client | Checks `state`, then POST /api/account/token with `grantType: "authorization_code"`, `code`, `codeVerifier`, `clientId`, `redirectUri` and optionally `deviceName`. Returns `tokenType` (`Bearer`), `accessToken`, `expiresIn` (seconds), `refreshToken`, `account` |
| 5 | Client | Calls `/api/ai/session`, `/api/ai/chat` and `GET /api/account/me` with `Authorization: Bearer ACCESS`. `me` returns `{account, client: {id}}`: the account as it is now, and the client the token was issued to |
| 6 | Client | Before the access token ends, or on `account_token_invalid`: POST /api/account/token with `grantType: "refresh_token"`, `refreshToken`, `clientId`. Returns the same shape with new tokens |
| 7 | Client | To sign out: POST /api/account/token/revoke with the `refreshToken` it holds. Any refresh token the sign-in has had will do, so one that never saw the answer to its last refresh signs out all the same |

A visitor lets a client in with a button on a page that names it. Where the
site has a notice, signing in or registering with the form of that very page
does so too: the form names the client, and the visitor has just ticked its box.
Whoever was signed in already, or comes back from a platform's sign-in, is asked.

`account` in steps 4, 5 and 6 is what `GET /api/account/session` gives the
site's page, `{email, identities, membership, improve}`:

| Field | |
| --- | --- |
| `email` | The account's address, or `null` for an account that has none yet |
| `identities` | The platforms the account is linked to, each `{platform, label}`, such as `[{"platform": "linuxdo", "label": "neo"}]`. `label` is the person's name on the platform as of their last sign-in with it, or their number there where the platform gives no name. Empty for an account with none. An account with no address is named by these |
| `membership` | What the account holds on this site, or `null`; see Membership |
| `improve` | `true` or `false`: whether its conversations may improve the site's AI; see there |

Steps 2 and 3 are page calls: visitor cookie, `Origin` and `X-RSSD-CSRF` as for
the other account routes, and step 3 needs a signed-in visitor. Steps 4 to 7
carry no cookie, `Origin` or CSRF value, and the AI relay issues no visitor
cookie to a client.

- A code lasts 5 minutes. It works only on the site that issued it, with the
  client, redirect URI and verifier it was issued for, and the first attempt
  to trade it at a site of its pool spends it, right or wrong.
- An access token lasts one hour, or until the next refresh if that comes
  first. A refresh token lasts 90 days. A refresh replaces both tokens. The old
  access token is dead at once, so a client refreshes in one place, one refresh
  at a time, and not while a request of its own is under way.
- The answer to a refresh may be lost, so the refresh token that was used stays
  good until a pair it was given is first used: the pair's access token with
  any call, or its refresh token with a refresh. Until then the client asks
  again with the token it still has, as often as it takes. Each time it gets
  another pair. The old token keeps its own 90 days; asking again does not make
  them longer.
- Of the pairs given for one token, the last one's access token is good. The
  refresh token of each is. So a client stores a pair before it uses it and
  goes on with the answer it has. If its access token turns out to be no good,
  another request of its own came later, and it refreshes with the refresh
  token beside it.
- From the first use of one of those pairs on, the token they were given for
  and the refresh tokens of the others are used up.
- The Center remembers a refresh token for at least 90 days after it was used
  up (`rssd_account_spent_tokens`, hashes). If it is presented again in that
  time, it was copied or replayed, so that client's sign-in ends and
  `rssd_audit` records `account.client-token-replayed`. The user signs in
  again. Once it is forgotten it is refused like a token the Center never gave,
  and nothing ends.
- In the first two minutes after it was used up it may also be a request of the
  client's own that was late on its way. It gets `account_rate_limited` (429)
  then, and nothing ends. A client that gets it looks whether another part of
  it has stored a newer pair. If not, it asks again later, as after any 429.
- A code is written, and a code is traded for tokens, while holding the
  account's row, as is the ending of an account's sessions. So a password
  change or "sign out everywhere" leaves neither a code nor a client sign-in
  that was being made at the same moment.
- Tokens are random strings (`rssd_at_…`, `rssd_rt_…`). The Center keeps their
  hashes, in `rssd_account_sessions` rows of kind `client`; they count toward
  the account's 20 sessions, of which the least recently used make way.
- A password change or reset, the owner's "sign out everywhere" and disabling
  the account end every client's tokens and any unused code. Removing a client
  from the site's list ends its sign-ins at their next refresh.
- A request with an `Authorization: Bearer` header is judged by that token
  alone, whatever cookies it carries. One whose token is not good is refused with
  `account_token_invalid`, at the AI relay too; it is never served as an
  anonymous visitor. A signed-in client is counted like a signed-in browser,
  under the same account and against the same allowances.
- Limits: 60 token calls in 15 minutes from one network address, 20 agreed
  sign-ins an hour for one account.
- `deviceName`, the client's name for the machine it runs on, is kept with the
  sign-in and goes when it ends: at once when something ends it, and within a
  minute when it runs out of time.
- A sign-in may say which device it runs on, and then takes part in the device
  relay; see Devices.

| Code | Status | |
| --- | --- | --- |
| `account_client_unknown` | 400 | The client or its redirect URI is not in the site's list |
| `account_grant_invalid` | 400 | The code or refresh token is not good: start the sign-in again. `error.reason` is `device_removed` when the token is of a sign-in that ended because its device was removed (Devices), and is not there otherwise. It serves to tell the user why |
| `account_token_invalid` | 401 | No access token, or one that is not good: refresh it |

### Devices

A client's sign-in may say which device it runs on: one sign-in, one device.
What it registers is the device's record, in the client's own format and
signed with the device's own key. For the input method that is device record
v1 of `docs/protocols/identity.md` in its repository (`scholay-xsime/xsime`),
the only format there is. The Center checks a record, keeps it and gives it to
the account's other devices on the site. The list is for showing and for
delivery (The device relay). The Center vouches for nothing in it: two devices
trust each other only by what they have checked between themselves.

| Site route | Center route | |
| --- | --- | --- |
| POST /api/account/device | device | `signedRecord`. Registers the device of the calling sign-in, or replaces its record. Returns `{device}` |
| GET /api/account/devices | devices | Returns `{account, devices}`: which account this is, and its devices on this site, the calling one first, then the one seen last |
| POST /api/account/devices/remove | devices/remove | `deviceId`. Removes that device, the caller's own or another of the account's, and keeps its key from registering here again. Returns `{removed}`, false when the account has no such device here |
| GET /api/account/events | events | The notification stream; see Notifications |

All four are a client's calls: `Authorization: Bearer ACCESS`, and no cookie,
`Origin` or CSRF value. What follows holds for them and for the routes of the
device relay and of storage:

- A call that succeeds answers 200 to a GET and 201 to a POST. A client takes
  any 2xx as success.
- A refusal is `{"error": {"code", "message"}}`. A few say more beside the two,
  each where its code is described: `error.seq`, `error.epoch`, `error.reason`.
- An answer of 500 or above, and none at all, says nothing of what became of
  the request: what it asked for may have been done. A client waits and asks
  again, and learns it from that answer: an envelope that is there already is
  `stored: false`, and an object that was written is a `storage_conflict` with
  the client's own bytes (in `current`, or in `changes` where a long answer
  leaves that out).
- Bytes travel as base64url without padding, in requests and in answers.
- A request body over 4 MiB does not reach these services. The Center answers
  it with its own 413, which is not in the shape above.

A device in an answer:

```json
{"deviceId": "kzdvvj2umnduyauf35o36k6kw4", "signedRecord": "AQOhB7_zzhC-…",
 "platform": "ios", "name": "测试 iPhone", "registeredAt": "2026-12-23T09:00:00.000Z",
 "lastSeenAt": "2026-12-23T09:41:07.000Z", "current": true}
```

| Field | |
| --- | --- |
| `deviceId` | Worked out by the Center from the record's signing key, never stated by the client: the first 16 bytes of the key's SHA-256 in base32 (RFC 4648), lowercase, without padding |
| `signedRecord` | The record as it was registered, byte for byte: base64url without padding |
| `platform`, `name` | Read from the record |
| `registeredAt` | When the account first had this device here; a device that was gone and comes back starts anew |
| `lastSeenAt` | When its sign-in last refreshed its tokens, called a route of this section, of the device relay or of storage, or held the notification stream; to within five minutes |
| `current` | Whether it is the device of the calling sign-in |

`account`, beside `devices`, is an opaque string that is always there. Every
device of the account is told the same one on this site, for as long as the
account exists, and no other account is ever told it. Another site of the pool
tells another. Neither the address nor a number of the Center's can be read
from it. A client compares it with the one it kept: a different one is a
different account, whatever address it was signed in with.

`signedRecord` is the record's canonical encoding followed by its 64-byte
signature. A record that is not exactly the following is refused
(`account_device_invalid`):

- version `1`; a 32-byte Ed25519 signing key and a 32-byte X25519 key; `seq`,
  eight bytes, at most 2^63−1; `platform`, one of `macos`, `ios`, `android`,
  `windows`, `linux`; `name`, 1 to 128 bytes of UTF-8 with no control
  character; `inbox_relay`, empty or an address of at most 512 bytes in the
  shape given below; and nothing after it;
- signed by the record's own signing key over `xsime-device-record-v1`, a zero
  byte and the encoding.

`inbox_relay`, when it is not empty, is held to one shape, so that an address
registered here reads the same to every client whatever parses it. That is
narrower than what a URL parser takes:

- `https://` or `wss://`, in lowercase;
- a host: a name of letters, digits and hyphens in labels joined by single
  dots (an IPv4 address is one), at most 253 characters and with no dot at the
  end, or an IPv6 address in brackets without a zone. A name in another
  script is written in its `xn--` form;
- optionally `:` and a port from 1 to 65535;
- optionally a path, then a query: the characters RFC 3986 allows in each,
  with `%` only ahead of two hexadecimal digits.

No user name, no fragment, no backslash and no space.

`seq` only grows:

- A device the account does not have on this site is registered whatever its
  `seq`.
- The sign-in that holds a device replaces its record with one whose `seq` is
  higher. The same `seq` again is accepted for the same encoding only (a call
  repeated; a signature made anew makes no difference) and changes nothing.
- A sign-in that registers a device another sign-in of the account holds takes
  it over, and must show a `seq` above the stored one: a record signed after
  the one that is stored, which a copy of that one cannot be. The earlier
  sign-in ends; the envelopes waiting for the device stay. A device that
  signed in again without having signed out (it lost its tokens) is the case.
  So a client signs a new record, with a higher `seq`, whenever it registers
  under a new sign-in.
- Anything else is `account_device_stale` (409). The answer's `error.seq` is
  the stored `seq` as a decimal string, so a client that lost count signs one
  above it and tries again.

A sign-in keeps the device it registered: a record with another signing key is
`account_device_bound` (409). Another key is another device, and that one signs
in for itself.

A device that was removed does not come back under its old key. A record signed
with it is `account_device_removed` (409), from any sign-in of the account on
this site. The sign-in that asked is as it was, with no device: the client makes
new keys and registers with those, and its user does not sign in again. Only
`devices/remove` puts a device on this list, also when the device is not here
at that moment because its sign-in had ended; signing out, a password change or
running out of time does not. The Center keeps the newest 200 for an account on
a site, by their ids, and deletes them with the account.

A device lasts as long as its sign-in. Its record and every envelope waiting
for it are deleted when:

- it is removed with `devices/remove`, by itself or from another device of the
  account. That ends its sign-in: its tokens are dead at once, also for a call
  of its that is still waiting at the Center. The removed client can tell this
  from any other end: its stream says so (`end`, Notifications), and so does
  the answer to its next refresh (`error.reason`, Clients), until the token it
  shows would have run out;
- its client signs out (`token/revoke`);
- the account's password is changed or reset, the owner signs the account out
  everywhere or disables it, or the account is deleted;
- its sign-in ends in any other way: a used-up refresh token shown again, a client
  taken off the site's list, 90 days without a refresh, more than 20 sessions
  on the account.

From the moment its sign-in ends a device is not listed, cannot be sent to,
and nothing is fetched for it. Its rows are deleted in the same step, except
where a sign-in merely runs out of time: there is no request to hang that on,
so the backend's timer deletes them within a minute.

Limits: a sign-in calls `device` 60 times an hour, calls that are refused
included; an account's devices call `devices/remove` 30 times an hour.

| Code | Status | |
| --- | --- | --- |
| `account_device_invalid` | 400 | The record is not well formed, or its signature does not match |
| `account_device_stale` | 409 | `seq` is not above what the Center has; `error.seq` says what that is |
| `account_device_bound` | 409 | This sign-in already has another device |
| `account_device_removed` | 409 | The account removed this device: register with new keys, in the same sign-in |

### Notifications

`GET /api/account/events` is a stream that a signed-in client holds open to
learn that something waits for it. It carries no content. An envelope, an
object and a device record are always fetched with their own routes, and a
client that was not listening misses nothing: at every connection it is told
where things stand, and it fetches what it lacks.

The answer is `text/event-stream`. Each event is an `event:` line with its
name, one `data:` line of JSON and an empty line:

| Event | Data | |
| --- | --- | --- |
| `ready` | `{"relay": {"waiting": true}, "storage": {"epoch": 1, "cursor": "42"}, "heartbeat": 25}` | First, once: where things stand. `relay` is null for a sign-in with no device, and where the site has no device relay; `storage` is null where the site has no storage. `heartbeat`: seconds between two `ping`s |
| `relay` | `{"waiting": true}` | An envelope arrived for this device: fetch `inbox` |
| `storage` | `{"epoch": 1, "cursor": "43"}` | The account's objects changed, or its storage was emptied: fetch `changes` unless that is where the client already stands (the same `epoch` and the same `cursor`). A device hears of its own writes too |
| `devices` | `{}` | The account's devices changed: one was registered, replaced its record or is gone. Fetch `devices` |
| `ping` | `{}` | Every 25 seconds, so that either end notices a dead connection |
| `end` | `{"reason": "signed_out"}` | Last; the Center then closes. `device_removed`: this device was removed from the account, which ended its sign-in; `signed_out`: the sign-in ended in any other of the ways named under Devices, or by running out; `replaced`: the same sign-in opened another stream; `unavailable`: the site has switched its account service off, and the sign-in is as it was |

A client ignores an event it does not know. After an `end` whose reason it does
not know, and after `unavailable`, it does as after a stream that broke.

- The stream belongs to the sign-in, not to the access token that opened it.
  It stays open across token refreshes and ends when the sign-in does; the
  Center looks at every heartbeat, and at once when a device is removed. An
  access token lasts an hour: closing with it would make every client connect
  anew each hour to learn nothing.
- One stream for one sign-in: a second one ends the first (`replaced`). Then
  another part of the same client has it, and the one that lost it does not
  connect again because of it: two that both did would end each other's for
  ever. It connects when it has a reason of its own, such as its user bringing
  it to the front.
- A notice follows the change within a second. The Center also compares where
  things stand at every heartbeat, so one that was lost is made up for within
  25 seconds.
- After a stream breaks a client connects again, waiting 1 second, then 2, 4
  and so on up to a minute, with some randomness. After `end` with
  `signed_out` or `device_removed` it stays away until its user is signed in
  again.
- A client that cannot hold a stream (a keyboard extension; an application in
  the background) asks `inbox` and `changes` instead when it runs.
- A client reads what it is sent. Under one that has stopped reading, events
  pile up at the Center, which closes the connection at 200 of them.
- `RSSD_EVENTS_MAX_STREAMS` (300) caps the streams open on the whole Center,
  counted apart from the AI relay's answers in progress. Beyond it the answer
  is `account_events_busy` (503): try again in a minute. One sign-in opens at
  most 20 streams a minute.

Proxy configuration for this route: pass `Authorization` through, switch
response buffering off, and allow a read timeout above the heartbeat (60
seconds or more). The answer is never cached.

| Code | Status | |
| --- | --- | --- |
| `account_events_busy` | 503 | The Center is at its limit of open streams |

## The device relay

One account's devices pass sealed envelopes to each other through the Center:
text typed on one device, for another that is not on the same network. The
Center keeps an envelope until its device fetches it and cannot read it. An
envelope is bytes that the sending device sealed for the receiving one; the
Center is told only what it needs to deliver it.

The site proxies these routes to `CENTER/api/rssd/public/v1/sites/SITE/relay/`.
Each is a client's call with its access token, as under Devices, and comes
from a sign-in that has registered its device: `relay_device_required` (409)
otherwise.

| Site route | Center route | |
| --- | --- | --- |
| POST /api/relay/send | send | `to`, `id`, `expiresAt`, `ciphertext`. Stores an envelope for the device `to`. Returns `{id, stored, expiresAt}` |
| GET /api/relay/inbox | inbox | `limit` (20, at most 50), `after`. The envelopes waiting for the calling device, oldest first: `{envelopes, more}` |
| POST /api/relay/ack | ack | `receipts`, at most 200. Deletes those envelopes of the calling device. Returns `{deleted}` |

What `send` takes:

| Field | |
| --- | --- |
| `to` | The `deviceId` of a device the same account has on this site; `relay_recipient_unknown` (404) for any other |
| `id` | The message's own number, the sender's choice: 16 to 64 characters of `A-Z a-z 0-9 - _`. While an envelope with this `id` from this device waits, a repeat stores nothing and answers `stored: false`, whatever else it says |
| `expiresAt` | When the envelope is no longer worth delivering: an ISO 8601 time with its zone. It is brought down to `keepDays` from now, which is also what it is when left out. One that has passed is refused (`relay_invalid_request`) |
| `ciphertext` | The envelope's bytes, as base64url without padding: at least one byte, at most `maxEnvelopeBytes`, or `relay_too_large` (413) |

The sender is the device of the calling sign-in. A client cannot name another.
The answer's `expiresAt` is the time the Center keeps the envelope to.

An envelope in `inbox`:

```json
{"receipt": "1842", "id": "Zm9vYmFyYmF6cXV4MTIzNA", "from": "kzdvvj2umnduyauf35o36k6kw4",
 "sentAt": "2026-12-23T09:41:07.000Z", "expiresAt": "2026-12-30T09:41:07.000Z", "ciphertext": "…"}
```

- `receipt` is what `ack` takes: a string the client hands back as it is.
  `from` is the sending device. `sentAt` is when the Center stored it.
- An answer holds at most `limit` envelopes and about 1 MiB of them; `more`
  says that others wait behind them.
- An envelope stays until it is acknowledged, so asking again returns it
  again. The receiving client drops what it has already seen by the message's
  own number, as its protocol requires.
- `after` takes a `receipt` the client was given, and the answer has only the
  envelopes behind it. It is for a client that leaves some where they are for
  now (its clock is off, its own inbox is full) and still has to reach the
  rest. An envelope that arrives later always has a later receipt. A client
  does not keep `after` for the next time: it starts each round without it, and
  so meets again what it left. Anything but a receipt is `relay_invalid_request`.
- `ack` deletes at once. A receipt that is not the caller's, or is gone, is
  passed over.
- An envelope nobody fetched is not handed out after `expiresAt`, and the
  backend's timer deletes it within a minute.
- The Center may lose what waits: a crash of its database empties every inbox.
  Storing is not delivering, so a sending client keeps a message until the
  receiving device itself has confirmed it, and sends it again when that does
  not come.
- `send` is counted once for one `id`: a repeat while the first waits changes
  nothing. Once the first was acknowledged the Center no longer knows the
  number, and a late repeat is a new envelope, which the receiver drops as
  above. Nothing is kept of a delivered envelope to tell them apart.

Sending needs a membership on this site that entitles to `relay`
(`relay_membership_required`, 403), from any source. On a site whose `gate`
is off every signed-in account may send, and on one that gives a trial an
account's first sending starts it; see Membership, under Accounts. Fetching and acknowledging do not: a
device whose account is no longer a member still receives what was stored for
it, until that expires.

| Setting | Default | |
| --- | --- | --- |
| `maxEnvelopeBytes` | 98304 | The largest envelope, in bytes before base64url; at most 262144 |
| `inboxEnvelopes` | 200 | Envelopes waiting for one device |
| `inboxBytes` | 8388608 | Their bytes together. A `send` that would pass either number is `relay_inbox_full` (409): the receiver has to fetch first |
| `keepDays` | 7 | The longest an envelope waits, 1 to 7 |
| `sendsPerMinute` | 60 | Envelopes stored for one account's sending. A `send` that is refused, or that repeats one, is not among them |
| `sendsPerDay` | 2000 | The same, over the site's day |

One sign-in calls `send`, `inbox` and `ack` at most 120 times a minute each.
Every `send` counts toward that, one that stores nothing too.

`rssd_relay_envelopes` holds a waiting envelope: the site, the account, the two
device ids, the message's number, its size, the two times and the bytes. No
log and no `rssd_audit` row is written for an envelope, and the bytes are
never logged. No backup holds an envelope, waiting or delivered: the table is
unlogged, and `rssd/backup.py` leaves the contents of such tables out. Whoever
dumps the database another way gives that dump the same option
(`rssd/BACKUP.md`). Unlogged is also why Postgres empties the table when it
starts again after a crash.

| Code | Status | |
| --- | --- | --- |
| `service_unavailable` | 403 | Service off, wrong site credential, or no trusted client address |
| `account_token_invalid` | 401 | No access token, or one that is not good: refresh it |
| `relay_invalid_request` | 400 | |
| `relay_device_required` | 409 | This sign-in has registered no device |
| `relay_membership_required` | 403 | Sending needs a membership with `relay` |
| `relay_recipient_unknown` | 404 | `to` is not a device of this account on this site |
| `relay_too_large` | 413 | |
| `relay_inbox_full` | 409 | The receiving device has too much waiting |
| `relay_rate_limited` | 429 | |

## Storage

A client keeps objects at the Center for its account, so that the account's
other devices have them: settings, phrases. An object is bytes the client has
encrypted with a key the Center never sees. The Center stores them, orders
their changes and hands them out; it reads nothing in them.

- An object is found by `collection` and `id`, names of the client's own.
  `collection`: 1 to 64 characters of `a-z 0-9 . _ -`, the first a letter or a
  digit. `id`: 1 to 128 characters of `A-Z a-z 0-9 . _ ~ -`. Both are stored as
  they are, so a client that wants them unreadable uses names that say nothing.
- An object has a `version`: 1 when it is first written, one more with every
  write that is accepted. A write says which version it was made from (`base`;
  0 for an object that is not there) and is accepted only while that is still
  the current one. Its bytes then have version `base + 1`: the client knows
  that number before it sends them and can bind them to it.
- Deleting leaves a tombstone: the next version, no bytes. It is kept 90 days,
  so that a device which was away learns of the deletion instead of bringing
  the object back. Writing over a tombstone takes its version as `base`.
- Every accepted write is the account's next change. A `cursor` is a place in
  their order. It is a string that only the Center reads: a client keeps it and
  hands it back as it is, and two that are equal are the same place. What a
  client has seen up to is the cursor of its last `changes`, or of a `reset` it
  made. The one in `status` and on the stream says where the account stands.
- The account's storage on a site has an `epoch`, 1 at first. `reset` empties
  it and moves the epoch on. A client keeps the epoch with its cursor. When the
  Center names another, what the client knew of the server is void, and so are
  the keys it wrote with: the objects it holds are still its own and are not
  to be taken for deleted.

The site proxies these routes to `CENTER/api/rssd/public/v1/sites/SITE/storage/`.
Each is a client's call with its access token. Pages do not call them yet.

| Site route | Center route | |
| --- | --- | --- |
| GET /api/storage/status | status | `{epoch, cursor, objects, bytes, writable, deleteAt, limits}` |
| GET /api/storage/changes | changes | `after` (`0`), `limit` (100, at most 200), `collection`, `epoch`. What changed after that cursor, oldest change first: `{epoch, cursor, more, changes}` |
| POST /api/storage/write | write | `epoch`, `writes` (1 to 100). Returns `{epoch, results}` |
| POST /api/storage/reset | reset | `epoch`. Deletes everything the account has stored here. Returns `{epoch, cursor}` |

`status`: `objects` and `bytes` count the objects that are not deleted and
their bytes. `writable` says whether the account may write now. `deleteAt` is
null, or the time after which what is stored will be deleted (see below).
`limits` is `{objects, bytes, objectBytes}`, the site's settings.

An object in `changes`:

```json
{"collection": "phrases", "id": "p-7f3a", "version": 4, "deleted": false,
 "ciphertext": "…", "updatedAt": "2026-12-23T09:41:07.000Z"}
```

- A tombstone has `deleted: true` and `ciphertext: null`.
- `after`: the `cursor` of the last answer; `0` lists everything, tombstones
  included. An object changed several times since appears once, as it is now.
- An answer holds at most `limit` objects and about 2 MiB of them. `more` says
  that there is more: ask again with the answer's `cursor`. When `more` is
  false the cursor is where the account stands.
- A client gets its own writes as well. It knows them by their `version` and
  their bytes.
- `collection` narrows the answer to one collection. A client that asks by
  collection keeps one cursor for each.
- `epoch` is the one the client keeps with its cursor, and it sends the two
  together. If the Center's is another the answer is `storage_epoch_changed`
  (409) with `error.epoch`.
- A list from `0`, read to its end, has everything there is. An object that the
  client holds unchanged since its last sync and that such a list does not have
  was deleted, and its tombstone is gone. The client compares after every such
  list, also when `0` is the cursor it was given while the account had nothing.
  It goes by content: an object that is written again once its tombstone is
  gone begins at version 1, so a version the client knows may be of other
  bytes. A list it broke off begins again at `0`, unless it still knows what
  the first part had.
- A cursor older than a tombstone that has been cleared away is
  `storage_cursor_expired` (410): the client may have missed deletions, and
  asks again from `0`. This may also happen in the middle of a list. The answer
  has `error.epoch` as well. Where that is not the client's epoch, the storage
  was emptied, and nothing is to be taken for deleted.
- A client that was away reads `changes` to the end before it writes. A
  version it remembers may be of other bytes by now (as above), and its write
  would then replace what it has never seen.

`write` takes `epoch`, which must be the Center's (`storage_epoch_changed`
otherwise), and a list. Each entry is `{collection, id, base, ciphertext}` to
write an object or `{collection, id, base, deleted: true}` to delete one. The
entries are taken in order, each on its own: one that is refused does not hold
back the others. `results` has one entry for each, in the same order:

```json
{"collection": "phrases", "id": "p-7f3a", "version": 5}
{"collection": "phrases", "id": "p-9c21", "error": "storage_conflict",
 "current": {"version": 3, "deleted": false, "ciphertext": "…", "updatedAt": "…"}}
```

| `error` in a result | |
| --- | --- |
| `storage_conflict` | `base` is not the current version. `current` is the object as it is now (`{version: 0, deleted: false, ciphertext: null, updatedAt: null}` when there is none): the client merges and writes again from that version. `current` is left out where the answer would carry more than about 2 MiB of such objects. The first always has it, and the others come with `changes` |
| `storage_too_large` | The bytes pass `maxObjectBytes` |
| `storage_full` | The account would pass `maxObjects` or `maxBytes`. Deleting is never refused for this |
| `storage_invalid` | The entry is not well formed |

`ciphertext` is base64url without padding and at least one byte. A request
body is at most 4 MiB, so a client with much to write sends several requests.

`reset` is for a user who lost the key (every device gone) or wants the server
emptied. Objects and tombstones are deleted, the epoch moves on and old
cursors stop working. The account's other devices learn of it by `storage` on
the stream and by `storage_epoch_changed`; they keep what they hold and wait
for the new key. `epoch` must be the Center's, so two devices do not reset one
after the other by mistake.

Writing needs a membership on this site that entitles to `sync`
(`storage_membership_required`, 403), from any source. On a site whose `gate`
is off every signed-in account may write, and what it stores is never counted
as a former member's. On one that gives a trial an account's first write
starts it, and `status` says `writable: true` to an account whose write would
start one; see Membership, under Accounts. `status`, `changes` and `reset` do not.
An account that is no longer such a member keeps what it stored for
`keepLapsedDays` from when the Center first sees it so, at a call of its own
or within the hour: it reads as before and writes nothing, and `deleteAt`
names the time. After it the backend's timer empties the account's storage as
`reset` does. An account that is a member again before then loses nothing, and
`deleteAt` is null again.

| Setting | Default | |
| --- | --- | --- |
| `maxObjectBytes` | 262144 | The largest object, in bytes before base64url; at most 2097152 |
| `maxObjects` | 5000 | Objects of one account that are not deleted. An account keeps at most as many tombstones as well: beyond that the oldest go before their 90 days, which costs a device that was away a full fetch and nothing else |
| `maxBytes` | 33554432 | Their bytes together |
| `keepLapsedDays` | 90 | How long what a former member stored is kept; 0 deletes it within the hour |
| `writesPerMinute` | 60 | `write` calls for one account, those that are refused included |

One sign-in asks `status` and `changes` at most 120 times a minute together.
An account calls `reset` five times an hour, refused calls included.

`rssd_storage_accounts` holds, for an account on a site, its epoch, its change
number, its totals and since when it may no longer write.
`rssd_storage_objects` holds an object: the site, the account, the two names,
the version, the change number, the size, the time and the bytes. Nothing of
an object is logged. `rssd_audit` records a `reset` (`storage.reset`, with the
account and how many objects and bytes went) and the timer's emptying of a
former member's storage (`storage.lapsed`). A deleted object is still in the
encrypted backups for up to eight weeks (`rssd/backup.py`).

| Code | Status | |
| --- | --- | --- |
| `service_unavailable` | 403 | Service off, wrong site credential, or no trusted client address |
| `account_token_invalid` | 401 | No access token, or one that is not good: refresh it |
| `storage_invalid_request` | 400 | |
| `storage_membership_required` | 403 | Writing needs a membership with `sync` |
| `storage_epoch_changed` | 409 | The account's storage was emptied since; `error.epoch` is the epoch now |
| `storage_cursor_expired` | 410 | Ask again from 0; `error.epoch` is the epoch now |
| `storage_rate_limited` | 429 | |

## How long records are kept

The site services put on record what outlives the account it is about:

- in `rssd_audit`, the `account.*`, `storage.*` and `compliance.*` rows: what was
  done with an account or read of its records, when, and by whom;
- in `rssd_ai_usage`, how much a caller asked of the AI relay on a day;
- for a site that keeps compliance records, `rssd_ai_refusals` and `rssd_ai_calls`.

None of them holds an account's e-mail address. Only the refusals hold what
somebody wrote, and only with compliance records is there a network address.

One period holds for all of them and for all of an organization's sites. The owner
sets it, `POST /site-services/records` with `days`, 30 to 3650, and at least 183
while a site keeps compliance records. Until then, and
after `days: null`, nothing is deleted, except that refusals and calls left from
a site that kept them go after 190 days. The owner's page fills in 190, a little
over six months, and the owner saves that or another number. The answer, and `records` in
`GET /site-services`, is `{days, suggested, least, audit, usage, refusals, calls, counted}`: the
period or null, the number filled in, the fewest days that may be set now, for each
of the four its `count` and its `oldest`, and the number at which counting the last two stops.

What is older than the period is deleted by the backend's timer: within a
minute of a change to the period, and then once an hour. A usage count goes by
its day, the site's own calendar day. What is deleted is still in the encrypted
backups for up to eight weeks (`rssd/backup.py`). Every other row of
`rssd_audit` is about editorial work and stays.

What the other kinds of data are kept for is said where they are described:
conversations 127 days (What is stored, under The AI relay), review copies 30 days
(Compliance records), a waiting envelope
at most seven days, a former member's objects for `keepLapsedDays`.

A site that states these times in its notice states the period set here.

## A site on this machine

`rssd/local-site/serve.cjs` is a site for developing a client application
without a Center. It serves the routes above that a client or a page calls,
under the same paths (`/api/account/*`, `/api/relay/*`, `/api/storage/*`,
`/api/ai/*`, and for the AI also the two paths ready-made clients expect,
`/api/ai/v1/chat/completions` and `/api/ai/v1/messages`), and what answers them is the Center's own code: the modules of
this folder, over a Postgres that lives in the process. Nothing leaves the
machine and nothing is kept: each start is an empty Center with one site, its
services on, and a model that only says back what it was asked. The site has
`keepSignedIn` on and keeps compliance records.

```bash
npm ci --prefix rssd/local-site
node rssd/local-site/serve.cjs --client xsime=xsime://sign-in
```

It needs Node 20 or later and this repository's files, not the Center's
install. It listens on `http://127.0.0.1:8792` (`--port`). `--client` names an
application and its redirect URIs, and may be repeated.

The model refuses a question for its content when it is told to, the way a real
service does: a question with `#refuse-input` in it is turned down before any
answer, and one with `#refuse-output` is stopped after the first words.

Where it differs from a site on the internet:

- It speaks plain HTTP, on loopback only. A browser keeps no `Secure` cookie
  from such an address, so a page's two cookies go out without `Secure` and
  without the `__Host-` in their names. A client sends no cookie and sees no
  difference.
- `/account/authorize/` is a plain page that stands in for the site's own:
  enough to register, to sign in and to let a client in. Like the site's, it
  sends whoever has just signed in there straight back to the client.
- Every caller has the machine's own address, so what is counted by network
  address is reached sooner: registrations, for one.
- A sign-in with an outside platform is not set up, and no mail is sent.
- Its database has one connection, so calls are answered one after another:
  it is not the place to measure speed.

The owner's part is played with the routes under `/local`, which only this
stand-in has. Each is the call the Center's own page makes:

| Route | Body | |
| --- | --- | --- |
| GET /local | | What is set up: the clients, each service's settings, the clock, the routes |
| POST /local/membership | `email`, `until` | Makes the account a member until that time. `until: null` ends the membership |
| POST /local/status | `email`, `status` | `disabled` shuts the account and signs it out everywhere; `active` opens it again |
| POST /local/sign-out | `email` | Signs the account out everywhere |
| POST /local/settings | `relay`, `storage`, `ai`, `membership`, `compliance` | Each one given is saved as the owner saves that service, such as `{"relay": {"settings": {"inboxEnvelopes": 2}}}`. `membership` is what a membership is here, such as `{"trialDays": 14}` or `{"gate": false}` (Membership, under Accounts), and `compliance` is `true` or `false`. Returns the settings of the three, `membership` and the switch |
| GET /local/records | | What the AI relay has on record, words included, the newest 50 of each kind with the newest first: `conversations` (kept to improve the AI), `reviews`, `refusals` and `calls` |
| POST /local/clock | `advance` | Seconds. The Center's clock runs that much further ahead, and its timers run at once: tokens, memberships, envelopes and tombstones age by it |
| POST /local/counts/clear | | Forgets every count: the rate limits and the AI allowances |

`rssd/local-site/serve.test.cjs` calls it the way a page and a client do, and
is the shortest example of each call.
