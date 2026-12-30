import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { TemporalService } from 'nestjs-temporal-core';
import { TypedSearchAttributes } from '@temporalio/common';
import { organizationId, postId } from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
// The versioned domain runtime is packaged into dist/rssd by the backend build.
const { RssdCoordination } = require('../../../../rssd/coordination.cjs');
const { RssdMcp } = require('../../../../rssd/mcp.cjs');
const { RssdStore } = require('../../../../rssd/store.cjs');
const { DeviceAuthorization } = require('../../../../rssd/device-auth.cjs');
const { RssdPublisher } = require('../../../../rssd/publisher.cjs');
const { RssdMedia } = require('../../../../rssd/media.cjs');
const { RssdPostiz } = require('../../../../rssd/postiz.cjs');
const { RssdGuestbook } = require('../../../../rssd/guestbook.cjs');
const { SiteServices } = require('../../../../rssd/site-services.cjs');
const { SiteAi } = require('../../../../rssd/site-ai.cjs');
const { SiteAccounts, plansWith } = require('../../../../rssd/site-accounts.cjs');
const { SiteDevices } = require('../../../../rssd/site-devices.cjs');
const { SiteRelay } = require('../../../../rssd/site-relay.cjs');
const { SiteStorage } = require('../../../../rssd/site-storage.cjs');
const { SiteEvents } = require('../../../../rssd/site-events.cjs');
const { SiteRecords } = require('../../../../rssd/site-records.cjs');
const { SiteCompliance } = require('../../../../rssd/site-compliance.cjs');
const { SitePayments } = require('../../../../rssd/site-payments.cjs');
const { createMailer } = require('../../../../rssd/mail.cjs');
const { RssdLabels } = require('../../../../rssd/labels.cjs');
const { RssdMinicod } = require('../../../../rssd/minicod.cjs');
const { RssdCommunity } = require('../../../../rssd/community.cjs');
const { RssdEditorial } = require('../../../../rssd/editorial.cjs');
const { RssdEditorialActions } = require('../../../../rssd/editorial-actions.cjs');
const { RssdMigration } = require('../../../../rssd/migration.cjs');
const { RssdExistingSitePublish } = require('../../../../rssd/existing-site-publish.cjs');
const { WritingDefaults } = require('../../../../rssd/writing-defaults.cjs');
const { RssdAnnotations } = require('../../../../rssd/annotations.cjs');
const { RssdExternalPosts } = require('../../../../rssd/external-posts.cjs');
const { RssdMounts } = require('../../../../rssd/mounts.cjs');
const { RssdSources } = require('../../../../rssd/sources.cjs');
const { RssdOpsMessages } = require('../../../../rssd/ops-messages.cjs');
const { ConnectorLog } = require('../../../../rssd/connectors.cjs');

@Injectable()
export class RssdService implements OnModuleInit, OnModuleDestroy {
  readonly store: any;
  readonly coordination: any;
  readonly mcp: any;
  private coordinationTimer?: ReturnType<typeof setInterval>;
  readonly authorization: any;
  readonly publisher: any;
  readonly media: any;
  readonly postiz: any;
  readonly guestbook: any;
  readonly siteServices: any;
  readonly siteAi: any;
  readonly siteAccounts: any;
  readonly siteDevices: any;
  readonly siteRelay: any;
  readonly siteStorage: any;
  readonly sitePayments: any;
  readonly siteEvents: any;
  readonly siteRecords: any;
  readonly siteCompliance: any;
  readonly labels = new RssdLabels();
  readonly minicod: any;
  readonly community: any;
  readonly editorial: any;
  readonly migration: any;
  readonly existingSitePublish: any;
  readonly annotations: any;
  readonly externalPosts: any;
  readonly mounts: any;
  readonly sources: any;
  readonly ops: any;
  private opsTimer?: ReturnType<typeof setInterval>;
  private timer?: ReturnType<typeof setInterval>;
  constructor(prisma: PrismaService, posts: PostsService, temporal: TemporalService) {
    this.store = new RssdStore(prisma,{writingDefaults:new WritingDefaults()});
    // Connectors that keep no ledger of their own note each outcome here, for the connector list on the health page.
    const connectorLog = new ConnectorLog((sql: string, params: any[]) => prisma.$executeRawUnsafe(sql, ...params));
    this.minicod = new RssdMinicod({log: connectorLog});
    // The store asks the mount library which persona writes a work when a demand is claimed.
    this.mounts = this.store.mounts = new RssdMounts(this.store);
    this.sources = new RssdSources(this.store);
    this.coordination = new RssdCoordination(this.store);
    this.existingSitePublish = new RssdExistingSitePublish(this.store);
    this.ops = new RssdOpsMessages(this.store, {secret: process.env.RSSD_ENCRYPTION_KEY || process.env.JWT_SECRET});
    this.mcp = new RssdMcp(this.store, this.coordination, this.existingSitePublish, this.ops, {minicod: this.minicod});
    this.authorization = new DeviceAuthorization(this.store, {verifyOwner: async (orgId: string, userId: string) =>
      (await prisma.$queryRawUnsafe('SELECT id FROM "UserOrganization" WHERE "organizationId"=$1 AND "userId"=$2 AND disabled=false AND role IN (\'ADMIN\',\'SUPERADMIN\')',orgId,userId) as any[]).length>0});
    this.community = new RssdCommunity(this.store);
    this.guestbook = new RssdGuestbook(this.store, {secret: process.env.RSSD_ENCRYPTION_KEY || process.env.JWT_SECRET});
    this.siteServices = new SiteServices(this.store, {secret: process.env.RSSD_ENCRYPTION_KEY || process.env.JWT_SECRET});
    // A client's open stream hears at once of what changed for its account in this process (rssd/site-events.cjs).
    const changed = (accountId: string) => { this.siteEvents.poke(accountId); };
    this.siteAccounts = new SiteAccounts(this.store, this.siteServices, {mailer: createMailer(process.env, {log: connectorLog}), changed});
    this.siteDevices = new SiteDevices(this.store, this.siteServices, this.siteAccounts, {changed});
    this.siteRelay = new SiteRelay(this.store, this.siteServices, {accounts: this.siteAccounts, devices: this.siteDevices, arrived: changed});
    this.siteStorage = new SiteStorage(this.store, this.siteServices, {accounts: this.siteAccounts, changed, plans: () => plansWith('sync')});
    this.siteEvents = new SiteEvents(this.store, this.siteServices, this.siteAccounts);
    this.siteRecords = new SiteRecords(this.store, this.siteServices);
    this.siteCompliance = new SiteCompliance(this.store, this.siteServices);
    // A site's membership for sale, and the payment platform's prompt scan, which the AI relay asks where a site has it on.
    this.sitePayments = new SitePayments(this.store, this.siteServices, this.siteAccounts);
    this.siteAi = new SiteAi(this.store, this.siteServices, {log: connectorLog, compliance: this.siteCompliance, scan: (context: any, text: string, options: any) => this.sitePayments.scan(context, text, options), identify: (context: any, headers: any, cookies: any) => this.siteAccounts.identify(context, headers, cookies)});
    this.media = new RssdMedia(this.store, {directory: process.env.RSSD_MEDIA_DIRECTORY, origin: process.env.FRONTEND_URL});
    this.migration = new RssdMigration(this.store, this.media);
    this.editorial = new RssdEditorial(this.store, this.media);
    this.annotations = new RssdAnnotations(this.store, {editorial: this.editorial});
    this.externalPosts = new RssdExternalPosts(this.store);
    this.postiz = new RssdPostiz(this.store, {
      validate: (org: string, values: any[]) => posts.validatePosts(org, values),
      uploadMedia: async ({bytes, asset}: any) => UploadFactory.createStorage().uploadFile({buffer: bytes, mimetype: asset.manifest.mime, originalname: asset.name} as Express.Multer.File),
      workflowStatus: async (id: string) => {
        const client = temporal.client.getRawClient();
        if (!client) throw new Error('Temporal is unavailable');
        try { const info = await client.workflow.getHandle(id).describe(); return {runId: info.runId, status: info.status.name}; }
        catch (error: any) { if (error.name === 'WorkflowNotFoundError') return null; throw error; }
      },
      startWorkflow: async (input: any) => {
        const client = temporal.client.getRawClient();
        if (!client) throw new Error('Temporal is unavailable');
        const handle = await client.workflow.start('postWorkflowV112', {
          workflowId: input.workflowId, taskQueue: 'main', workflowIdConflictPolicy: 'USE_EXISTING', workflowIdReusePolicy: 'REJECT_DUPLICATE',
          args: [{taskQueue: input.taskQueue, postId: input.postId, organizationId: input.organizationId}],
          typedSearchAttributes: new TypedSearchAttributes([{key: postId, value: input.postId}, {key: organizationId, value: input.organizationId}]),
        });
        return {runId: handle.firstExecutionRunId};
      },
    });
    this.publisher = new RssdPublisher(this.store, {secret: process.env.RSSD_ENCRYPTION_KEY || process.env.JWT_SECRET, media: this.media, postiz: this.postiz,
      // A card set saved while the publication was pending goes to the website after it.
      afterPublish: (row: any) => this.editorial.actions.followUpCards(row.orgId, {workspaceId: row.workspaceId, workId: row.workId, locale: row.locale, except: row.payload?.sitePacket?.cardSetId || null}, 'publication ' + row.id)});
    this.editorial.actions = new RssdEditorialActions(this.store, this.media, this.publisher, this.editorial);
  }
  onModuleInit() {
    if (process.env.RSSD_GOAL_MAINTENANCE_ENABLED === '1') this.coordinationTimer = setInterval(() => {
      this.coordination.tick().catch(() => console.error('RSSD goal maintenance unavailable'));
    }, 60000);
    // Operations-message pushes, retries, expiry and the stale flag run with the publication dispatcher.
    if (process.env.RSSD_DISPATCH_ENABLED === '1') this.opsTimer = setInterval(() => {
      this.ops.tick().catch(() => console.error('RSSD operations messages could not access their queue'));
      // Conversations the site AI kept go when their time is up; it looks at most once an hour.
      this.siteAi.forgetOld().catch(() => console.error('RSSD site AI could not delete expired conversations'));
      // Devices whose sign-in ran out of time, then the envelopes nobody fetched in time or that have no device left.
      this.siteDevices.sweep().then(() => this.siteRelay.sweep()).catch(() => console.error('RSSD site devices and relay could not be cleared'));
      // Old tombstones and what former members stored; it looks at most once an hour.
      this.siteStorage.sweep().catch(() => console.error('RSSD site storage could not be cleared'));
      // What is on record of accounts and callers for longer than the owner's period. Without a period nothing goes.
      this.siteRecords.sweep().catch(() => console.error('RSSD site records could not be cleared'));
      // Copies for security review older than 30 days, whether or not their site still keeps any; at most once an hour.
      this.siteCompliance.sweep().catch(() => console.error('RSSD review copies could not be deleted'));
      // A site whose membership settings were lost by a save under an older image is named in the log and the audit trail.
      void this.sitePayments.lostSettings();
    }, 60000);
    if (process.env.RSSD_DISPATCH_ENABLED === '1') this.timer = setInterval(() => {
      this.publisher.tick().catch(() => console.error('RSSD publisher could not access its queue'));
      this.editorial.actions.tick().catch(() => console.error('RSSD website actions could not access their queue'));
    }, 3000);
  }
  // What the owner's page shows of every site: its AI service, and beside it the device relay and storage. And, for
  // all of them, how long records are kept.
  async siteServicesOverview(ctx: any) {
    const [overview, relay, storage, records] = await Promise.all([this.siteAi.overview(ctx), this.siteRelay.overview(ctx), this.siteStorage.overview(ctx), this.siteRecords.overview(ctx)]);
    return {...overview, records, sites: overview.sites.map((site: any) => ({...site, relay: relay.get(site.siteId) || null, storage: storage.get(site.siteId) || null}))};
  }
  async onModuleDestroy() { this.siteEvents.close(); if (this.opsTimer) clearInterval(this.opsTimer); if (this.coordinationTimer) clearInterval(this.coordinationTimer); if (this.timer) clearInterval(this.timer); this.labels.close(); await this.community.close(); }
}
