-- Additive RSSD v1 schema. Existing Postiz tables and publications are untouched.
CREATE TABLE IF NOT EXISTS rssd_device_authorizations (
 id TEXT PRIMARY KEY,"deviceHash" TEXT NOT NULL UNIQUE,"userCode" TEXT NOT NULL UNIQUE,
 details JSONB NOT NULL,state TEXT NOT NULL DEFAULT 'pending',"expiresAt" TIMESTAMPTZ(3) NOT NULL,
 "orgId" TEXT,"userId" TEXT,"workspaceIds" JSONB,"codeHash" TEXT UNIQUE,"nextPollAt" TIMESTAMPTZ(3)
);
CREATE INDEX IF NOT EXISTS rssd_device_authorizations_expiry ON rssd_device_authorizations ("expiresAt");
CREATE TABLE IF NOT EXISTS rssd_guestbooks (
 "siteId" TEXT PRIMARY KEY,"orgId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,
 config JSONB NOT NULL,"sealedSecret" TEXT NOT NULL,"proxyTokenHash" TEXT NOT NULL,
 enabled BOOLEAN NOT NULL DEFAULT false,"sourceHash" TEXT,"legacySource" JSONB,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS rssd_guestbook_messages (
 "siteId" TEXT NOT NULL,id TEXT NOT NULL,visitor TEXT NOT NULL,day TEXT NOT NULL,"requestKey" TEXT NOT NULL,
 payload JSONB NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')),
 created BIGINT NOT NULL,reviewed BIGINT,reviewer TEXT,
 PRIMARY KEY ("siteId",id),UNIQUE ("siteId",visitor,"requestKey")
);
CREATE INDEX IF NOT EXISTS rssd_guestbook_quota ON rssd_guestbook_messages ("siteId",visitor,day);
CREATE TABLE IF NOT EXISTS rssd_guestbook_guard (
 "siteId" TEXT NOT NULL,key TEXT NOT NULL,count INTEGER NOT NULL,expires BIGINT NOT NULL,PRIMARY KEY ("siteId",key)
);
CREATE TABLE IF NOT EXISTS rssd_migrations (
 "orgId" TEXT NOT NULL, "siteId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL,
 state TEXT NOT NULL, manifest JSONB NOT NULL, ancillary JSONB NOT NULL, report JSONB NOT NULL DEFAULT '{}',
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId","siteId")
);
ALTER TABLE rssd_migrations ADD COLUMN IF NOT EXISTS "importGeneration" TEXT;
ALTER TABLE rssd_migrations ADD COLUMN IF NOT EXISTS "importLeaseUntil" TIMESTAMPTZ(3);
CREATE TABLE IF NOT EXISTS rssd_legacy_documents (
 "orgId" TEXT NOT NULL,"siteId" TEXT NOT NULL,"documentId" TEXT NOT NULL,"workId" TEXT NOT NULL,
 locale TEXT NOT NULL,"sourceHash" TEXT NOT NULL,source JSONB NOT NULL,"deletedAt" TIMESTAMPTZ(3),
 PRIMARY KEY ("orgId","siteId","documentId")
);
CREATE INDEX IF NOT EXISTS rssd_legacy_request_keys ON rssd_legacy_documents USING GIN ((source->'requests') jsonb_path_ops);
CREATE INDEX IF NOT EXISTS rssd_legacy_draft_keys ON rssd_legacy_documents USING GIN ((source->'drafts') jsonb_path_ops);
CREATE INDEX IF NOT EXISTS rssd_legacy_documents_work_locale ON rssd_legacy_documents ("orgId","workId",locale,"siteId");
CREATE TABLE IF NOT EXISTS rssd_media (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, "workspaceId" TEXT NOT NULL, name TEXT NOT NULL,
  manifest JSONB NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("orgId", id)
);
CREATE TABLE IF NOT EXISTS rssd_workspaces (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  payload JSONB NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", id)
);
CREATE TABLE IF NOT EXISTS rssd_workers (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, "tokenHash" TEXT NOT NULL UNIQUE,
  "workspaceIds" JSONB NOT NULL, state TEXT NOT NULL DEFAULT 'idle', details JSONB NOT NULL DEFAULT '{}',
  "revokedAt" TIMESTAMPTZ(3), "heartbeatAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", id)
);
-- A device's scope is either every workspace of the organization, including ones created later, or the
-- listed workspaceIds. updatedAt fences concurrent permission edits.
ALTER TABLE rssd_workers ADD COLUMN IF NOT EXISTS "allWorkspaces" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE rssd_workers ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
-- What the device runs, as it last said (kind, version, app version, platform, reportedAt). Shown, never trusted.
ALTER TABLE rssd_workers ADD COLUMN IF NOT EXISTS client JSONB;
CREATE TABLE IF NOT EXISTS rssd_demands (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "sectionId" TEXT NOT NULL,
  kind TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0, "workerId" TEXT, "claimToken" TEXT, payload JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", id)
);
CREATE INDEX IF NOT EXISTS rssd_demands_queue ON rssd_demands ("orgId", state, priority DESC, "createdAt");
CREATE INDEX IF NOT EXISTS rssd_demands_updated ON rssd_demands ("orgId", "workspaceId", "updatedAt");
CREATE UNIQUE INDEX IF NOT EXISTS rssd_demands_open_translate_work ON rssd_demands ("orgId", (payload->'source'->>'workId'))
 WHERE kind='translate' AND state IN ('queued','claimed','blocked');
CREATE TABLE IF NOT EXISTS rssd_works (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, "workspaceId" TEXT NOT NULL, "sectionId" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", id)
);
CREATE TABLE IF NOT EXISTS rssd_editions (
  "orgId" TEXT NOT NULL, "workId" TEXT NOT NULL, locale TEXT NOT NULL, revision INTEGER NOT NULL,
  payload JSONB NOT NULL, hash TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", "workId", locale, revision)
);
CREATE TABLE IF NOT EXISTS rssd_renditions (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, "workspaceId" TEXT NOT NULL,
  "workId" TEXT NOT NULL, locale TEXT NOT NULL, revision INTEGER NOT NULL, variant TEXT NOT NULL,
  summary JSONB NOT NULL, payload JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("orgId",id),
  FOREIGN KEY ("orgId","workId",locale,revision) REFERENCES rssd_editions ("orgId","workId",locale,revision)
);
CREATE INDEX IF NOT EXISTS rssd_renditions_workspace ON rssd_renditions ("orgId","workspaceId",locale,id);
CREATE INDEX IF NOT EXISTS rssd_renditions_work ON rssd_renditions ("orgId","workspaceId",locale,"workId",id);
CREATE TABLE IF NOT EXISTS rssd_rendition_media (
  "orgId" TEXT NOT NULL, "renditionId" TEXT NOT NULL, "mediaId" TEXT NOT NULL,
  PRIMARY KEY ("orgId","renditionId","mediaId"),
  FOREIGN KEY ("orgId","renditionId") REFERENCES rssd_renditions ("orgId",id),
  FOREIGN KEY ("orgId","mediaId") REFERENCES rssd_media ("orgId",id)
);
CREATE INDEX IF NOT EXISTS rssd_rendition_media_asset ON rssd_rendition_media ("orgId","mediaId");
CREATE TABLE IF NOT EXISTS rssd_submissions (
  "orgId" TEXT NOT NULL, "requestId" TEXT NOT NULL, "payloadHash" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL, "workId" TEXT NOT NULL, result JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", "requestId")
);
CREATE TABLE IF NOT EXISTS rssd_destinations (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  "workspaceIds" JSONB NOT NULL, config JSONB NOT NULL, enabled BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", id)
);
CREATE TABLE IF NOT EXISTS rssd_publications (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, "workId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL,
  locale TEXT NOT NULL, revision INTEGER NOT NULL, "destinationId" TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued', payload JSONB NOT NULL, receipt JSONB NOT NULL DEFAULT '{}',
  error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", id),
  UNIQUE ("orgId", "workId", locale, revision, "destinationId")
);
CREATE INDEX IF NOT EXISTS rssd_publications_queue ON rssd_publications ("orgId", state, "createdAt");
ALTER TABLE rssd_publications ADD COLUMN IF NOT EXISTS "leaseToken" TEXT;
ALTER TABLE rssd_publications ADD COLUMN IF NOT EXISTS "leaseUntil" TIMESTAMPTZ(3);
ALTER TABLE rssd_publications ADD COLUMN IF NOT EXISTS "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE TABLE IF NOT EXISTS rssd_audit (
  "orgId" TEXT NOT NULL, id TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, payload JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("orgId", id)
);
-- Finds the device that first saved a work (see RssdEditorial.firstMachine).
CREATE INDEX IF NOT EXISTS rssd_audit_work_saves ON rssd_audit ("orgId", (payload->>'workId'), "createdAt") WHERE action IN ('work.submit','work.save');
CREATE TABLE IF NOT EXISTS rssd_editorial_requests (
 "orgId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"requestKey" TEXT NOT NULL,
 intent TEXT NOT NULL,"payloadHash" TEXT NOT NULL,"workId" TEXT NOT NULL,locale TEXT NOT NULL,
 "destinationId" TEXT NOT NULL,"publicationId" TEXT,receipt JSONB NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","workspaceId","requestKey")
);
CREATE TABLE IF NOT EXISTS rssd_editorial_archives (
 "orgId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,id TEXT NOT NULL,"workId" TEXT NOT NULL,
 locale TEXT NOT NULL,revision INTEGER NOT NULL,payload BYTEA NOT NULL,sha256 TEXT NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","workspaceId",id)
);
CREATE TABLE IF NOT EXISTS rssd_staged_drafts (
 "orgId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"workId" TEXT NOT NULL,locale TEXT NOT NULL,
 "articleId" TEXT NOT NULL,"baseRevision" INTEGER NOT NULL,"baseHash" TEXT NOT NULL,
 "baseSourceHash" TEXT NOT NULL,"basePublishedVersion" INTEGER,"overlayRevision" INTEGER NOT NULL,
 data JSONB NOT NULL,"requestKey" TEXT NOT NULL,"requestHash" TEXT NOT NULL,receipt JSONB NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","workspaceId","workId",locale,"overlayRevision"),
 UNIQUE ("orgId","workspaceId","requestKey")
);
CREATE TABLE IF NOT EXISTS rssd_staged_draft_promotions (
 "orgId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"workId" TEXT NOT NULL,locale TEXT NOT NULL,
 "articleId" TEXT NOT NULL,"overlayRevision" INTEGER NOT NULL,"baseRevision" INTEGER NOT NULL,
 "baseHash" TEXT NOT NULL,"canonicalRevision" INTEGER NOT NULL,"canonicalHash" TEXT NOT NULL,"requestId" TEXT NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","workspaceId","workId",locale,"overlayRevision"),
 UNIQUE ("orgId","requestId")
);
ALTER TABLE rssd_staged_draft_promotions ADD COLUMN IF NOT EXISTS "canonicalHash" TEXT;
CREATE TABLE IF NOT EXISTS rssd_editorial_states (
 "orgId" TEXT NOT NULL,"workId" TEXT NOT NULL,locale TEXT NOT NULL,visibility TEXT NOT NULL,
 "previousVisibility" TEXT,"previousPublishedVersion" INTEGER,generation INTEGER NOT NULL DEFAULT 0,"operationSequence" INTEGER NOT NULL DEFAULT 0,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","workId",locale)
);
ALTER TABLE rssd_editorial_states ADD COLUMN IF NOT EXISTS "previousPublishedVersion" INTEGER;
ALTER TABLE rssd_editorial_states ADD COLUMN IF NOT EXISTS generation INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS rssd_editorial_actions (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"requestKey" TEXT NOT NULL,
 "payloadHash" TEXT NOT NULL,"workId" TEXT NOT NULL,locale TEXT NOT NULL,"destinationId" TEXT NOT NULL,
 action TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',payload JSONB NOT NULL,receipt JSONB NOT NULL DEFAULT '{}',
 packet JSONB,error TEXT,attempts INTEGER NOT NULL DEFAULT 0,"leaseToken" TEXT,"leaseUntil" TIMESTAMPTZ(3),
 "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId",id),UNIQUE ("orgId","workspaceId","requestKey")
);

-- Coordination is additive. Original Postiz publishing tables remain authoritative.
CREATE TABLE IF NOT EXISTS rssd_goals (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"sectionId" TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1,payload JSONB NOT NULL,status JSONB NOT NULL DEFAULT '{}',
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId",id)
);
CREATE TABLE IF NOT EXISTS rssd_coordination_requests (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,result JSONB NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",id)
);
CREATE TABLE IF NOT EXISTS rssd_worker_grants (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,"workerId" TEXT NOT NULL,operation TEXT NOT NULL,
 "workspaceIds" JSONB NOT NULL,"destinationIds" JSONB NOT NULL,"grantedBy" TEXT NOT NULL,
 "revokedAt" TIMESTAMPTZ(3),"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId",id)
);
CREATE INDEX IF NOT EXISTS rssd_worker_grants_worker ON rssd_worker_grants ("orgId","workerId");
CREATE TABLE IF NOT EXISTS rssd_existing_site_publishes (
 "orgId" TEXT NOT NULL,"requestId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"workId" TEXT NOT NULL,
 locale TEXT NOT NULL,revision INTEGER NOT NULL,"destinationId" TEXT NOT NULL,"editionHash" TEXT NOT NULL,
 "articleId" TEXT NOT NULL,"publicationId" TEXT NOT NULL,"payloadHash" TEXT NOT NULL,result JSONB NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId","requestId")
);
CREATE INDEX IF NOT EXISTS rssd_existing_site_publishes_work ON rssd_existing_site_publishes ("orgId","workId",locale,revision,"destinationId");
-- Persistent Owner transfer receipts for store-only ownership handoff (additive, no destructive migration).
CREATE TABLE IF NOT EXISTS rssd_store_only_transfers (
 "orgId" TEXT NOT NULL,"requestId" TEXT NOT NULL,"demandId" TEXT NOT NULL,"payloadHash" TEXT NOT NULL,
 result JSONB NOT NULL,"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","requestId")
);
CREATE INDEX IF NOT EXISTS rssd_store_only_transfers_demand ON rssd_store_only_transfers ("orgId","demandId","createdAt");

-- Annotations of published revisions. Rows are only added, and the newest per annotator, revision and form version counts.
CREATE TABLE IF NOT EXISTS rssd_annotations (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"sectionId" TEXT NOT NULL,"workId" TEXT NOT NULL,
 locale TEXT NOT NULL,revision INTEGER NOT NULL,"editionHash" TEXT NOT NULL,"formVersion" TEXT NOT NULL,
 "annotatorKind" TEXT NOT NULL,"annotatorId" TEXT NOT NULL,"submittedBy" TEXT NOT NULL,target JSONB NOT NULL,answers JSONB NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",id)
);
CREATE INDEX IF NOT EXISTS rssd_annotations_work ON rssd_annotations ("orgId","workId",locale,revision,"createdAt");
CREATE INDEX IF NOT EXISTS rssd_annotations_workspace ON rssd_annotations ("orgId","workspaceId","createdAt");

-- External posts (contracts/external-posts.mjs in core, docs/external-posts.md). Tags are an organization's shared
-- list of user-written labels, picked when tagging a work. A tag is never renamed or deleted, only retired, so the
-- records that name it keep their meaning. Seed tags carry fixed IDs.
CREATE TABLE IF NOT EXISTS rssd_post_tags (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,text TEXT NOT NULL,"group" TEXT NOT NULL DEFAULT '',platform TEXT NOT NULL DEFAULT '',
 "requestKey" TEXT,"createdBy" TEXT NOT NULL,"retiredAt" TIMESTAMPTZ(3),"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId",id),UNIQUE ("orgId","requestKey")
);
CREATE UNIQUE INDEX IF NOT EXISTS rssd_post_tags_in_use ON rssd_post_tags ("orgId","group",text) WHERE "retiredAt" IS NULL;
-- How a tag looks, chosen by a person and changeable later: an icon and a colour from the contract's lists, '' for none.
ALTER TABLE rssd_post_tags ADD COLUMN IF NOT EXISTS icon TEXT NOT NULL DEFAULT '';
ALTER TABLE rssd_post_tags ADD COLUMN IF NOT EXISTS color TEXT NOT NULL DEFAULT '';
-- Records: copied and exported (the plug-in's own, with `destination`) and tagged / untagged (with "tagId"). Rows
-- are only ever added. `actor` is device:<workerId> or user:<userId>, taken from the credential. `details` holds
-- the remaining fields of the record's kind.
CREATE TABLE IF NOT EXISTS rssd_external_posts (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,"workspaceId" TEXT NOT NULL,"workId" TEXT NOT NULL,locale TEXT NOT NULL,revision INTEGER NOT NULL,
 destination TEXT,kind TEXT NOT NULL,"requestKey" TEXT NOT NULL,"requestHash" TEXT NOT NULL,actor TEXT NOT NULL,details JSONB NOT NULL DEFAULT '{}',
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",id),UNIQUE ("orgId","workspaceId","requestKey")
);
-- The first version (never deployed) required a destination and had no tag.
ALTER TABLE rssd_external_posts ALTER COLUMN destination DROP NOT NULL;
ALTER TABLE rssd_external_posts ADD COLUMN IF NOT EXISTS "tagId" TEXT;
CREATE INDEX IF NOT EXISTS rssd_external_posts_work ON rssd_external_posts ("orgId","workId",locale,"createdAt");
CREATE INDEX IF NOT EXISTS rssd_external_posts_workspace ON rssd_external_posts ("orgId","workspaceId","createdAt");

-- The mount library: what a writer is handed for one work besides the section's rules. One row is one revision
-- of one item of a kind, and the first kind is persona. A row's content never changes, and `version` orders
-- the revisions of an item. `entry` is what the Center reads to decide, `content` what the claiming device gets.
CREATE TABLE IF NOT EXISTS rssd_mounts (
 "orgId" TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,revision TEXT NOT NULL,version INTEGER NOT NULL,
 hash TEXT NOT NULL,entry JSONB NOT NULL,content JSONB NOT NULL,"retiredAt" TIMESTAMPTZ(3),
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",kind,id,revision)
);
-- A persona's picture for the Center's own pages, supplied by the owner. It is no part of a revision and no
-- writer receives it. One row per persona, replaced in place.
CREATE TABLE IF NOT EXISTS rssd_persona_avatars (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,type TEXT NOT NULL,hash TEXT NOT NULL,data BYTEA NOT NULL,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",id)
);
-- Site metrics: daily aggregates archived from GA4 and Clarity (see site-metrics.cjs).
CREATE TABLE IF NOT EXISTS rssd_site_metrics_daily (
 "orgId" TEXT NOT NULL,source TEXT NOT NULL CHECK (source IN ('ga4','clarity','gsc')),day DATE NOT NULL,
 "siteId" TEXT NOT NULL,path TEXT NOT NULL,segment TEXT NOT NULL DEFAULT '',metrics JSONB NOT NULL,"runId" TEXT NOT NULL,
 "fetchedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",source,day,"siteId",path,segment)
);
CREATE INDEX IF NOT EXISTS rssd_site_metrics_site_day ON rssd_site_metrics_daily ("orgId","siteId",day);
CREATE TABLE IF NOT EXISTS rssd_site_metrics_runs (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,"windowStart" DATE NOT NULL,"windowEnd" DATE NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed','partial')),rows INTEGER NOT NULL DEFAULT 0,
 truncated BOOLEAN NOT NULL DEFAULT false,quota JSONB NOT NULL DEFAULT '{}',error TEXT,
 "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"finishedAt" TIMESTAMPTZ(3),PRIMARY KEY ("orgId",id)
);
CREATE INDEX IF NOT EXISTS rssd_site_metrics_runs_source ON rssd_site_metrics_runs ("orgId",source,"startedAt");
-- Hot lists: the trending boards of other sites, read from a NewsNow service (see hot.cjs, HOT.md). A source row is
-- the state of the reads of one board, and an item row is one title on one board, moved to each read it appears in. The
-- items of a board's latest read are the ones whose "lastSeenAt" equals the source's "lastSuccessAt".
CREATE TABLE IF NOT EXISTS rssd_hot_sources (
 "orgId" TEXT NOT NULL,"sourceId" TEXT NOT NULL,state TEXT NOT NULL CHECK (state IN ('ready','failed')),
 "lastAttemptAt" TIMESTAMPTZ(3) NOT NULL,"lastSuccessAt" TIMESTAMPTZ(3),"listedAt" TIMESTAMPTZ(3),items INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0,error TEXT,PRIMARY KEY ("orgId","sourceId")
);
CREATE TABLE IF NOT EXISTS rssd_hot_items (
 "orgId" TEXT NOT NULL,"sourceId" TEXT NOT NULL,"itemId" TEXT NOT NULL,title TEXT NOT NULL,url TEXT,"mobileUrl" TEXT,info TEXT,
 rank INTEGER NOT NULL,"bestRank" INTEGER NOT NULL,"firstSeenAt" TIMESTAMPTZ(3) NOT NULL,"lastSeenAt" TIMESTAMPTZ(3) NOT NULL,
 PRIMARY KEY ("orgId","sourceId","itemId")
);
CREATE INDEX IF NOT EXISTS rssd_hot_items_seen ON rssd_hot_items ("orgId","sourceId","lastSeenAt");
-- RSS sources: the catalogue of feeds each workspace subscribes to, uploaded whole by the owner. One row per
-- organization holds the latest upload (see sources.cjs, SOURCES.md).
CREATE TABLE IF NOT EXISTS rssd_source_catalogs (
 "orgId" TEXT PRIMARY KEY,hash TEXT NOT NULL,catalog JSONB NOT NULL,"uploadedBy" TEXT NOT NULL,
 "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Source activity: what the Center last learned about each distinct feed address of the catalogue (see
-- source-activity.cjs). It keeps whether the address answered and the dates of its entries, never an entry.
CREATE TABLE IF NOT EXISTS rssd_source_activity (
 "orgId" TEXT NOT NULL,"urlHash" TEXT NOT NULL,url TEXT NOT NULL,"checkedAt" TIMESTAMPTZ(3) NOT NULL,"okAt" TIMESTAMPTZ(3),
 failures INTEGER NOT NULL DEFAULT 0,"httpStatus" INTEGER,error TEXT,entries INTEGER,dates JSONB NOT NULL DEFAULT '[]'::jsonb,
 etag TEXT,"lastModified" TEXT,PRIMARY KEY ("orgId","urlHash")
);
-- Connector state: when a connector that keeps no ledger of its own last succeeded and last failed, and why
-- (see connectors.cjs, CONNECTORS.md). "orgId" '*' is a connector of the whole Center, such as outgoing mail.
-- failures counts the failures in a row and is 0 after a success.
CREATE TABLE IF NOT EXISTS rssd_connector_state (
 "orgId" TEXT NOT NULL,connector TEXT NOT NULL,"lastSuccessAt" TIMESTAMPTZ(3),"lastFailureAt" TIMESTAMPTZ(3),"lastError" TEXT,
 failures INTEGER NOT NULL DEFAULT 0,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",connector)
);
-- Operations messages: allowlisted maintenance actions relayed to one device (see ops-messages.cjs, OPS-MESSAGES.md).
CREATE TABLE IF NOT EXISTS rssd_ops_messages (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,"requestId" TEXT NOT NULL,"requestHash" TEXT NOT NULL,
 "targetWorkerId" TEXT NOT NULL,"senderActor" TEXT NOT NULL,action TEXT NOT NULL,params JSONB NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('queued','delivered','acknowledged','done','failed','refused','expired','cancelled')),
 deliveries JSONB NOT NULL DEFAULT '[]',"nextDeliveryAt" TIMESTAMPTZ(3),"ackTokenHash" TEXT,"acknowledgedAt" TIMESTAMPTZ(3),
 result JSONB,"resultHash" TEXT,"resultAt" TIMESTAMPTZ(3),stale BOOLEAN NOT NULL DEFAULT false,"expiresAt" TIMESTAMPTZ(3) NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId",id),UNIQUE ("orgId","requestId")
);
CREATE INDEX IF NOT EXISTS rssd_ops_messages_target ON rssd_ops_messages ("orgId","targetWorkerId",state,"createdAt");
CREATE INDEX IF NOT EXISTS rssd_ops_messages_due ON rssd_ops_messages ("nextDeliveryAt") WHERE "nextDeliveryAt" IS NOT NULL;
CREATE TABLE IF NOT EXISTS rssd_ops_webhooks (
 "orgId" TEXT NOT NULL,"workerId" TEXT NOT NULL,url TEXT NOT NULL,"sealedKey" TEXT NOT NULL,enabled BOOLEAN NOT NULL DEFAULT true,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId","workerId")
);
-- Site services: what a site's own domain may ask of the Center besides the guestbook.
CREATE TABLE IF NOT EXISTS rssd_site_access (
 "siteId" TEXT PRIMARY KEY,"orgId" TEXT NOT NULL,home TEXT NOT NULL,timezone TEXT NOT NULL,
 "proxyTokenHash" TEXT NOT NULL,"sealedSecret" TEXT NOT NULL,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Whether the site keeps compliance records (rssd/site-compliance.cjs). Off until the owner turns it on.
ALTER TABLE rssd_site_access ADD COLUMN IF NOT EXISTS compliance BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS rssd_site_services (
 "siteId" TEXT NOT NULL,service TEXT NOT NULL,"orgId" TEXT NOT NULL,"workspaceId" TEXT NOT NULL,
 config JSONB NOT NULL DEFAULT '{}',enabled BOOLEAN NOT NULL DEFAULT false,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("siteId",service)
);
CREATE INDEX IF NOT EXISTS rssd_site_services_org ON rssd_site_services ("orgId");
CREATE TABLE IF NOT EXISTS rssd_service_guard (
 "siteId" TEXT NOT NULL,key TEXT NOT NULL,count INTEGER NOT NULL,expires BIGINT NOT NULL,PRIMARY KEY ("siteId",key)
);
CREATE INDEX IF NOT EXISTS rssd_service_guard_expiry ON rssd_service_guard (expires);
CREATE TABLE IF NOT EXISTS rssd_ai_upstreams (
 "orgId" TEXT PRIMARY KEY,"baseUrl" TEXT NOT NULL,"ownKeyEndpoints" JSONB NOT NULL DEFAULT '[]',
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS rssd_ai_usage (
 "siteId" TEXT NOT NULL,day TEXT NOT NULL,subject TEXT NOT NULL,"signedIn" BOOLEAN NOT NULL,model TEXT NOT NULL,"ownKey" BOOLEAN NOT NULL,
 requests INTEGER NOT NULL DEFAULT 0,"inputTokens" BIGINT NOT NULL DEFAULT 0,"outputTokens" BIGINT NOT NULL DEFAULT 0,
 PRIMARY KEY ("siteId",day,subject,model,"ownKey")
);
-- Who a count belongs to: 'visitor', 'account', or 'platform:ID' for a user of an outside platform
-- (rssd/platform-linuxdo.cjs). Rows from before this column are a visitor's or an account's, by "signedIn".
ALTER TABLE rssd_ai_usage ADD COLUMN IF NOT EXISTS "callerKind" TEXT;
-- What a caller asked and the model answered, kept to improve the site's AI, and only for a caller who agreed to it and
-- has not turned it off (rssd/site-ai.cjs). subject is the same hash as in rssd_ai_usage, and "noticeVersion" is the version of the notice agreed to.
-- Rows are deleted after 127 days (KEPT_DAYS there), and at once with their account or when the caller takes the agreement back.
-- What is kept for security review is apart from it, in rssd_ai_reviews.
CREATE TABLE IF NOT EXISTS rssd_ai_conversations (
 id BIGSERIAL PRIMARY KEY,"siteId" TEXT NOT NULL,at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,subject TEXT NOT NULL,
 "callerKind" TEXT NOT NULL,model TEXT NOT NULL,"noticeVersion" TEXT NOT NULL,question TEXT NOT NULL,answer TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rssd_ai_conversations_subject ON rssd_ai_conversations ("siteId",subject);
CREATE INDEX IF NOT EXISTS rssd_ai_conversations_at ON rssd_ai_conversations (at);
-- Site accounts (rssd/site-accounts.cjs). A pool's sites share its accounts.
CREATE TABLE IF NOT EXISTS rssd_account_pools (
 "orgId" TEXT NOT NULL,id TEXT NOT NULL,"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("orgId",id)
);
CREATE TABLE IF NOT EXISTS rssd_accounts (
 id TEXT PRIMARY KEY,"orgId" TEXT NOT NULL,"poolId" TEXT NOT NULL,email TEXT NOT NULL,"passwordHash" TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),"emailVerifiedAt" TIMESTAMPTZ(3),"createdSiteId" TEXT NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"lastSignInAt" TIMESTAMPTZ(3),
 UNIQUE ("orgId","poolId",email)
);
CREATE INDEX IF NOT EXISTS rssd_accounts_recent ON rssd_accounts ("orgId","createdAt" DESC);
-- Web sessions now, client tokens later (kind). Only a token's hash is kept.
CREATE TABLE IF NOT EXISTS rssd_account_sessions (
 id TEXT PRIMARY KEY,"accountId" TEXT NOT NULL,"siteId" TEXT NOT NULL,kind TEXT NOT NULL CHECK (kind IN ('web','client')),"tokenHash" TEXT NOT NULL UNIQUE,
 expires BIGINT NOT NULL,"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"revokedAt" TIMESTAMPTZ(3)
);
CREATE INDEX IF NOT EXISTS rssd_account_sessions_account ON rssd_account_sessions ("accountId");
-- Short-lived, single-use codes: password reset now, address confirmation and client sign-in later.
CREATE TABLE IF NOT EXISTS rssd_account_codes (
 id TEXT PRIMARY KEY,"accountId" TEXT NOT NULL,kind TEXT NOT NULL,"codeHash" TEXT NOT NULL UNIQUE,
 expires BIGINT NOT NULL,"usedAt" TIMESTAMPTZ(3),"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS rssd_account_codes_account ON rssd_account_codes ("accountId");
-- A client's tokens are a session of kind 'client': "tokenHash" is its refresh token, replaced at each use,
-- and "accessHash" its short-lived access token.
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS "clientId" TEXT;
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS "deviceName" TEXT;
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS "accessHash" TEXT;
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS "accessExpires" BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS rssd_account_sessions_access ON rssd_account_sessions ("accessHash");
-- Every refresh token a client sign-in has used up, to notice one that is shown again.
CREATE TABLE IF NOT EXISTS rssd_account_spent_tokens (hash TEXT PRIMARY KEY,"sessionId" TEXT NOT NULL,expires BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS rssd_account_spent_tokens_session ON rssd_account_spent_tokens ("sessionId");
-- What a client sign-in code was issued for: site, client, redirect address and PKCE challenge.
ALTER TABLE rssd_account_codes ADD COLUMN IF NOT EXISTS details JSONB;
-- A six-digit code mailed to an address, to register it or to set a new password. One per address and purpose:
-- a new code replaces the old. Spent when used, dead after five wrong tries or when it expires.
CREATE TABLE IF NOT EXISTS rssd_account_email_codes (
 "orgId" TEXT NOT NULL,"poolId" TEXT NOT NULL,email TEXT NOT NULL,purpose TEXT NOT NULL CHECK (purpose IN ('register','reset')),
 "codeHash" TEXT NOT NULL,expires BIGINT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,"createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","poolId",email,purpose)
);
-- Sign-in with an outside platform (rssd/site-accounts.cjs): which account of a pool a platform's user is.
-- One identity names one account of a pool, and an account has one identity per platform. `label` is the name
-- the platform gave at the last sign-in, kept only to show it.
CREATE TABLE IF NOT EXISTS rssd_account_identities (
 "orgId" TEXT NOT NULL,"poolId" TEXT NOT NULL,platform TEXT NOT NULL,subject TEXT NOT NULL,"accountId" TEXT NOT NULL,label TEXT NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("orgId","poolId",platform,subject),UNIQUE ("accountId",platform)
);
-- An account made by such a sign-in has no address and no password until its owner adds them.
-- Addresses that are absent do not collide in the pool's unique index.
ALTER TABLE rssd_accounts ALTER COLUMN email DROP NOT NULL;
ALTER TABLE rssd_accounts ALTER COLUMN "passwordHash" DROP NOT NULL;
-- The platform whose sign-in started a web session. Absent for a session started with a password.
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS via TEXT;
-- Membership (rssd/site-accounts.cjs): a plan the owner hands to one account on one site, by hand. Nothing is
-- bought. A pool's sites share its accounts and not this, so a row is one site's and the site is part of its key.
-- `until` absent means it does not run out, and a row whose `until` has passed gives nothing. `note` is the
-- owner's own and is never given to the site. The rows of an account are deleted with it.
CREATE TABLE IF NOT EXISTS rssd_account_memberships (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL,plan TEXT NOT NULL,until TIMESTAMPTZ(3),note TEXT,
 "grantedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("siteId","accountId")
);
CREATE INDEX IF NOT EXISTS rssd_account_memberships_account ON rssd_account_memberships ("accountId");
-- What the tables from here on hold of an account goes with the account's row, whoever deletes that (ON DELETE CASCADE).
-- An older Center, put back for a while, deletes accounts too and does not know these tables.
-- The versions of a site's notice an account agreed to when it registered or signed in on the site's page, each as
-- the page named it, with the first and the latest time. The newest 20 of a site are kept. They go with the account.
CREATE TABLE IF NOT EXISTS rssd_account_notices (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,version TEXT NOT NULL,"firstAt" TIMESTAMPTZ(3) NOT NULL,"lastAt" TIMESTAMPTZ(3) NOT NULL,
 PRIMARY KEY ("siteId","accountId",version)
);
CREATE INDEX IF NOT EXISTS rssd_account_notices_account ON rssd_account_notices ("accountId");
-- Devices (rssd/site-devices.cjs): the signed record of the device a client's sign-in runs on. One sign-in, one
-- device, on one site, and the row goes when its sign-in ends. `record` is the record as it was registered, as
-- base64url. `platform`, `name` and `seq` are read from it.
CREATE TABLE IF NOT EXISTS rssd_account_devices (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,"deviceId" TEXT NOT NULL,"sessionId" TEXT NOT NULL UNIQUE,
 record TEXT NOT NULL,platform TEXT NOT NULL,name TEXT NOT NULL,seq BIGINT NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("siteId","accountId","deviceId")
);
CREATE INDEX IF NOT EXISTS rssd_account_devices_account ON rssd_account_devices ("accountId");
-- The devices an account has removed on a site, by id: their keys do not register there again. The newest 200 are
-- kept, and they go with the account.
CREATE TABLE IF NOT EXISTS rssd_account_removed_devices (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,"deviceId" TEXT NOT NULL,"removedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("siteId","accountId","deviceId")
);
CREATE INDEX IF NOT EXISTS rssd_account_removed_devices_account ON rssd_account_removed_devices ("accountId");
-- 'device_removed' for a client's sign-in that ended because its device was removed. That one is kept, without its
-- device's name, until its refresh token would have run out, so that the client can be told why. Every other ended sign-in is deleted.
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS "endReason" TEXT;
-- The refresh token a client's newest tokens were given for, and when it runs out. It stays good until those are
-- first used, since the answer that carried them may never have arrived. Then it is used up like any other.
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS "previousHash" TEXT;
ALTER TABLE rssd_account_sessions ADD COLUMN IF NOT EXISTS "previousExpires" BIGINT;
CREATE INDEX IF NOT EXISTS rssd_account_sessions_previous ON rssd_account_sessions ("previousHash") WHERE "previousHash" IS NOT NULL;
-- `offered`: the token is not used up yet. It is of a pair that another replaced before anyone used it, and is good
-- until one of the pairs given for the same token is first used.
ALTER TABLE rssd_account_spent_tokens ADD COLUMN IF NOT EXISTS offered BOOLEAN NOT NULL DEFAULT false;
-- The device relay (rssd/site-relay.cjs): an envelope waiting for one device of an account, sealed by another.
-- `ciphertext` is the envelope's bytes as base64url, which the Center never reads. `size` is their number.
-- A row goes when its device acknowledges it, when it expires, or with its device.
-- The table is UNLOGGED so that no backup holds an envelope: the dumps are made without the contents of such tables
-- (rssd/BACKUP.md). Postgres empties it when it starts again after a crash. The sending device still has the message
-- then, and sends it again.
-- The numbers come from an ordinary sequence. A SERIAL column's own would be unlogged with the table and start from 1
-- again after a crash, below what the devices were already given.
CREATE SEQUENCE IF NOT EXISTS rssd_relay_receipts;
CREATE UNLOGGED TABLE IF NOT EXISTS rssd_relay_envelopes (
 seq BIGINT PRIMARY KEY DEFAULT nextval('rssd_relay_receipts'),"siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,"fromDeviceId" TEXT NOT NULL,"toDeviceId" TEXT NOT NULL,
 "messageId" TEXT NOT NULL,size INTEGER NOT NULL,ciphertext TEXT NOT NULL,expires BIGINT NOT NULL,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE ("siteId","accountId","fromDeviceId","messageId")
);
CREATE INDEX IF NOT EXISTS rssd_relay_envelopes_inbox ON rssd_relay_envelopes ("siteId","accountId","toDeviceId",seq);
CREATE INDEX IF NOT EXISTS rssd_relay_envelopes_account ON rssd_relay_envelopes ("accountId");
CREATE INDEX IF NOT EXISTS rssd_relay_envelopes_expiry ON rssd_relay_envelopes (expires);
-- Storage (rssd/site-storage.cjs): objects a client keeps for its account on a site, encrypted by the client.
-- rssd_storage_accounts is the account's standing there: `epoch` moves on when its storage is emptied, `rev`
-- numbers its changes, `purgedRev` is the newest change whose tombstone is gone (a cursor older than that may
-- have missed a deletion), the totals count what is not deleted, and `lapsedAt` is since when it may not write.
CREATE TABLE IF NOT EXISTS rssd_storage_accounts (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,epoch INTEGER NOT NULL DEFAULT 1,rev BIGINT NOT NULL DEFAULT 0,"purgedRev" BIGINT NOT NULL DEFAULT 0,
 objects INTEGER NOT NULL DEFAULT 0,tombstones INTEGER NOT NULL DEFAULT 0,bytes BIGINT NOT NULL DEFAULT 0,"lapsedAt" TIMESTAMPTZ(3),
 "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY ("siteId","accountId")
);
CREATE INDEX IF NOT EXISTS rssd_storage_accounts_account ON rssd_storage_accounts ("accountId");
-- An object, or the tombstone of one (`deleted`, no bytes). `version` is the object's own count of writes,
-- `rev` the account's change number at its last write.
CREATE TABLE IF NOT EXISTS rssd_storage_objects (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,collection TEXT NOT NULL,"objectId" TEXT NOT NULL,version BIGINT NOT NULL,rev BIGINT NOT NULL,
 deleted BOOLEAN NOT NULL DEFAULT false,size INTEGER NOT NULL DEFAULT 0,ciphertext TEXT,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY ("siteId","accountId",collection,"objectId")
);
CREATE INDEX IF NOT EXISTS rssd_storage_objects_changes ON rssd_storage_objects ("siteId","accountId",rev);
CREATE INDEX IF NOT EXISTS rssd_storage_objects_account ON rssd_storage_objects ("accountId");
CREATE INDEX IF NOT EXISTS rssd_storage_objects_tombstones ON rssd_storage_objects ("updatedAt") WHERE deleted;
-- The accounts that have turned off, on a site, keeping their conversations to improve its AI. Only the "off" is
-- on record: without a row it is on (rssd/site-accounts.cjs, `improve`).
CREATE TABLE IF NOT EXISTS rssd_account_improve_off (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,at TIMESTAMPTZ(3) NOT NULL,PRIMARY KEY ("siteId","accountId")
);
CREATE INDEX IF NOT EXISTS rssd_account_improve_off_account ON rssd_account_improve_off ("accountId");
-- Compliance records (rssd/site-compliance.cjs), written only for a site whose switch is on (rssd_site_access.compliance).
-- What a caller asked the Center's own upstream and what it answered, for security review and for finding faults.
-- subject is the same hash as in rssd_ai_usage, and "accountId" is there for a caller who is signed in. A row goes
-- after 30 days (REVIEW_DAYS there), and with its account.
-- The table is UNLOGGED, as rssd_relay_envelopes is, so that no backup holds it. Its numbers are ordinary: rssd_audit
-- says who read which row, and a number must not come to name another row after a crash.
CREATE SEQUENCE IF NOT EXISTS rssd_ai_review_numbers;
CREATE UNLOGGED TABLE IF NOT EXISTS rssd_ai_reviews (
 id BIGINT PRIMARY KEY DEFAULT nextval('rssd_ai_review_numbers'),"siteId" TEXT NOT NULL,at TIMESTAMPTZ(3) NOT NULL,subject TEXT NOT NULL,
 "accountId" TEXT REFERENCES rssd_accounts(id) ON DELETE CASCADE,"callerKind" TEXT NOT NULL,client TEXT,model TEXT NOT NULL,question TEXT NOT NULL,answer TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rssd_ai_reviews_site ON rssd_ai_reviews ("siteId",at,id);
CREATE INDEX IF NOT EXISTS rssd_ai_reviews_account ON rssd_ai_reviews ("accountId",at,id);
CREATE INDEX IF NOT EXISTS rssd_ai_reviews_at ON rssd_ai_reviews (at);
-- Requests the upstream turned down for their content, or whose answer it stopped for that. Who asked is the account's
-- id, or for a caller who is not signed in the hash of rssd_ai_usage. `stage`: which of the two did not pass.
-- `question` and `answer` are empty for a request with the caller's own key. The rows outlive the account.
CREATE TABLE IF NOT EXISTS rssd_ai_refusals (
 id BIGSERIAL PRIMARY KEY,"siteId" TEXT NOT NULL,at TIMESTAMPTZ(3) NOT NULL,"accountId" TEXT,subject TEXT,"callerKind" TEXT NOT NULL,client TEXT,ip TEXT NOT NULL,port INTEGER,
 model TEXT NOT NULL,"ownKey" BOOLEAN NOT NULL,source TEXT,stage TEXT NOT NULL CHECK (stage IN ('input','output','unknown')),code TEXT NOT NULL,question TEXT NOT NULL,answer TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rssd_ai_refusals_site ON rssd_ai_refusals ("siteId",at,id);
CREATE INDEX IF NOT EXISTS rssd_ai_refusals_account ON rssd_ai_refusals ("accountId",at,id);
-- One line for each request that was sent to a model, and no word of it. `source` is 'typing' for one the client
-- sent by itself while its user typed. `code` says why there was no whole answer.
CREATE TABLE IF NOT EXISTS rssd_ai_calls (
 id BIGSERIAL PRIMARY KEY,"siteId" TEXT NOT NULL,at TIMESTAMPTZ(3) NOT NULL,"accountId" TEXT,subject TEXT,"callerKind" TEXT NOT NULL,client TEXT,ip TEXT NOT NULL,port INTEGER,
 model TEXT NOT NULL,"ownKey" BOOLEAN NOT NULL,source TEXT,outcome TEXT NOT NULL CHECK (outcome IN ('answered','refused','failed','interrupted')),code TEXT,
 "inputTokens" BIGINT,"outputTokens" BIGINT,ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rssd_ai_calls_site ON rssd_ai_calls ("siteId",at,id);
CREATE INDEX IF NOT EXISTS rssd_ai_calls_account ON rssd_ai_calls ("accountId",at,id);
-- How many days an organization keeps what its site services record of accounts and callers: the account.*, storage.*
-- and compliance.* rows of rssd_audit, rssd_ai_usage, rssd_ai_refusals and rssd_ai_calls (rssd/site-records.cjs). No row
-- means the owner has set no period, and then nothing of the first two is deleted.
CREATE TABLE IF NOT EXISTS rssd_site_record_periods (
 "orgId" TEXT PRIMARY KEY,days INTEGER NOT NULL,"updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Membership from other sources than the owner's grant (rssd/site-accounts.cjs, rssd/site-payments.cjs). The grant
-- stays where it is, in rssd_account_memberships, and is the source `grant`. An account on a site has at most one
-- row here for each other source. `trial` is started once, when the account first used a member's service, and is
-- kept after it ran out so that no second one starts. `waffo` is what its purchases through that platform add up
-- to. `apple` is kept for App Store subscriptions, which nothing writes yet. `until` absent: it does not run out. An
-- account is a member while any source has not run out. The rows of an account go with it. An older Center, put
-- back for a while, reads none of this: it knows the grant alone.
CREATE TABLE IF NOT EXISTS rssd_account_membership_periods (
 "siteId" TEXT NOT NULL,"accountId" TEXT NOT NULL REFERENCES rssd_accounts(id) ON DELETE CASCADE,source TEXT NOT NULL CHECK (source IN ('trial','waffo','apple')),
 until TIMESTAMPTZ(3),"startedAt" TIMESTAMPTZ(3) NOT NULL,"updatedAt" TIMESTAMPTZ(3) NOT NULL,
 PRIMARY KEY ("siteId","accountId",source)
);
CREATE INDEX IF NOT EXISTS rssd_account_membership_periods_account ON rssd_account_membership_periods ("accountId");
-- One row for each payment a platform reported for a site's membership. `mode`: test or live, the platform's
-- environment. `period` is what the payment bought, a calendar month or a year, as the plan said when it was paid.
-- The `waffo` period above is worked out from the rows that are `paid`, in the order of `paidAt`, so a payment that
-- was refunded or disputed takes its time back whenever that is heard. A row whose refund or chargeback was heard
-- before its payment has no account yet. No address and no name is kept: who paid is the account's id, which names
-- nobody once the account is deleted. The rows stay. `eventAt` is when the platform made the last event of a
-- chargeback that was acted on for the payment: an older one that comes late changes nothing.
CREATE TABLE IF NOT EXISTS rssd_membership_payments (
 "siteId" TEXT NOT NULL,provider TEXT NOT NULL,mode TEXT NOT NULL CHECK (mode IN ('test','live')),"paymentId" TEXT NOT NULL,"orderId" TEXT,"accountId" TEXT,plan TEXT,
 period TEXT CHECK (period IN ('month','year')),status TEXT NOT NULL CHECK (status IN ('paid','refunded','disputed')),currency TEXT,amount TEXT,
 "paidAt" TIMESTAMPTZ(3),"eventAt" TIMESTAMPTZ(3),"createdAt" TIMESTAMPTZ(3) NOT NULL,"updatedAt" TIMESTAMPTZ(3) NOT NULL,
 PRIMARY KEY ("siteId",provider,mode,"paymentId")
);
ALTER TABLE rssd_membership_payments ADD COLUMN IF NOT EXISTS "eventAt" TIMESTAMPTZ(3);
CREATE INDEX IF NOT EXISTS rssd_membership_payments_account ON rssd_membership_payments ("siteId","accountId");
CREATE INDEX IF NOT EXISTS rssd_membership_payments_order ON rssd_membership_payments ("siteId",provider,mode,"orderId");
-- Every webhook event of a payment platform that a site acted on, by the key the platform says stays the same when
-- it sends one again. The row is written in the transaction that acts on the event: one that comes twice is acted on once.
CREATE TABLE IF NOT EXISTS rssd_payment_events (
 "siteId" TEXT NOT NULL,provider TEXT NOT NULL,mode TEXT NOT NULL,"storeId" TEXT NOT NULL,"eventType" TEXT NOT NULL,"eventId" TEXT NOT NULL,
 outcome TEXT NOT NULL,"receivedAt" TIMESTAMPTZ(3) NOT NULL,
 PRIMARY KEY ("siteId",provider,mode,"storeId","eventType","eventId")
);
CREATE INDEX IF NOT EXISTS rssd_payment_events_site ON rssd_payment_events ("siteId","receivedAt");
-- What the prompt scan said of a call's question, for a site that has its AI ask one first (rssd/site-ai.cjs): the
-- verdict, its reason and the number the platform gave the scan. No word of the question.
ALTER TABLE rssd_ai_calls ADD COLUMN IF NOT EXISTS "scanAction" TEXT;
ALTER TABLE rssd_ai_calls ADD COLUMN IF NOT EXISTS "scanReason" TEXT;
ALTER TABLE rssd_ai_calls ADD COLUMN IF NOT EXISTS "scanRequestId" TEXT;
