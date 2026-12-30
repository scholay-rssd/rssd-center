import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, Res, UseFilters, UseGuards, Header, HttpCode, Catch, ExceptionFilter, ArgumentsHost } from '@nestjs/common';
import { ThrottlerRealIpGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { Throttle } from '@nestjs/throttler';
import { RssdService } from './rssd.service';
const { ProtocolError } = require('../../../../rssd/protocol.cjs');
const { health } = require('../../../../rssd/health.cjs');
const { RssdSiteMetrics } = require('../../../../rssd/site-metrics.cjs');
const siteMetrics = new RssdSiteMetrics();
const { RssdHot } = require('../../../../rssd/hot.cjs');
const hot = new RssdHot();

@Catch(ProtocolError)
export class RssdProtocolFilter implements ExceptionFilter {
  catch(error: any, host: ArgumentsHost) {
    host.switchToHttp().getResponse().status(error.status).json({message: error.message, code: error.code});
  }
}

@Controller('/rssd/v1')
@UseFilters(RssdProtocolFilter)
@Throttle({ default: { limit: 600, ttl: 60000 } })
export class RssdController {
  constructor(private rssd: RssdService) {}
  @Get('/auth/request')
  @Header('Cache-Control', 'no-store')
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 12, ttl: 60000 } })
  authorization(@Req() req: any, @Query() query: any) { return this.rssd.authorization.describe(req.rssd, query); }
  @Post('/auth/requests/:id/decision')
  @Header('Cache-Control', 'no-store')
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 12, ttl: 60000 } })
  authorize(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.authorization.decide(req.rssd,id,body); }
  @Get('/coordination/overview') overview(@Req() req: any, @Query() query: any) { return this.rssd.coordination.overview(req.rssd, query); }
  @Get('/coordination/channels') coordinatedChannels(@Req() req: any, @Query() query: any) { return this.rssd.coordination.channels(req.rssd, query); }
  @Get('/coordination/calendar') calendar(@Req() req: any, @Query() query: any) { return this.rssd.coordination.calendar(req.rssd, query); }
  @Get('/annotations/form') annotationForm(@Req() req: any) { return this.rssd.annotations.form(req.rssd); }
  @Get('/annotations/target') annotationTarget(@Req() req: any, @Query() query: any) { return this.rssd.annotations.describe(req.rssd, {...query, ...(query.revision === undefined ? {} : {revision: Number(query.revision)})}); }
  @Get('/annotations') annotations(@Req() req: any, @Query() query: any) { return this.rssd.annotations.list(req.rssd, query); }
  @Post('/annotations') async annotate(@Req() req: any, @Body() body: any, @Res() res: any) { res.status(201).json(await this.rssd.annotations.submit(req.rssd, body)); }
  @Get('/external-posts') @Header('Cache-Control', 'private, no-store') externalPosts(@Req() req: any, @Query() query: any) { return this.rssd.externalPosts.list(req.rssd, query); }
  @Post('/external-posts') @Header('Cache-Control', 'no-store') recordExternalPost(@Req() req: any, @Body() body: any) { return this.rssd.externalPosts.record(req.rssd, body); }
  @Get('/external-post-tags') @Header('Cache-Control', 'private, no-store') externalPostTags(@Req() req: any) { return this.rssd.externalPosts.tags(req.rssd); }
  @Post('/external-post-tags') @Header('Cache-Control', 'no-store') createExternalPostTag(@Req() req: any, @Body() body: any) { return this.rssd.externalPosts.createTag(req.rssd, body); }
  @Post('/external-post-tags/:id/retire') @Header('Cache-Control', 'no-store') retireExternalPostTag(@Req() req: any, @Param('id') id: string) { return this.rssd.externalPosts.retireTag(req.rssd, id); }
  @Post('/external-post-tags/:id/style') @Header('Cache-Control', 'no-store') styleExternalPostTag(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.externalPosts.styleTag(req.rssd, id, body); }
  @Get('/goals') goals(@Req() req: any, @Query() query: any) { return this.rssd.coordination.goals(req.rssd, query); }
  @Post('/goals') saveGoal(@Req() req: any, @Body() body: any) { return this.rssd.coordination.saveGoal(req.rssd, body); }
  @Patch('/demands/:id/definition') editDemand(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.coordination.editDemand(req.rssd, id, body); }
  @Post('/publications/:id/schedule') schedule(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.coordination.schedule(req.rssd, id, body); }
  @Get('/mcp') mcpStream(@Res() res: any) { res.status(405).set('Allow', 'POST').end(); }
  @Post('/mcp')
  @Header('Cache-Control', 'no-store')
  async mcp(@Req() req: any, @Body() body: any, @Res() res: any) {
    const version = req.headers['mcp-protocol-version'];
    if (version && !['2025-03-26','2025-06-18','2025-11-25'].includes(version)) { res.status(400).json({message:'Unsupported MCP protocol version'}); return; }
    const result = await this.rssd.mcp.handle(req.rssd, body);
    if (result === null) { res.status(202).end(); return; }
    res.status(200).json(result);
  }
  @Get('/identity') identity(@Req() req: any) { return {protocolVersion: 1, ...req.rssd}; }
  @Get('/health') health(@Req() req: any) { return health(this.rssd.store, req.rssd, {labels: this.rssd.labels, community: this.rssd.community}); }
  @Get('/metrics/freshness') @Header('Cache-Control', 'private, no-store') metricsFreshness(@Req() req: any) { return siteMetrics.freshness(this.rssd.store, req.rssd); }
  @Get('/metrics/overview') @Header('Cache-Control', 'private, no-store') metricsOverview(@Req() req: any, @Query() query: any) { return siteMetrics.overview(this.rssd.store, req.rssd, query); }
  @Get('/metrics/sites/:siteId') @Header('Cache-Control', 'private, no-store') metricsSite(@Req() req: any, @Param('siteId') siteId: string, @Query() query: any) { return siteMetrics.site(this.rssd.store, req.rssd, siteId, query); }
  @Get('/hot') @Header('Cache-Control', 'private, no-store') hotLists(@Req() req: any) { return hot.feed(this.rssd.store, req.rssd); }
  @Get('/sources') @Header('Cache-Control', 'private, no-store') sources(@Req() req: any) { return this.rssd.sources.board(req.rssd); }
  @Post('/sources/catalog') async saveSources(@Req() req: any, @Body() body: any, @Res() res: any) { res.status(201).json(await this.rssd.sources.save(req.rssd, body)); }
  @Get('/labels') labels(@Req() req: any) { return this.rssd.labels.feed(req.rssd); }
  @Get('/minicod') @Header('Cache-Control', 'private, no-store') minicodStatus(@Req() req: any) { return this.rssd.minicod.status(req.rssd); }
  @Post('/minicod') @HttpCode(200) @Header('Cache-Control', 'private, no-store') minicod(@Req() req: any, @Body() body: any) { return this.rssd.minicod.call(req.rssd, body); }
  @Get('/community') community(@Req() req: any) { return this.rssd.community.status(req.rssd); }
  @Get('/guestbooks') guestbooks(@Req() req: any) { return this.rssd.guestbook.books(req.rssd); }
  @Get('/guestbooks/:siteId/messages') guestbookMessages(@Req() req: any, @Param('siteId') siteId: string, @Query('status') status: string) { return this.rssd.guestbook.moderation(req.rssd, siteId, status); }
  @Post('/guestbooks/:siteId/messages/:id/review') reviewGuestbook(@Req() req: any, @Param('siteId') siteId: string, @Param('id') id: string, @Body() body: any) { return this.rssd.guestbook.review(req.rssd, siteId, id, body.status); }
  @Get('/site-services') @Header('Cache-Control', 'private, no-store') siteServices(@Req() req: any) { return this.rssd.siteServicesOverview(req.rssd); }
  @Post('/site-services/upstream') @Header('Cache-Control', 'no-store') saveAiUpstream(@Req() req: any, @Body() body: any) { return this.rssd.siteAi.saveUpstream(req.rssd, body); }
  @Post('/site-services/records') @Header('Cache-Control', 'no-store') saveSiteRecords(@Req() req: any, @Body() body: any) { return this.rssd.siteRecords.save(req.rssd, body); }
  @Post('/site-services/:siteId/access') @Header('Cache-Control', 'no-store') saveSiteAccess(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteServices.saveAccess(req.rssd, siteId, body); }
  @Post('/site-services/:siteId/ai') @Header('Cache-Control', 'no-store') saveSiteAi(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteAi.save(req.rssd, siteId, body); }
  @Get('/site-services/:siteId/ai/usage') @Header('Cache-Control', 'private, no-store') siteAiUsage(@Req() req: any, @Param('siteId') siteId: string, @Query() query: any) { return this.rssd.siteAi.usage(req.rssd, siteId, query); }
  @Get('/site-services/:siteId/ai/conversations') @Header('Cache-Control', 'private, no-store') siteAiConversations(@Req() req: any, @Param('siteId') siteId: string, @Query() query: any) { return this.rssd.siteAi.conversations(req.rssd, siteId, query); }
  @Post('/site-services/:siteId/ai/conversations/forget') @Header('Cache-Control', 'no-store') forgetSiteAiConversations(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteAi.forgetAccount(req.rssd, siteId, body); }
  // Compliance records (rssd/site-compliance.cjs): the site's switch, the three lists, one record with its words, and the export of refusals.
  @Post('/site-services/:siteId/compliance') @Header('Cache-Control', 'no-store') saveSiteCompliance(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteCompliance.save(req.rssd, siteId, body); }
  @Get('/site-services/:siteId/compliance/refusals') @Header('Cache-Control', 'private, no-store') siteRefusals(@Req() req: any, @Param('siteId') siteId: string, @Query() query: any) { return this.rssd.siteCompliance.list(req.rssd, siteId, 'refusals', query); }
  @Get('/site-services/:siteId/compliance/reviews') @Header('Cache-Control', 'private, no-store') siteReviews(@Req() req: any, @Param('siteId') siteId: string, @Query() query: any) { return this.rssd.siteCompliance.list(req.rssd, siteId, 'reviews', query); }
  @Get('/site-services/:siteId/compliance/calls') @Header('Cache-Control', 'private, no-store') siteCalls(@Req() req: any, @Param('siteId') siteId: string, @Query() query: any) { return this.rssd.siteCompliance.list(req.rssd, siteId, 'calls', query); }
  @Get('/site-services/:siteId/compliance/refusals/:id') @Header('Cache-Control', 'private, no-store') siteRefusal(@Req() req: any, @Param('siteId') siteId: string, @Param('id') id: string) { return this.rssd.siteCompliance.open(req.rssd, siteId, 'refusals', id); }
  @Get('/site-services/:siteId/compliance/reviews/:id') @Header('Cache-Control', 'private, no-store') siteReview(@Req() req: any, @Param('siteId') siteId: string, @Param('id') id: string) { return this.rssd.siteCompliance.open(req.rssd, siteId, 'reviews', id); }
  @Post('/site-services/:siteId/compliance/refusals/export') @HttpCode(200) @Header('Cache-Control', 'no-store') exportSiteRefusals(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteCompliance.export(req.rssd, siteId, body); }
  @Get('/site-accounts') @Header('Cache-Control', 'private, no-store') siteAccounts(@Req() req: any) { return this.rssd.siteAccounts.overview(req.rssd); }
  @Get('/site-accounts/search') @Header('Cache-Control', 'private, no-store') findSiteAccount(@Req() req: any, @Query() query: any) { return this.rssd.siteAccounts.find(req.rssd, query); }
  @Post('/site-services/:siteId/account') @Header('Cache-Control', 'no-store') saveSiteAccounts(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteAccounts.save(req.rssd, siteId, body); }
  @Post('/site-services/:siteId/relay') @Header('Cache-Control', 'no-store') saveSiteRelay(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteRelay.save(req.rssd, siteId, body); }
  @Post('/site-services/:siteId/storage') @Header('Cache-Control', 'no-store') saveSiteStorage(@Req() req: any, @Param('siteId') siteId: string, @Body() body: any) { return this.rssd.siteStorage.save(req.rssd, siteId, body); }
  @Post('/site-accounts/:id/status') @Header('Cache-Control', 'no-store') setSiteAccountStatus(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.siteAccounts.setStatus(req.rssd, id, body); }
  @Post('/site-accounts/:id/revoke') @Header('Cache-Control', 'no-store') revokeSiteAccount(@Req() req: any, @Param('id') id: string) { return this.rssd.siteAccounts.revoke(req.rssd, id); }
  @Post('/site-accounts/:id/reset-code') @Header('Cache-Control', 'no-store') siteAccountResetCode(@Req() req: any, @Param('id') id: string) { return this.rssd.siteAccounts.resetCode(req.rssd, id); }
  @Post('/site-accounts/:id/membership') @Header('Cache-Control', 'no-store') setSiteAccountMembership(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.siteAccounts.setMembership(req.rssd, id, body); }
  @Post('/site-accounts/:id/membership/reconcile') @Header('Cache-Control', 'no-store') reconcileSiteAccountPayment(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.sitePayments.reconcile(req.rssd, id, body); }
  @Post('/site-accounts/:id/membership/end') @Header('Cache-Control', 'no-store') endSiteAccountMembership(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.siteAccounts.endMembership(req.rssd, id, body); }
  @Post('/media') uploadMedia(@Req() req: any, @Body() body: any) { return this.rssd.media.upload(req.rssd, body); }
  @Post('/media/missing') missingMedia(@Req() req: any, @Body() body: any) { return this.rssd.media.missing(req.rssd, body); }
  @Get('/media/:id') media(@Req() req: any, @Param('id') id: string) { return this.rssd.media.status(req.rssd, id); }
  @Get('/media/:id/raw') async rawMedia(@Req() req: any, @Param('id') id: string, @Res() res: any) {
    const media=await this.rssd.media.raw(req.rssd,id,req.headers['if-none-match']);
    res.status(media.status).set(media.headers);
    if(!media.stream)return res.end();
    media.stream().on('error',()=>res.destroy()).pipe(res);
  }
  @Get('/registry') registry(@Req() req: any) { return this.rssd.store.registry(req.rssd); }
  @Get('/migration-proof/:siteId/:workspaceId')
  @Header('Cache-Control', 'private, no-store')
  migrationProof(@Req() req: any, @Param('siteId') siteId: string, @Param('workspaceId') workspaceId: string) { return this.rssd.migration.deviceProof(req.rssd, siteId, workspaceId); }
  @Post('/workspaces') workspace(@Req() req: any, @Body() body: any) { return this.rssd.store.saveWorkspace(req.rssd, body.workspace, body.baseRevision); }
  @Get('/workers') workers(@Req() req: any) { return this.rssd.store.workers(req.rssd); }
  @Post('/workers') createWorker(@Req() req: any, @Body() body: any) { return this.rssd.store.createWorker(req.rssd, body); }
  @Patch('/workers/:id') updateWorker(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.coordination.updateWorker(req.rssd, {...body, workerId: id}); }
  @Post('/workers/:id/revoke') revokeWorker(@Req() req: any, @Param('id') id: string) { return this.rssd.store.revokeWorker(req.rssd, id); }
  @Post('/workers/:id/grants') grantWorker(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.coordination.grantCapability(req.rssd, {...body, workerId: id}); }
  @Post('/workers/:id/grants/:grantId/revoke') revokeGrant(@Req() req: any, @Param('grantId') grantId: string, @Body() body: any) { return this.rssd.coordination.revokeCapability(req.rssd, {...body, id: grantId}); }
  @Get('/workers/:id/ops-webhook') @Header('Cache-Control', 'no-store') opsWebhook(@Req() req: any, @Param('id') id: string) { return this.rssd.ops.webhook(req.rssd, id); }
  @Put('/workers/:id/ops-webhook') @Header('Cache-Control', 'no-store') setOpsWebhook(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.ops.setWebhook(req.rssd, id, body); }
  @Get('/ops/messages') @Header('Cache-Control', 'no-store') opsMessages(@Req() req: any, @Query() query: any) { return this.rssd.ops.list(req.rssd, query); }
  @Post('/ops/messages') async sendOpsMessage(@Req() req: any, @Body() body: any, @Res() res: any) { res.status(201).json(await this.rssd.ops.send(req.rssd, body)); }
  @Post('/ops/messages/next') @Header('Cache-Control', 'no-store') async nextOpsMessage(@Req() req: any, @Res() res: any) { const taken = await this.rssd.ops.next(req.rssd); if (!taken) { res.status(204).end(); return; } res.status(200).json(taken); }
  @Get('/ops/messages/:id') @Header('Cache-Control', 'no-store') opsMessage(@Req() req: any, @Param('id') id: string) { return this.rssd.ops.get(req.rssd, id); }
  @Post('/ops/messages/:id/cancel') cancelOpsMessage(@Req() req: any, @Param('id') id: string) { return this.rssd.ops.cancel(req.rssd, id); }
  @Post('/ops/messages/:id/result') reportOpsMessage(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.ops.result(req.rssd, id, body); }
  @Post('/heartbeat') heartbeat(@Req() req: any, @Body() body: any) { return this.rssd.store.heartbeat(req.rssd, body); }
  @Post('/client') reportClient(@Req() req: any, @Body() body: any) { return this.rssd.store.reportClient(req.rssd, body); }
  @Get('/demands') demands(@Req() req: any, @Query() query: any) { return this.rssd.store.demands(req.rssd, query); }
  @Post('/demands') createDemand(@Req() req: any, @Body() body: any) { return this.rssd.store.createDemand(req.rssd, body); }
  @Patch('/demands/:id') changeDemand(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.store.changeDemand(req.rssd, id, body); }
  @Post('/demands/:id/transfer-store-only') transferStoreOnlyOwnership(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.store.transferStoreOnlyOwnership(req.rssd, id, body); }
  @Post('/claims') async claim(@Req() req: any, @Body() body: any, @Res() res: any) { res.status(201).json(await this.rssd.store.claim(req.rssd, body)); }
  @Get('/claims/current') async activeClaim(@Req() req: any, @Res() res: any) { res.json(await this.rssd.store.activeClaim(req.rssd)); }
  @Post('/claims/voice') chooseVoice(@Req() req: any, @Body() body: any) { return this.rssd.mounts.chooseVoice(req.rssd, body); }
  @Get('/mounts/personas') personas(@Req() req: any) { return this.rssd.mounts.personas(req.rssd); }
  @Get('/mounts/personas/usage') personaUsage(@Req() req: any) { return this.rssd.mounts.personaUsage(req.rssd); }
  @Post('/mounts/personas') async savePersonas(@Req() req: any, @Body() body: any, @Res() res: any) { res.status(201).json(await this.rssd.mounts.savePersonas(req.rssd, body)); }
  @Get('/mounts/personas/avatars') personaAvatars(@Req() req: any) { return this.rssd.mounts.personaAvatars(req.rssd); }
  @Put('/mounts/personas/:id/avatar') savePersonaAvatar(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.mounts.savePersonaAvatar(req.rssd, id, body); }
  @Post('/mounts/personas/:id/retire') retirePersona(@Req() req: any, @Param('id') id: string, @Body() body: any) { return this.rssd.mounts.retirePersona(req.rssd, id, body); }
  @Get('/works') works(@Req() req: any, @Query() query: any) { return this.rssd.store.works(req.rssd, query); }
  @Get('/works/:id') work(@Req() req: any, @Param('id') id: string) { return this.rssd.store.work(req.rssd, id); }
  @Get('/works/:id/editions/:locale/:revision') edition(@Req() req: any, @Param('id') id: string, @Param('locale') locale: string, @Param('revision') revision: string) { return this.rssd.store.edition(req.rssd, id, locale, Number(revision)); }
  @Post('/drafts') saveDraft(@Req() req: any, @Body() body: any) { return this.rssd.store.submit(req.rssd, body, {publish: false}); }
  @Post('/submissions') submit(@Req() req: any, @Body() body: any) { return this.rssd.store.submit(req.rssd, body); }
  @Get('/submissions/:id') submission(@Req() req: any, @Param('id') id: string) { return this.rssd.store.submissionStatus(req.rssd, id); }
  @Get('/publications') publications(@Req() req: any, @Query() query: any) { return this.rssd.store.publications(req.rssd, query); }
  @Post('/site-publications') async publishExistingEnglishSite(@Req() req: any, @Body() body: any, @Res() res: any) { res.status(201).json(await this.rssd.existingSitePublish.publish(req.rssd, body)); }
  @Get('/site-publications/:requestId') existingEnglishSiteReceipt(@Req() req: any, @Param('requestId') requestId: string) { return this.rssd.existingSitePublish.receipt(req.rssd, requestId); }
  @Post('/publications/:id/retry') retryPublication(@Req() req: any, @Param('id') id: string) { return this.rssd.publisher.retry(req.rssd, id); }
  @Get('/destinations') destinations(@Req() req: any) { return this.rssd.publisher.destinations(req.rssd); }
  @Get('/channels') channels(@Req() req: any) { return this.rssd.postiz.channels(req.rssd); }
  @Post('/destinations') saveDestination(@Req() req: any, @Body() body: any) { return this.rssd.publisher.saveDestination(req.rssd, body); }
  @Get('/editorial/:workspaceId/{*path}') editorialRead(@Req() req: any, @Param('workspaceId') workspaceId: string, @Param('path') path: string[], @Query() query: any) { return this.rssd.editorial.api(req.rssd, workspaceId, 'GET', path, query); }
  @Post('/editorial/:workspaceId/{*path}') editorialWrite(@Req() req: any, @Param('workspaceId') workspaceId: string, @Param('path') path: string[], @Query() query: any, @Body() body: any) { return this.rssd.editorial.api(req.rssd, workspaceId, 'POST', path, query, body); }
}
