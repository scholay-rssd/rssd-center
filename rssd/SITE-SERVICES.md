# Site services

A site may ask the Center for more than its works. The guestbook was the first
such service and keeps its own tables (`GUESTBOOK.md`). The services added here
share one registration per site: the AI relay and accounts. Per-user storage
follows. The design is `docs/app-sites.md` in the rssd repository.

Three rules hold for every service:

1. Visitors and clients only talk to the site's own domain. The site's reverse
   proxy forwards a fixed set of `/api/` routes to the Center.
2. Only that proxy holds the site's credential. It sets (overwrites, never passes
   through a visitor's value) `X-RSSD-Site-Token` and `X-RSSD-Client-IP`. The
   Center stores the credential's hash. No Center credential and no model key
   enters a page, a client or a public file.
3. A service is one module under `rssd/` with `rssd_` tables in `schema.sql`.

## Registering a site

All owner routes extend `/api/rssd/v1` and need owner access.

| Route | Contract |
| --- | --- |
| GET /site-services | The organization's AI upstream and, per registered site, `home`, `timezone` and its AI service. No credential or token is ever returned here |
| POST /site-services/:siteId/access | `home` (the site's HTTPS origin), `timezone`. Creating a site returns `token`, its proxy credential, once. `rotate: true` replaces the credential and returns the new one; visitors' cookies stay valid |
| POST /site-services/upstream | `baseUrl` of the one OpenAI-compatible upstream, and `ownKeyEndpoints`, the HTTPS endpoints a visitor's own key may be sent to |
| POST /site-services/:siteId/ai | `workspaceId`, `enabled`, `settings`, `upstreamToken`. Omitted fields keep their stored values. The token is stored encrypted and never read back |
| GET /site-services/:siteId/ai/usage | `days` (30). Requests and tokens by day, model, `callerKind` (`visitor`, `account` or `platform:ID`; `signedIn` is still given), own key or not |
| POST /site-services/:siteId/account | `workspaceId`, `enabled`, `settings` (`pool`, `registration`, `clients`, `emailCodes`, `mailName`, `identities`), `identitySecrets`. Omitted fields keep their stored values. A site keeps the pool it started with. A platform's client secret is stored encrypted and never read back: the answer says only `hasIdentitySecret` |
| GET /site-accounts | `mail` (whether the Center can send mail), pools with their account counts and sites, the 20 latest registrations, `memberships` (who holds one on which site; at most 500 are listed, and `membershipCount` says how many there are) and each registered site's account service |
| GET /site-accounts/search | `email`, or `platform` and `name` (the user's name or number on that platform) for an account that has no address. The organization's accounts that match, each with its `identities`, its `memberships` (one per site, those that have run out included; `live` says which have not) and its count of live sessions |
| POST /site-accounts/:id/status | `status`: `active` or `disabled`. Disabling ends the account's sessions |
| POST /site-accounts/:id/revoke | Ends the account's sessions |
| POST /site-accounts/:id/reset-code | Returns a password reset `code`, once, valid for 24 hours. A new code replaces every earlier one |
| POST /site-accounts/:id/membership | `siteId`, and `until`, `note`, `plan`. Grants the account a membership on that site, or changes the one it holds there; see Membership, under Accounts. `until`: an ISO 8601 time with its zone, still ahead, or `null` for one that does not run out. A grant must give it; left out of a change, it stays. `note`: the owner's own line, at most 200 characters, `null` to clear it; left out, it stays. It is never given to the site. `plan`: `member` when left out. Returns `{id, siteId, plan, until, note, grantedAt, updatedAt, live}` |
| POST /site-accounts/:id/membership/end | `siteId`. Ends the account's membership on that site at once and removes its record; `rssd_audit` keeps what it was. Returns `{id, siteId, ended}`, with `ended` false when there was none |

A site ID is lowercase letters, digits and hyphens. A site belongs to the
organization that registered it.

## The AI relay

The site proxies these routes to `CENTER/api/rssd/public/v1/sites/SITE/ai/`; a site proxies `messages` only when a client of its uses that format:

| Site route | Center route | |
| --- | --- | --- |
| GET /api/ai/session | session | Issues the visitor cookie when there is none. Returns `csrf`, `signedIn`, `day`, `limit`, `remaining`, `windows`, `ownKey` (see Allowances). The site's models are not named |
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
| `models`, `defaultModel` | required | A paid request asking for any other model gets the default. Callers are never told these names, so a client can send a fixed name of its own and leave the choice to the site |
| `visionModel` | none | One of `models`, or null. When set, a paid request with a picture (a message part of type `image_url`, `input_image` or `image`) always uses it, and a request without a picture never does: asking for it by name gets the default. When null, the request's own choice stands |
| `identity` | none | Text of at most 4000 characters, or null. Put first as a system message in every paid request (joined ahead of the caller's own leading system text when that is plain text), so a model asked who it is answers as the site wants instead of naming itself. Never added to own-key requests |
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
| `keepConversations` | true | Whether conversations are kept for callers who agreed to it; see What is stored |
| `keepSignedIn` | false | Set it only where the site's sign-in and registration pages let nobody in without agreeing to the notice. Every signed-in caller's conversations are then kept, with no mark from the app; the row's notice version reads `sign-in` |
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

### What is stored

`rssd_ai_usage` holds counts by site, day, caller (hashed), kind of caller, model:
requests and, when the upstream reports them, input and output tokens.

Questions and answers are kept only for a caller who agreed to it, and never logged. The caller's
app says so with each request: `conversation_consent`, a field of the request body holding the
version of the notice the user agreed to (1 to 64 printable ASCII characters, the app's own
naming). The field is read by the Center and never passed to the upstream. A request without it
keeps nothing, and so does every request of a site whose `keepConversations` is false.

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
  that site is deleted, the model is asked nothing, no allowance is used, and the answer is
  `{"conversations":"deleted"}`. The app sends it once when its user unticks the agreement and
  then stops sending the field.
- A signed-in user of a site with `keepSignedIn` takes the agreement back by asking the owner, who deletes
  what was kept of that account: `POST /site-services/SITE/ai/conversations/forget {"accountId":"…"}`.
- Only the owner reads the rows: `GET /site-services/SITE/ai/conversations?limit=50&before=ID`,
  newest first. No other role of the organization and no site can.

A site that keeps conversations says so in its notice to users, with what is kept, for how long
and who the conversation is sent to (the rssd repository's `docs/privacy-notice-template.md`).

### Errors

Refusals use the OpenAI error shape, `{"error": {"code", "message"}}`.

| Code | Status | |
| --- | --- | --- |
| `service_unavailable` | 403 | Service off, wrong site credential, or no trusted client address |
| `ai_session_required` | 403 | Not from the site's pages; fetch `session` again |
| `ai_sign_in_required` | 403 | Anonymous use is closed |
| `ai_invalid_request`, `ai_request_rejected` | 400 | Malformed, or refused by the model. On a paid request the model's own words are not passed on: they may name it |
| `ai_request_too_large` | 413 | |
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
| GET /api/account/session | session | Issues the visitor cookie when there is none. Returns `csrf`, `signedIn`, `account` (`{email, identities, membership}` or null; `email` is null for an account that has none yet, and `membership` is null for one that is not a member of this site: see Membership), `registration`, `emailCodes`, `providers` (the platforms a visitor may sign in with here, such as `["linuxdo"]`) |
| POST /api/account/email-code | email-code | `email`, `purpose` (`register` or `reset`). Mails a code; see Codes by mail |
| POST /api/account/register | register | `email`, `password`, and `code` when `emailCodes` is on. Creates the account and signs it in |
| POST /api/account/sign-in | sign-in | `email`, `password` |
| POST /api/account/sign-out | sign-out | Ends this browser's session |
| POST /api/account/password | password | `current`, `password`. Ends every session of the account and starts a new one here |
| GET /api/account/oauth/PLATFORM/start | oauth/PLATFORM/start | Opened by the browser itself. `return`: a path of this site to come back to. Answers 302 to the platform; see Sign-in with a platform |
| GET /api/account/oauth/PLATFORM/callback | oauth/PLATFORM/callback | Where the platform sends the browser back. Answers 302 to the site |
| POST /api/account/credentials | credentials | `email`, `password`, and `code` when `emailCodes` is on. An account that has no address adds one, with a password |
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
client token, and the owner's disabling, enabling, ending of sessions,
creation of a reset code, and granting, changing and ending of a membership
(with the site, the plan and when it runs out; never the owner's note).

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
| `account_rate_limited` | 429 | |

Tables: `rssd_account_pools`, `rssd_accounts`, `rssd_account_sessions`,
`rssd_account_codes`, `rssd_account_email_codes`, `rssd_account_identities`,
`rssd_account_memberships`.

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
   which holds the `state` and the return path, signed with the site's secret.
   Nothing is stored.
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
  and client sign-in with their used-up tokens, its links to platforms, its memberships, its reset and sign-in codes,
  any code mailed to its address, and the conversations the AI relay kept of it
  on every site of the pool. The address can then register again, as a new
  account.
- What stays: `rssd_audit` records `account.delete` with the account's id, as it
  records everything else, and `rssd_ai_usage` keeps its counts under
  `account:ID`. Neither holds the address; the id names nobody once the row is
  gone.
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

The owner may hand an account a membership on one site: a plan, the time it
runs out, and what it entitles to there. The site's pages and clients read it,
and the Center's own services act on it.

- Only the owner grants one, by hand, in the Center's settings or with the two
  owner routes named below. The Center takes no payment, and no route lets a
  visitor, a page or a client get, extend or upgrade a membership. So a site
  may tell a visitor whether they are a member and what that gives. It must
  not offer one for sale, a trial or an upgrade: nothing here would honor it.
- A membership is one site's. Sites of one pool share the account and not the
  membership: the same person signed in at another site of the pool is not a
  member there unless the owner grants that too.
- An account with no address can hold one. The owner finds it by its name or
  number on its platform.
- One that has run out gives nothing from that moment: `membership` is null
  and the allowance is the ordinary one. Its record stays for the owner to
  see until it is ended or granted anew.
- Deleting the account deletes its memberships. An account made afterwards,
  even with the same address, is not a member. Disabling an account leaves
  its membership as it is.

`account` in `GET /api/account/session`, in both answers of
`POST /api/account/token` and in `GET /api/account/me` (whose answer is
`{account, client: {id}}`) carries `membership`, for the site the request
came through. It is `null`, or:

```json
{"plan": "member", "until": "2027-06-30T15:59:59.000Z", "entitlements": ["ai"]}
```

| Field | |
| --- | --- |
| `plan` | `member`, the only plan |
| `until` | When it runs out: ISO 8601 in UTC, always written as above (`YYYY-MM-DDTHH:MM:SS.sssZ`), or `null` for one that does not |
| `entitlements` | What the plan gives on this site. `ai`: the member allowances at the AI relay (`dailyMember`, or the member periods where the site has set them; see Allowances). More will follow (`relay`, `sync`), and a plan's list may grow without anyone being granted again |

A page or a client acts on the entitlements it knows, ignores the others and
reads nothing into `plan`. It learns of a change at its next `session`, `me`
or token refresh; the AI relay applies one to the next request. The other
answers that name an account (`register`, `sign-in`, `password`,
`credentials`, `authorize/check`) are unchanged and say nothing of a
membership.

The owner grants, changes and ends one in the Center's settings, or with
`POST /site-accounts/:id/membership` and
`POST /site-accounts/:id/membership/end` (Registering a site says what they
take). `siteId` is always given: it must be a site of the organization whose
account service draws on the account's pool, or the answer is
`account_membership_site` (409). A time that has passed is refused; to stop a
membership the owner ends it. A grant to an account whose earlier membership
there has run out starts a new one, with a new `grantedAt`.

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
| 2 | Site page | POST /api/account/authorize/check with `clientId`, `redirectUri`, `codeChallenge`, `codeChallengeMethod`, `state`. Returns `client` (`{id,name}`), `signedIn`, `account`. The page has the visitor sign in if needed and shows who is asking |
| 3 | Site page | When the visitor agrees: POST /api/account/authorize with the same five fields. Returns `callback`, the redirect URI with `code` and `state` added; the page sends the browser there |
| 4 | Client | Checks `state`, then POST /api/account/token with `grantType: "authorization_code"`, `code`, `codeVerifier`, `clientId`, `redirectUri` and optionally `deviceName`. Returns `tokenType` (`Bearer`), `accessToken`, `expiresIn` (seconds), `refreshToken`, `account` |
| 5 | Client | Calls `/api/ai/session`, `/api/ai/chat` and `GET /api/account/me` with `Authorization: Bearer ACCESS`. `me` returns `{account, client: {id}}`: the account as it is now, and the client the token was issued to |
| 6 | Client | Before the access token ends, or on `account_token_invalid`: POST /api/account/token with `grantType: "refresh_token"`, `refreshToken`, `clientId`. Returns the same shape with new tokens |
| 7 | Client | To sign out: POST /api/account/token/revoke with `refreshToken` |

`account` in steps 4, 5 and 6 is what `GET /api/account/session` gives the
site's page, `{email, identities, membership}`:

| Field | |
| --- | --- |
| `email` | The account's address, or `null` for an account that has none yet |
| `identities` | The platforms the account is linked to, each `{platform, label}`, such as `[{"platform": "linuxdo", "label": "neo"}]`. `label` is the person's name on the platform as of their last sign-in with it, or their number there where the platform gives no name. Empty for an account with none. An account with no address is named by these |
| `membership` | What the account holds on this site, or `null`; see Membership |

Steps 2 and 3 are page calls: visitor cookie, `Origin` and `X-RSSD-CSRF` as for
the other account routes, and step 3 needs a signed-in visitor. Steps 4 to 7
carry no cookie, `Origin` or CSRF value, and the AI relay issues no visitor
cookie to a client.

- A code lasts 5 minutes. It works only on the site that issued it, with the
  client, redirect URI and verifier it was issued for, and the first attempt
  to trade it at a site of its pool spends it, right or wrong.
- An access token lasts one hour, or until the next refresh if that comes
  first. A refresh token lasts 90 days from its last use. A refresh replaces
  both tokens: keep the new pair, the old pair is dead at once, so a client
  refreshes in one place and not while a request of its own is under way.
- The Center remembers every refresh token a sign-in has used up
  (`rssd_account_spent_tokens`, hashes). If one of them is presented again,
  it was copied or replayed, so that client's sign-in ends and `rssd_audit`
  records `account.client-token-replayed`. A client that loses the answer to a
  refresh therefore has to sign its user in again.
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

| Code | Status | |
| --- | --- | --- |
| `account_client_unknown` | 400 | The client or its redirect URI is not in the site's list |
| `account_grant_invalid` | 400 | The code or refresh token is not good: start the sign-in again |
| `account_token_invalid` | 401 | No access token, or one that is not good: refresh it |
