'use strict';
const {randomUUID, randomBytes} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const p = require('./protocol.cjs');
const {validateWritingDelivery,validatePublicDelivery}=require('./writing-defaults.cjs');
const encoded = value => JSON.stringify(value);
const rows = (db, sql, ...params) => db.$queryRawUnsafe(sql, ...params);
const execute = (db, sql, ...params) => db.$executeRawUnsafe(sql, ...params);
async function one(db, sql, ...params) { return (await rows(db, sql, ...params))[0] || null; }
const lock = (db, key) => execute(db, 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', key);
function scope(ctx, workspaceId) {
  if (!ctx?.orgId) p.fail('Authentication required', 401, 'unauthorized');
  if (ctx.workspaceIds !== null && !ctx.workspaceIds?.includes(workspaceId)) p.fail('Workspace access denied', 403, 'forbidden');
}
function admin(ctx) { if (!ctx?.admin || !ctx.orgId) p.fail('Owner access required', 403, 'forbidden'); }
function safeDemand(row) { if (!row) return null; const {claimToken, ...rest} = row; return rest; }
const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const DEMAND_STATES = ['queued','claimed','blocked','completed','cancelled'];
/** Programs a device can say it runs: the Obsidian plugin, the desktop app, the headless runner. */
const CLIENT_KINDS = ['obsidian','desktop','headless'];
// A claim fails with these when the fault lies with one demand or its section, not with the claim: the section is no
// longer in its workspace, the published rules have none for it that resolve, or the rules the demand froze on an
// earlier claim no longer validate. Such a demand is set aside; any other failure fails the claim.
const UNCLAIMABLE = ['section_removed','writing_defaults_scope','writing_defaults_invalid'];
// One implementation decides whether a topic repeats: contracts/topic-repeat.mjs in the rssd repository,
// copied here unchanged. It is an ES module, so it is loaded once on first use.
let topicRepeat;
const loadTopicRepeat = () => topicRepeat || (topicRepeat = import('./topic-repeat.mjs'));
function allowRepeatAsserted(input) {
  if (input == null || !Object.prototype.hasOwnProperty.call(input, 'allowRepeat')) return false;
  if (typeof input.allowRepeat !== 'boolean') p.fail('allowRepeat must be a boolean', 400, 'invalid_request');
  return input.allowRepeat;
}
function localeKey(list) { return [...list].sort().join(','); }
function uniqueViolation(error) {
  return error?.code==='23505'||error?.code==='P2002'||error?.meta?.code==='23505'
    || /duplicate key value|unique constraint/i.test(String(error?.message||''));
}
function schedulingGranted(ctx) {
  return Boolean(ctx?.admin) || (ctx.grants || []).some(grant => grant.operation === 'publicationScheduling');
}
function storeOnlyAsserted(input) {
  if (input == null || !Object.prototype.hasOwnProperty.call(input, 'storeOnly')) return false;
  if (input.storeOnly === true) return true;
  if (input.storeOnly === false) return false;
  p.fail('storeOnly must be a boolean', 400, 'invalid_request');
}
function isStoreOnlyPayload(payload) {
  return payload?.storeOnly === true;
}
function canReadStoreOnlyReceipt(ctx, result) {
  if (result?.storeOnly !== true) return true;
  if (ctx?.admin) return true;
  return Boolean(ctx?.workerId && ctx.workerId === result.storeOnlyWorkerId);
}
function pageNumber(value,name,min,max) {
  if(typeof value==='string'&&/^(0|[1-9][0-9]*)$/.test(value))value=Number(value);
  return p.integer(value,name,min,max);
}
async function audit(db, ctx, action, payload) {
  await execute(db, 'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',ctx.orgId,randomUUID(),ctx.workerId || ctx.userId || 'owner',action,encoded(payload));
}
class RssdStore {
  // `mounts` (an RssdMounts over this store) is set after construction; without it voices are not decided.
  constructor(db,{writingDefaults}={}) { this.db = db; this.writingDefaults=writingDefaults; this.mounts=null; }
  transaction(fn, options={}) {
    // Editorial publication scans migrated history inside this transaction.
    // A closed transaction must stay a protocol error: Nest otherwise hides it
    // as a blank 500 and the client cannot tell that the request was rolled back.
    return this.db.$transaction(fn, {maxWait:10000,timeout:20000,...options}).catch(error=>{
      if(error?.code==='P2028'||/transaction.*(timeout|expired)|transaction not found/i.test(String(error?.message||'')))p.fail('Publication transaction timed out before it could commit; retry the original request',503,'transaction_timeout');
      throw error;
    });
  }
  async writable(db,ctx,workspaceId) {
    const migration=await one(db,'SELECT state FROM rssd_migrations WHERE "orgId"=$1 AND "workspaceId"=$2',ctx.orgId,workspaceId);
    if(migration&&migration.state!=='active')p.fail('This workspace is staged for migration; its original writer is still active',409,'migration_staged');
  }
  async workspace(db, ctx, workspaceId, sectionId) {
    scope(ctx, workspaceId);
    const row = await one(db, 'SELECT * FROM rssd_workspaces WHERE "orgId"=$1 AND id=$2',ctx.orgId,workspaceId);
    if (!row) p.fail('Workspace not found',404,'not_found');
    const section = row.payload.sections.find(s => s.id === sectionId);
    if (sectionId && !section) p.fail('Section not found',404,'not_found');
    return {row,section};
  }
  async workSection(db,ctx,workspaceId,sectionId,workId) {
    const {row}=await this.workspace(db,ctx,workspaceId);
    const section=row.payload.sections.find(s=>s.id===sectionId);
    if(section)return {row,section};
    // Retired columns are available only to an already imported work. They
    // cannot be selected for a new work, unbound demand, or another workspace.
    const legacy=workId&&await one(db,`SELECT m.manifest FROM rssd_works w
      JOIN rssd_legacy_documents l ON l."orgId"=w."orgId" AND l."workId"=w.id
      JOIN rssd_migrations m ON m."orgId"=l."orgId" AND m."siteId"=l."siteId" AND m."workspaceId"=w."workspaceId"
      WHERE w."orgId"=$1 AND w."workspaceId"=$2 AND w.id=$3 AND w."sectionId"=$4 LIMIT 1`,ctx.orgId,workspaceId,workId,sectionId);
    const archived=legacy?.manifest?.compatibilitySections?.find(s=>s.id===sectionId);
    if(!archived)p.fail('Section not found',404,'not_found');
    const destinationId='site-'+row.payload.siteId;
    const targets=[...new Map(row.payload.sections.flatMap(s=>s.policy.targets)
      .filter(t=>t.destinationId===destinationId).map(t=>[t.destinationId+':'+t.locale,t])).values()];
    return {row,section:{id:sectionId,name:archived.name,policy:{version:1,targets}}};
  }
  async demandSection(db,ctx,demand) {
    const value=demand.payload||demand,source=value.source;
    const targets=(value.requiredLocales||[]).filter(locale=>locale!==source?.locale);
    if(demand.kind==='translate'&&source?.locale==='zh-CN'&&targets.length===1&&targets[0]==='en')
      return this.workSection(db,ctx,demand.workspaceId,demand.sectionId,source.workId);
    return this.workspace(db,ctx,demand.workspaceId,demand.sectionId);
  }
  async registry(ctx) {
    const all = await rows(this.db,'SELECT w.*,m.state AS "migrationState" FROM rssd_workspaces w LEFT JOIN rssd_migrations m ON m."orgId"=w."orgId" AND m."workspaceId"=w.id WHERE w."orgId"=$1 ORDER BY w.id',ctx.orgId);
    return {protocolVersion:p.VERSION,workspaces:all.filter(w => ctx.workspaceIds === null || ctx.workspaceIds.includes(w.id)).map(w => ({...w.payload,revision:w.revision,migrationState:w.migrationState||null,writable:!w.migrationState||w.migrationState==='active'}))};
  }
  async saveWorkspace(ctx, input, baseRevision = 0) {
    admin(ctx); const value=p.workspace(input);p.integer(baseRevision,'baseRevision');
    return this.transaction(async db => {
      await lock(db,ctx.orgId+':workspace:'+value.id);
      const old=await one(db,'SELECT revision,payload FROM rssd_workspaces WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.id);
      if ((old?.revision || 0)!==baseRevision) p.fail('Workspace changed; reload before saving',409,'revision_conflict');
      // A section leaves its workspace only once none of its demands is open: no claim could place a queued one, and
      // the device holding one could no longer deliver it.
      const removed=(old?.payload.sections||[]).map(s=>s.id).filter(id=>!value.sections.some(s=>s.id===id));
      const open=removed.length?await rows(db,`SELECT "sectionId",count(*)::int AS count FROM rssd_demands WHERE "orgId"=$1 AND "workspaceId"=$2
        AND state IN ('queued','claimed','blocked') AND "sectionId" IN (SELECT jsonb_array_elements_text($3::jsonb)) GROUP BY "sectionId" ORDER BY "sectionId"`,ctx.orgId,value.id,encoded(removed)):[];
      if(open.length)p.fail('A section with open demands cannot be removed; finish or cancel them first: '+open.map(row=>row.sectionId+' ('+row.count+')').join(', '),409,'section_in_use');
      for(const section of value.sections) await this.validateTargets(db,ctx,value.id,section.policy);
      const result=await one(db,`INSERT INTO rssd_workspaces ("orgId",id,revision,payload) VALUES ($1,$2,$3,$4::jsonb)
        ON CONFLICT ("orgId",id) DO UPDATE SET revision=EXCLUDED.revision,payload=EXCLUDED.payload,"updatedAt"=CURRENT_TIMESTAMP RETURNING *`,ctx.orgId,value.id,baseRevision+1,encoded(value));
      await audit(db,ctx,'workspace.save',{id:value.id,revision:result.revision});return {...result.payload,revision:result.revision};
    });
  }
  async validateTargets(db,ctx,workspaceId,policy) {
    for(const target of policy.targets) {
      const destination=await one(db,'SELECT "workspaceIds" FROM rssd_destinations WHERE "orgId"=$1 AND id=$2',ctx.orgId,target.destinationId);
      if(!destination || !destination.workspaceIds.includes(workspaceId)) p.fail('Destination is not configured for this workspace',400,'invalid_destination');
    }
  }
  /**
   * A device's workspace scope as {allWorkspaces, workspaceIds}. "All" covers every workspace of the organization,
   * including ones created later; otherwise at least one listed workspace, each of which must exist.
   */
  async workerScope(db, ctx, input) {
    if(input.allWorkspaces!==undefined&&typeof input.allWorkspaces!=='boolean')p.fail('Invalid allWorkspaces option');
    if(input.allWorkspaces===true)return {allWorkspaces:true,workspaceIds:[]};
    const workspaceIds=[...new Set(p.array(input.workspaceIds,'workspaceIds').map(x=>p.id(x)))].sort();
    if(!workspaceIds.length)p.fail('Select at least one workspace');
    for(const workspaceId of workspaceIds)await this.workspace(db,ctx,workspaceId);
    return {allWorkspaces:false,workspaceIds};
  }
  /** The workspaces a device row may use now: every current workspace for an all-workspaces device. */
  async workerWorkspaces(db, worker) {
    if(!worker.allWorkspaces)return Array.isArray(worker.workspaceIds)?worker.workspaceIds:[];
    return (await rows(db,'SELECT id FROM rssd_workspaces WHERE "orgId"=$1 ORDER BY id',worker.orgId)).map(row=>row.id);
  }
  async createWorker(ctx, input) {
    admin(ctx);const name=p.text(input.name,'worker name',200);
    // Every device key opens the Center view of its workspaces, so the former `center` option is accepted
    // for older clients and ignored.
    if(input.center!==undefined&&typeof input.center!=='boolean')p.fail('Invalid center option');
    const scope=await this.workerScope(this.db,ctx,input);
    const id=randomUUID(),token='rssd_device_'+randomBytes(36).toString('base64url');
    await this.transaction(async db=>{
      await execute(db,'INSERT INTO rssd_workers ("orgId",id,name,"tokenHash","workspaceIds","allWorkspaces") VALUES ($1,$2,$3,$4,$5::jsonb,$6)',ctx.orgId,id,name,p.hash(token),encoded(scope.workspaceIds),scope.allWorkspaces);
      await audit(db,ctx,'worker.create',{id,name,...scope});
    });
    return {id,name,...scope,center:true,token};
  }
  async authenticate(token) {
    if(typeof token!=='string'||!/^rssd_device_[A-Za-z0-9_-]{48}$/.test(token))p.fail('Invalid device credential',401,'unauthorized');
    const worker=await one(this.db,'SELECT * FROM rssd_workers WHERE "tokenHash"=$1 AND "revokedAt" IS NULL',p.hash(token));
    if(!worker)p.fail('Device credential revoked or unknown',401,'unauthorized');
    const grants=await rows(this.db,'SELECT id,operation,"workspaceIds","destinationIds" FROM rssd_worker_grants WHERE "orgId"=$1 AND "workerId"=$2 AND "revokedAt" IS NULL ORDER BY "createdAt",id',worker.orgId,worker.id);
    // workspaceIds is always the expanded list, so every scope check keeps working with an array, and a workspace
    // created later is in scope on the next request of an all-workspaces device. Every key opens the Center view.
    return {orgId:worker.orgId,workerId:worker.id,workspaceIds:await this.workerWorkspaces(this.db,worker),allWorkspaces:worker.allWorkspaces===true,center:true,admin:false,grants};
  }
  async workers(ctx) {
    admin(ctx);
    const list=await rows(this.db,'SELECT id,name,"workspaceIds","allWorkspaces",state,details,client,"heartbeatAt","revokedAt","updatedAt" FROM rssd_workers WHERE "orgId"=$1 ORDER BY "createdAt"',ctx.orgId);
    const grants=await rows(this.db,'SELECT id,"workerId",operation,"workspaceIds","destinationIds","grantedBy","revokedAt","createdAt" FROM rssd_worker_grants WHERE "orgId"=$1 ORDER BY "createdAt",id',ctx.orgId);
    const all=(await rows(this.db,'SELECT id FROM rssd_workspaces WHERE "orgId"=$1 ORDER BY id',ctx.orgId)).map(row=>row.id);
    return list.map(worker=>({...worker,effectiveWorkspaceIds:worker.allWorkspaces?all:worker.workspaceIds,grants:grants.filter(grant=>grant.workerId===worker.id)}));
  }
  async expireStaleClaims(db,orgId) {
    const expired=await rows(db,`UPDATE rssd_demands SET state='queued',"workerId"=NULL,"claimToken"=NULL,generation=generation+1,
      payload=(payload - 'claimExpiresAt') || jsonb_build_object('lastError','claim_expired'),"updatedAt"=CURRENT_TIMESTAMP
      WHERE "orgId"=$1 AND state IN ('claimed','blocked') AND payload ? 'claimExpiresAt'
      AND (payload->>'claimExpiresAt')::timestamptz < CURRENT_TIMESTAMP RETURNING id`,orgId);
    if(expired.length)await audit(db,{orgId,userId:'center'},'demand.expire',{ids:expired.map(row=>row.id)});
  }
  async revokeWorker(ctx,id) {
    admin(ctx);p.id(id);
    // Revocation prevents writes immediately; existing claims require explicit release.
    await execute(this.db,'UPDATE rssd_workers SET "revokedAt"=CURRENT_TIMESTAMP,state=$3 WHERE "orgId"=$1 AND id=$2',ctx.orgId,id,'revoked');
    return {revoked:true};
  }
  async heartbeat(ctx,input) {
    if(!ctx.workerId)p.fail('Device authentication required',403);
    if(!['idle','running','blocked','paused'].includes(input.state))p.fail('Invalid worker state');
    const details={agentId:p.text(input.agentId || '', 'agentId',200,true),version:p.text(input.version || '', 'version',100,true),
      message:p.text(input.message || '', 'message',2000,true)};
    await execute(this.db,'UPDATE rssd_workers SET state=$3,details=$4::jsonb,"heartbeatAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2 AND "revokedAt" IS NULL',ctx.orgId,ctx.workerId,input.state,encoded(details));
    return {ok:true};
  }
  // What a device runs, as it says: the program, its version, and for the Obsidian plugin the app version and
  // whether it is the desktop or mobile app. Only shown (插件与设备); nothing decides on it. It leaves "updatedAt"
  // alone, which fences permission edits.
  async reportClient(ctx,input) {
    if(!ctx.workerId)p.fail('Device authentication required',403);
    p.object(input,'client');
    const word=(value,name,optional)=>{const v=p.text(value,name,40,optional);if(v&&!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(v))p.fail('Invalid '+name);return v;};
    if(!CLIENT_KINDS.includes(input.kind))p.fail('Invalid client kind');
    if(input.platform!==undefined&&!['desktop','mobile'].includes(input.platform))p.fail('Invalid client platform');
    const client={kind:input.kind,version:word(input.version,'client version'),...(input.app?{app:word(input.app,'app version')}:{}),
      ...(input.platform?{platform:input.platform}:{}),reportedAt:new Date().toISOString()};
    const updated=await rows(this.db,'UPDATE rssd_workers SET client=$3::jsonb WHERE "orgId"=$1 AND id=$2 AND "revokedAt" IS NULL RETURNING id',ctx.orgId,ctx.workerId,encoded(client));
    if(!updated.length)p.fail('Device credential revoked or unknown',401,'unauthorized');
    return {ok:true};
  }
  async createDemand(ctx,input) {
    const value=p.demand(input);const storeOnly=storeOnlyAsserted(input);
    // Who placed the order: the caller says person or agent; the Center, not the caller, names the device.
    // An order the owner places in the Center without saying is a person's.
    if(value.origin){delete value.origin.workerId;if(ctx.workerId)value.origin.workerId=ctx.workerId;}
    else if(!ctx.workerId&&ctx.userId)value.origin={by:'person'};
    if(storeOnly){
      if(!ctx.workerId)p.fail('Store-only translate requires a device credential',403,'forbidden');
      if(value.kind!=='translate')p.fail('storeOnly is only valid on translate demands',400,'store_only_unsupported');
    }
    const allowRepeat=allowRepeatAsserted(input);
    if(allowRepeat&&!ctx.admin)p.fail('Only the owner may queue a repeated topic',403,'forbidden');
    const {section}=await this.demandSection(this.db,ctx,value);
    await this.writable(this.db,ctx,value.workspaceId);
    // A write demand's claim freezes the published writing rules of its section. Where they have none for the
    // section that resolve no claim could, so the demand is refused here rather than queued.
    if(value.kind==='write'&&this.writingDefaults)await this.writingDefaults.sectionRules(value.workspaceId,value.sectionId);
    if(!value.source){
      // The repeat check and the insert share one lock per section, so two devices cannot queue the same
      // topic at once. An identity that already exists is reported as before, without a repeat check.
      return this.transaction(async db=>{
        await lock(db,'demand-topic:'+ctx.orgId+':'+value.workspaceId+':'+value.sectionId);
        if(await one(db,'SELECT id FROM rssd_demands WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.id))p.fail('Demand identity already exists',409,'identity_conflict');
        if(value.adaptedFrom)await this.adaptedSource(db,ctx,value);
        if(value.voice?.persona)await this.namedPersona(db,ctx,value);
        if(allowRepeat)await audit(db,ctx,'demand.allow-repeat',{id:value.id});
        else await this.refuseRepeat(db,ctx,value,section);
        const result=await one(db,`INSERT INTO rssd_demands ("orgId",id,"workspaceId","sectionId",kind,title,priority,payload)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) ON CONFLICT ("orgId",id) DO NOTHING RETURNING *`,ctx.orgId,value.id,value.workspaceId,value.sectionId,value.kind,value.title,value.priority,encoded(value));
        if(!result)p.fail('Demand identity already exists',409,'identity_conflict');
        return {...safeDemand(result),status:'created'};
      });
    }
    return this.transaction(async db=>{
      await lock(db,ctx.orgId+':work:'+value.source.workId);
      const source=await one(db,'SELECT * FROM rssd_works WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.source.workId);
      if(!source)p.fail('Work not found',404,'not_found');scope(ctx,source.workspaceId);
      if(source.workspaceId!==value.workspaceId)p.fail('Source workspace differs');
      if(source.sectionId!==value.sectionId)p.fail('Source section differs');
      const edition=await one(db,'SELECT revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 AND revision=$4',ctx.orgId,value.source.workId,value.source.locale,value.source.revision);
      if(!edition)p.fail('Source revision not found',404,'not_found');
      let requiredLocales=value.requiredLocales;
      if(value.kind==='translate'){
        requiredLocales=[...new Set(value.requiredLocales.filter(locale=>locale!==value.source.locale))];
        if(!requiredLocales.length)p.fail('Translation demand needs a target locale');
      }
      const present=(await rows(db,'SELECT DISTINCT locale FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2',ctx.orgId,value.source.workId)).map(row=>row.locale);
      if(value.kind==='translate' && requiredLocales.every(locale=>present.includes(locale))){
        return {status:'skipped',reason:'locale_present',workId:value.source.workId,workspaceId:value.workspaceId,requiredLocales,existingLocales:present};
      }
      if(value.kind==='translate'){
        const head=await one(db,'SELECT revision FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 ORDER BY revision DESC LIMIT 1',ctx.orgId,value.source.workId,value.source.locale);
        if((head?.revision||0)!==value.source.revision)p.fail('Translation source has a newer revision',409,'source_conflict');
      }
      if(storeOnly){
        if(value.source.locale!=='zh-CN')p.fail('Store-only translate must bind the Chinese source edition',400,'store_only_unsupported');
        if(requiredLocales.length!==1||requiredLocales[0]!=='en')p.fail('Store-only translate must target English only',400,'store_only_unsupported');
      }
      const payload={...value,requiredLocales,sourceHash:edition.hash};
      if(storeOnly){payload.storeOnly=true;payload.storeOnlyWorkerId=ctx.workerId;}
      const reuse=await this.reuseOpenTranslate(db,ctx.orgId,value,requiredLocales,edition.hash,ctx,storeOnly);
      if(reuse)return reuse;
      let result;
      try{
        result=await one(db,`INSERT INTO rssd_demands ("orgId",id,"workspaceId","sectionId",kind,title,priority,payload)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) ON CONFLICT ("orgId",id) DO NOTHING RETURNING *`,ctx.orgId,value.id,value.workspaceId,value.sectionId,value.kind,value.title,value.priority,encoded(payload));
      }catch(error){
        if(!uniqueViolation(error))throw error;
        const raced=await this.reuseOpenTranslate(db,ctx.orgId,value,requiredLocales,edition.hash,ctx,storeOnly);
        if(raced)return raced;
        p.fail('An open translate task already exists for this work; wait for expiry, release or completion before rebinding',409,'open_translate_conflict');
      }
      if(!result){
        const old=await one(db,'SELECT * FROM rssd_demands WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.id);
        if(old && old.kind===value.kind && old.payload.source?.workId===value.source.workId){
          if(isStoreOnlyPayload(old.payload)!==storeOnly)p.fail('Demand identity already exists',409,'identity_conflict');
          if(isStoreOnlyPayload(old.payload) && old.workerId && old.workerId!==ctx.workerId)
            p.fail('An open store-only translate already exists for this work; wait for expiry, release or completion before rebinding',409,'open_translate_conflict');
          return {...safeDemand(old),status:'existing'};
        }
        p.fail('Demand identity already exists',409,'identity_conflict');
      }
      await audit(db,ctx,'demand.create',{id:result.id,kind:value.kind,workId:value.source.workId});
      return {...safeDemand(result),status:'created'};
    });
  }
  async reuseOpenTranslate(db,orgId,value,requiredLocales,sourceHash,ctx={},storeOnly=false){
    if(value.kind!=='translate')return null;
    const open=await rows(db,`SELECT * FROM rssd_demands WHERE "orgId"=$1 AND kind='translate' AND state IN ('queued','claimed','blocked')
      AND payload->'source'->>'workId'=$2`,orgId,value.source.workId);
    const existing=open.find(row=>row.payload.source?.locale===value.source.locale && row.payload.source?.revision===value.source.revision
      && row.payload.sourceHash===sourceHash && localeKey(row.payload.requiredLocales||[])===localeKey(requiredLocales));
    if(existing){
      if(isStoreOnlyPayload(existing.payload)!==storeOnly)
        p.fail('An open translate task already exists for this work; wait for expiry, release or completion before rebinding',409,'open_translate_conflict');
      if(isStoreOnlyPayload(existing.payload) && existing.workerId && existing.workerId!==ctx.workerId)
        p.fail('An open store-only translate already exists for this work; wait for expiry, release or completion before rebinding',409,'open_translate_conflict');
      return {...safeDemand(existing),status:'existing'};
    }
    if(open.length)p.fail('An open translate task already exists for this work; wait for expiry, release or completion before rebinding',409,'open_translate_conflict');
    return null;
  }
  /**
   * The article a note demand is to be rewritten from: a work of the same workspace that has that revision.
   */
  async adaptedSource(db,ctx,value) {
    const work=await one(db,'SELECT "workspaceId" FROM rssd_works WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.adaptedFrom.workId);
    if(!work||work.workspaceId!==value.workspaceId)p.fail('The article this note is to be rewritten from is not in this workspace',409,'source_conflict');
    const edition=await one(db,'SELECT 1 AS found FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND revision=$3 LIMIT 1',ctx.orgId,value.adaptedFrom.workId,value.adaptedFrom.revision);
    if(!edition)p.fail('The source article has no such revision',409,'source_conflict');
  }
  /** An order names a persona only where the library has it and has not retired it. */
  async namedPersona(db,ctx,value) {
    if(!this.mounts)p.fail('This Center has no persona library',409,'unknown_persona');
    await this.mounts.requirePersona(db,ctx.orgId,value.voice.persona);
  }
  /**
   * The earlier work or open demand of the same section that a write demand repeats, or null. A note that is
   * to be rewritten from an article shares its subject on purpose and is never a repeat. Goal placeholders
   * carry the goal's title, not a topic, so they are not compared.
   */
  async repeatOf(db,ctx,value,section) {
    if(value.kind!=='write'||value.adaptedFrom)return null;
    const works=await rows(db,`SELECT DISTINCT ON (e."workId",e.locale) e."workId",e.payload->>'title' AS title FROM rssd_editions e
      JOIN rssd_works w ON w."orgId"=e."orgId" AND w.id=e."workId"
      WHERE w."orgId"=$1 AND w."workspaceId"=$2 AND w."sectionId"=$3 ORDER BY e."workId",e.locale,e.revision DESC`,ctx.orgId,value.workspaceId,value.sectionId);
    const reserved=await rows(db,`SELECT id,title,payload->>'topicKey' AS "topicKey" FROM rssd_demands WHERE "orgId"=$1 AND "workspaceId"=$2 AND "sectionId"=$3
      AND kind='write' AND state IN ('queued','claimed','blocked') AND id<>$4 AND NOT (payload ? 'goalId') AND NOT (payload ? 'adaptedFrom')`,ctx.orgId,value.workspaceId,value.sectionId,value.id);
    const {findRepeat}=await loadTopicRepeat();
    return findRepeat({title:value.title,topicKey:value.topicKey},{works,reserved},{prefixes:section?.name?[section.name]:[]});
  }
  async refuseRepeat(db,ctx,value,section) {
    const repeat=await this.repeatOf(db,ctx,value,section);
    if(repeat)p.fail('This topic repeats '+(repeat.kind==='work'?'the work ':'the open demand ')+repeat.id+(repeat.title?' ('+repeat.title.slice(0,120)+')':'')+': '+repeat.reason,409,'topic_repeat');
  }
  /**
   * The demand pool. Returns the rows, as before; with `withTotal` it returns {items,total,limit,offset}.
   * `states` (a list or comma-separated) and the single `state` narrow by state, `sectionId` by section and
   * `workType` by the type a demand states. With `updatedSince` (an ISO instant) the rows changed after it
   * come oldest change first, so a client can keep the last `updatedAt` it saw and ask again from there.
   */
  async demands(ctx,{workspaceId,sectionId,state,states,workType,updatedSince,withTotal,search='',limit=100,offset=0}={}) {
    if(workspaceId)scope(ctx,p.id(workspaceId));limit=pageNumber(limit,'limit',1,200);offset=pageNumber(offset,'offset',0,1000000);p.text(search,'search',500,true);
    if(sectionId)p.id(sectionId,'sectionId');
    const wanted=[...new Set([...(Array.isArray(states)?states:String(states||'').split(',')),state].map(x=>String(x||'').trim()).filter(Boolean))];
    if(wanted.some(x=>!DEMAND_STATES.includes(x)))p.fail('Invalid demand state',400,'invalid_request');
    if(workType&&!p.DEMAND_WORK_TYPES.includes(workType))p.fail('Invalid work type',400,'invalid_request');
    let since=null;
    if(updatedSince){const time=Date.parse(updatedSince);if(typeof updatedSince!=='string'||!Number.isFinite(time))p.fail('updatedSince must be an ISO instant',400,'invalid_request');since=new Date(time).toISOString();}
    const where=`"orgId"=$1
      AND ($2::text IS NULL OR "workspaceId"=$2) AND ($3::jsonb IS NULL OR state IN (SELECT jsonb_array_elements_text($3::jsonb)))
      AND ($4::jsonb IS NULL OR "workspaceId" IN (SELECT jsonb_array_elements_text($4::jsonb)))
      AND ($5='' OR title ILIKE '%' || $5 || '%' OR payload->>'brief' ILIKE '%' || $5 || '%')
      AND ($6::text IS NULL OR "sectionId"=$6) AND ($7::text IS NULL OR payload->>'workType'=$7)
      AND ($8::timestamptz IS NULL OR "updatedAt">$8::timestamptz)`;
    const values=[ctx.orgId,workspaceId||null,wanted.length?encoded(wanted):null,ctx.workspaceIds===null?null:encoded(ctx.workspaceIds),search,sectionId||null,workType||null,since];
    const found=await rows(this.db,`SELECT * FROM rssd_demands WHERE ${where} ORDER BY ${since?'"updatedAt",id':'priority DESC,"createdAt",id'} LIMIT $9 OFFSET $10`,...values,limit,offset);
    const items=found.map(safeDemand);
    if(!(withTotal===true||withTotal==='true'||withTotal==='1'))return items;
    const total=(await one(this.db,`SELECT count(*)::int AS count FROM rssd_demands WHERE ${where}`,...values)).count;
    return {items,total,limit,offset};
  }
  async claim(ctx,input={}) {
    if(!ctx.workerId)p.fail('Device authentication required',403);
    const workspaceIds=input.workspaceIds ? p.array(input.workspaceIds,'workspaceIds').map(x=>p.id(x)) : ctx.workspaceIds;
    workspaceIds.forEach(id=>scope(ctx,id));
    const sectionIds=p.array(input.sectionIds || [],'sectionIds').map(x=>p.id(x));
    const demandId=input.demandId?p.id(input.demandId):null;
    const storeOnly=storeOnlyAsserted(input);
    return this.transaction(async db=>{
      await lock(db,ctx.orgId+':worker:'+ctx.workerId);
      const worker=await one(db,'SELECT id FROM rssd_workers WHERE "orgId"=$1 AND id=$2 AND "revokedAt" IS NULL',ctx.orgId,ctx.workerId);
      if(!worker)p.fail('Device revoked',401);
      await this.expireStaleClaims(db,ctx.orgId);
      const active=await one(db,`SELECT id FROM rssd_demands WHERE "orgId"=$1 AND "workerId"=$2 AND state IN ('claimed','blocked')`,ctx.orgId,ctx.workerId);
      if(active)p.fail('Finish, resume or release the current demand first',409,'worker_busy');
      if(demandId){
        const targeted=await one(db,'SELECT id,state,payload FROM rssd_demands WHERE "orgId"=$1 AND id=$2',ctx.orgId,demandId);
        if(targeted){
          const targetedStoreOnly=isStoreOnlyPayload(targeted.payload);
          if(targetedStoreOnly && !storeOnly)p.fail('Store-only demand requires storeOnly=true on claim',403,'store_only_required');
          if(!targetedStoreOnly && storeOnly)p.fail('Demand is not a store-only translate',409,'not_store_only');
        }
      }
      // Demands set aside for their section return to the queue once it is back in its workspace or has writing rules.
      await this.returnSetAside(db,ctx,workspaceIds);
      // A demand whose section is no longer in its workspace, or whose writing rules cannot be frozen, could never be
      // claimed. A claim that names it says why; any other claim sets it aside and takes the next one, so such a
      // demand cannot stop every later claim.
      let demand,placed,writingDefaults=null;
      for(;;){
        demand=await one(db,`SELECT * FROM rssd_demands d WHERE "orgId"=$1 AND state='queued'
          AND "workspaceId" IN (SELECT jsonb_array_elements_text($2::jsonb))
          AND NOT EXISTS (SELECT 1 FROM rssd_migrations m WHERE m."orgId"=d."orgId" AND m."workspaceId"=d."workspaceId" AND m.state<>'active')
          AND ($3::text IS NULL OR id=$3) AND ($4='[]' OR "sectionId" IN (SELECT jsonb_array_elements_text($4::jsonb)))
          AND (
            ($5::boolean AND payload->>'storeOnly'='true')
            OR (NOT $5::boolean AND coalesce(payload->>'storeOnly','')<>'true')
          )
          ORDER BY priority DESC,(coalesce(payload->>'storeOnlyWorkerId','')=$6) DESC,"createdAt",id FOR UPDATE SKIP LOCKED LIMIT 1`,ctx.orgId,encoded(workspaceIds),demandId,encoded(sectionIds),storeOnly,ctx.workerId);
        if(!demand)break;
        try{placed=await this.claimSection(db,ctx,demand);writingDefaults=this.writingDefaults?await this.writingDefaults.freeze(demand):null;break;}
        catch(error){if(demandId||!UNCLAIMABLE.includes(error?.code))throw error;await this.setAside(db,ctx,demand,error);}
      }
      if(!demand){
        if(demandId){
          const held=await one(db,`SELECT state,"workspaceId",payload->>'setAside' AS "setAside",payload->>'lastError' AS "lastError" FROM rssd_demands WHERE "orgId"=$1 AND id=$2`,ctx.orgId,demandId);
          if(held?.setAside && ctx.workspaceIds.includes(held.workspaceId))p.fail('Demand is set aside: '+held.lastError,409,held.setAside);
          if(held && ['claimed','blocked'].includes(held.state))p.fail('Demand is claimed by another device',409,'claim_conflict');
        }
        return null;
      }
      const {row,section}=placed;
      const destinations=[];
      for(const target of section.policy.targets){
        const destination=await one(db,'SELECT id,name,kind,config FROM rssd_destinations WHERE "orgId"=$1 AND id=$2',ctx.orgId,target.destinationId);
        if(!destination)continue;
        const channel=destination.kind==='postiz'?await one(db,'SELECT "providerIdentifier" FROM "Integration" WHERE "organizationId"=$1 AND id=$2',ctx.orgId,destination.config.integrationId):null;
        destinations.push({...target,name:destination.name,kind:destination.kind,...(channel?{platform:channel.providerIdentifier}:{})});
      }
      // Which persona writes this work is decided now and frozen with the other rules. A decision left by an
      // earlier claim that was released is not carried over.
      const {voiceDecision:_,personaRecordVersion:_format,...queued}=demand.payload;
      const voiceDecision=this.mounts?await this.mounts.decide(db,ctx.orgId,demand,section.policy):null;
      // A store-only translate is held only by the device working on it. While queued any authorized device
      // may claim it, the creating device first; the claim makes the claimer its holder until it is
      // released, expires or completes, and only the claim token can submit, so no device's draft is replaced.
      if(isStoreOnlyPayload(queued))queued.storeOnlyWorkerId=ctx.workerId;
      const claimToken=randomUUID(),payload={...queued,policy:section.policy,workspaceRevision:row.revision,destinations,outputContractVersion:1,claimExpiresAt:new Date(Date.now()+CLAIM_TTL_MS).toISOString(),...(writingDefaults?{writingDefaults}:{}),...(voiceDecision?{voiceDecision,personaRecordVersion:2}:{})};
      const result=await one(db,`UPDATE rssd_demands SET state='claimed',"workerId"=$3,"claimToken"=$4,generation=generation+1,
        payload=$5::jsonb,"updatedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2 RETURNING *`,ctx.orgId,demand.id,ctx.workerId,claimToken,encoded(payload));
      await audit(db,ctx,'demand.claim',{id:demand.id,generation:result.generation});
      return this.mounts?this.mounts.attach(db,ctx.orgId,result):result;
    });
  }
  /**
   * The workspace and section a claim places a demand in (demandSection). A demand whose section is no longer in its
   * workspace, nor among the retired sections an imported work may still use, fails with section_removed (409): no
   * claim can place it until the section is back. Workspaces are never deleted, so not_found means the section.
   */
  async claimSection(db,ctx,demand) {
    try{return await this.demandSection(db,ctx,demand);}
    catch(error){if(error?.code!=='not_found')throw error;p.fail('Section '+demand.workspaceId+'/'+demand.sectionId+' is no longer in its Center workspace',409,'section_removed');}
  }
  /**
   * Sets aside a queued demand that no claim can take: it becomes blocked, held by no device, with the reason in
   * `lastError` and the error code in `setAside`. Where the fault lies with its section (section_removed,
   * writing_defaults_scope), every queued demand there that a claim would set aside for the same reason goes with
   * it, so no claim works through them one by one. Set-aside demands have no claim expiry, so expiry never returns
   * them to the queue; those of a section return once it is back in its workspace or the published rules resolve
   * there again (returnSetAside). The owner may also release or cancel one, and a device may cancel one.
   */
  async setAside(db,ctx,demand,error) {
    const reason=String(error.message).slice(0,2000);
    // Only demands a claim would plainly set aside go with it; any other is left for a claim to reach. A section no
    // longer in its workspace places nothing but an English translation of a Chinese edition, which an imported work
    // may still claim in a retired section (workSection). A section without rules stops the write demands with no
    // rules frozen and no edition delivered, whose claim would freeze its current rules (WritingDefaults.freeze).
    const ids=(await rows(db,`SELECT id FROM rssd_demands WHERE "orgId"=$1 AND state='queued' AND (id=$2 OR ("workspaceId"=$4 AND "sectionId"=$5 AND (
        ($3::text='section_removed' AND NOT (kind='translate' AND payload->'source'->>'locale'='zh-CN'))
        OR ($3::text='writing_defaults_scope' AND kind='write' AND NOT (payload ? 'writingDefaults') AND coalesce(payload->'submittedLocales','[]'::jsonb)='[]'::jsonb))))
      FOR UPDATE SKIP LOCKED`,ctx.orgId,demand.id,error.code,demand.workspaceId,demand.sectionId)).map(row=>row.id);
    await execute(db,`UPDATE rssd_demands SET state='blocked',"workerId"=NULL,"claimToken"=NULL,generation=generation+1,
      payload=(payload - 'claimExpiresAt') || jsonb_build_object('lastError',$3::text,'setAside',$4::text),"updatedAt"=CURRENT_TIMESTAMP
      WHERE "orgId"=$1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb))`,ctx.orgId,encoded(ids),reason,error.code);
    await audit(db,{orgId:ctx.orgId,userId:'center'},'demand.set-aside',{ids,workerId:ctx.workerId,code:error.code,reason});
  }
  /**
   * Returns to the queue the demands in these workspaces that were set aside for their section, once that is put
   * right: those set aside because the section had left its workspace once it is back there (section_removed), and
   * those set aside because the published rules had none for it once those resolve there (writing_defaults_scope;
   * while the rules cannot be read, none of these returns). Only demands that return are locked.
   */
  async returnSetAside(db,ctx,workspaceIds) {
    const sections=await rows(db,`SELECT DISTINCT d."workspaceId",d."sectionId",d.payload->>'setAside' AS code,
      w.payload->'sections' @> jsonb_build_array(jsonb_build_object('id',d."sectionId")) AS present
      FROM rssd_demands d JOIN rssd_workspaces w ON w."orgId"=d."orgId" AND w.id=d."workspaceId" WHERE d."orgId"=$1 AND d.state='blocked'
      AND d.payload->>'setAside' IN ('section_removed','writing_defaults_scope') AND d."workspaceId" IN (SELECT jsonb_array_elements_text($2::jsonb))`,ctx.orgId,encoded(workspaceIds));
    const ready=sections.filter(s=>s.code==='section_removed'&&s.present);
    const unruled=this.writingDefaults?sections.filter(s=>s.code==='writing_defaults_scope'):[];
    if(unruled.length){
      let catalog=null;
      try{catalog=await this.writingDefaults.catalog();}catch(e){if(e.code!=='writing_defaults_unavailable')throw e;}
      if(catalog)for(const s of unruled)
        if(await this.writingDefaults.sectionRules(s.workspaceId,s.sectionId,catalog).then(()=>true,e=>{if(e.code!=='writing_defaults_scope')throw e;return false;}))ready.push(s);
    }
    if(!ready.length)return;
    const returned=await rows(db,`UPDATE rssd_demands SET state='queued',generation=generation+1,payload=(payload - 'setAside') || jsonb_build_object('lastError',NULL),
      "updatedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id IN (SELECT id FROM rssd_demands WHERE "orgId"=$1 AND state='blocked'
      AND (payload->>'setAside')||' '||"workspaceId"||'/'||"sectionId" IN (SELECT jsonb_array_elements_text($2::jsonb)) FOR UPDATE SKIP LOCKED) RETURNING id`,
      ctx.orgId,encoded(ready.map(s=>s.code+' '+s.workspaceId+'/'+s.sectionId)));
    if(returned.length)await audit(db,{orgId:ctx.orgId,userId:'center'},'demand.return',{ids:returned.map(row=>row.id)});
  }
  async activeClaim(ctx) {
    if(!ctx.workerId)p.fail('Device authentication required',403);
    return this.transaction(async db=>{
      await this.expireStaleClaims(db,ctx.orgId);
      const claim=await one(db,`SELECT * FROM rssd_demands WHERE "orgId"=$1 AND "workerId"=$2 AND state IN ('claimed','blocked')`,ctx.orgId,ctx.workerId);
      return this.mounts?this.mounts.attach(db,ctx.orgId,claim):claim;
    });
  }
  async changeDemand(ctx,id,input) {
    p.id(id);if(!['release','cancel','blocked','resume'].includes(input.action))p.fail('Invalid demand action');
    return this.transaction(async db=>{
      const demand=await one(db,'SELECT * FROM rssd_demands WHERE "orgId"=$1 AND id=$2 FOR UPDATE',ctx.orgId,id);
      if(!demand)p.fail('Demand not found',404);scope(ctx,demand.workspaceId);
      // A device may withdraw a demand no device holds in a workspace it is authorized for, as it may create
      // and edit one: a queued demand, or one the Center set aside. A store-only translate is withdrawn only by
      // the device that created or last held it.
      const withdraw=input.action==='cancel'&&(demand.state==='queued'||demand.state==='blocked'&&Boolean(demand.payload?.setAside))&&!demand.workerId&&Boolean(ctx.workerId)
        &&(demand.payload?.storeOnly!==true||demand.payload.storeOnlyWorkerId===ctx.workerId);
      if(!ctx.admin && !withdraw && (demand.workerId!==ctx.workerId || demand.claimToken!==input.claimToken))p.fail('Claim no longer belongs to this device',409,'claim_revoked');
      if(withdraw)await this.writable(db,ctx,demand.workspaceId);
      if(['completed','cancelled'].includes(demand.state))p.fail('Demand is already closed',409);
      const clear=['release','cancel'].includes(input.action),state={release:'queued',cancel:'cancelled',blocked:'blocked',resume:'claimed'}[input.action];
      if(!clear&&!demand.workerId)p.fail('Demand is not claimed',409);
      // A demand the Center set aside stops being set aside once it is released or cancelled.
      const {setAside:_aside,...kept}=demand.payload;
      const payload={...kept,lastError:input.action==='blocked'?p.text(input.message,'message',2000):null};
      if(input.action==='resume')payload.claimExpiresAt=new Date(Date.now()+CLAIM_TTL_MS).toISOString();
      const result=await one(db,`UPDATE rssd_demands SET state=$3,"workerId"=$4,"claimToken"=$5,payload=$6::jsonb,
        generation=generation+$7,"updatedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2 RETURNING *`,ctx.orgId,id,state,clear?null:demand.workerId,clear?null:demand.claimToken,encoded(payload),clear?1:0);
      await audit(db,ctx,'demand.'+input.action,{id,generation:result.generation});return safeDemand(result);
    });
  }
  /**
   * Owner-only atomic handoff of a queued store-only translate to another device.
   * Preserves source binding and all metadata; never cancels, never mutates editions/drafts.
   * Compare-and-swap on id + queued + generation + creator; concurrent claim/cancel fails closed.
   * Durable per-requestId fingerprints live in rssd_store_only_transfers so a lost-response replay
   * never re-transfers after a later handoff, and never implies the historical owner is still current.
   */
  async transferStoreOnlyOwnership(ctx, id, input = {}) {
    admin(ctx);
    p.id(id);
    const requestId = p.id(input.requestId);
    const expectedGeneration = p.integer(input.expectedGeneration, 'expectedGeneration', 0);
    const expectedStoreOnlyWorkerId = p.id(input.expectedStoreOnlyWorkerId);
    const toWorkerId = p.id(input.toWorkerId);
    if (input.expectedState != null && input.expectedState !== 'queued') {
      p.fail('Only queued store-only demands can transfer', 400, 'invalid_request');
    }
    if (expectedStoreOnlyWorkerId === toWorkerId) {
      p.fail('toWorkerId must differ from expectedStoreOnlyWorkerId', 400, 'invalid_request');
    }
    const fingerprint = p.hash({
      demandId: id,
      expectedGeneration,
      expectedStoreOnlyWorkerId,
      toWorkerId,
      expectedState: 'queued',
    });
    return this.transaction(async db => {
      // Serialize by requestId then demandId (fixed order) so concurrent reuse of one
      // requestId across demands cannot race past the receipt lookup into a raw 23505.
      await lock(db, ctx.orgId + ':store-only-transfer-request:' + requestId);
      await lock(db, ctx.orgId + ':store-only-transfer:' + id);
      const demand = await one(db, 'SELECT * FROM rssd_demands WHERE "orgId"=$1 AND id=$2 FOR UPDATE', ctx.orgId, id);
      if (!demand) p.fail('Demand not found', 404, 'not_found');
      scope(ctx, demand.workspaceId);
      if (!isStoreOnlyPayload(demand.payload)) p.fail('Demand is not a store-only translate', 409, 'not_store_only');

      const prior = await one(db,
        'SELECT * FROM rssd_store_only_transfers WHERE "orgId"=$1 AND "requestId"=$2',
        ctx.orgId, requestId);
      if (prior) {
        if (prior.demandId !== id) p.fail('Transfer request belongs to another demand', 409, 'request_conflict');
        if (prior.payloadHash !== fingerprint) {
          p.fail('Transfer request identity was reused with different content', 409, 'request_conflict');
        }
        const live = {
          demandId: demand.id,
          state: demand.state,
          generation: demand.generation,
          storeOnlyWorkerId: demand.payload.storeOnlyWorkerId || null,
          workerId: demand.workerId || null,
        };
        return {
          status: 'existing',
          replay: true,
          demand: prior.result.demand,
          liveOwnership: live,
        };
      }

      if (demand.state !== 'queued' || demand.workerId) {
        p.fail('Demand is not queued for transfer', 409, demand.state === 'claimed' || demand.state === 'blocked' ? 'claim_conflict' : 'not_queued');
      }
      if (['completed', 'cancelled'].includes(demand.state)) p.fail('Demand is already closed', 409);
      if (demand.generation !== expectedGeneration) {
        p.fail('Demand generation changed', 409, 'revision_conflict');
      }
      if (demand.payload.storeOnlyWorkerId !== expectedStoreOnlyWorkerId) {
        p.fail('Store-only creator does not match', 409, 'ownership_conflict');
      }

      const target = await one(db,
        'SELECT "orgId",id,"workspaceIds","allWorkspaces","revokedAt" FROM rssd_workers WHERE "orgId"=$1 AND id=$2',
        ctx.orgId, toWorkerId);
      if (!target || target.revokedAt) p.fail('Target device not found', 404, 'not_found');
      if (!(await this.workerWorkspaces(db, target)).includes(demand.workspaceId)) {
        p.fail('Target device lacks workspace access', 403, 'forbidden');
      }

      const sourceBefore = demand.payload.source;
      const sourceHashBefore = demand.payload.sourceHash;
      const titleBefore = demand.title;
      const payload = {
        ...demand.payload,
        storeOnly: true,
        storeOnlyWorkerId: toWorkerId,
        lastTransferRequestId: requestId,
        transferredFromWorkerId: expectedStoreOnlyWorkerId,
        transferredAt: new Date().toISOString(),
      };
      // Refuse any accidental source rebind in this path.
      if (!isDeepStrictEqual(payload.source, sourceBefore) || payload.sourceHash !== sourceHashBefore) {
        p.fail('Transfer must preserve source binding', 500, 'identity_conflict');
      }

      const result = await one(db, `UPDATE rssd_demands SET payload=$4::jsonb, generation=generation+1, "updatedAt"=CURRENT_TIMESTAMP
        WHERE "orgId"=$1 AND id=$2 AND state='queued' AND "workerId" IS NULL AND generation=$3
          AND payload->>'storeOnly'='true' AND payload->>'storeOnlyWorkerId'=$5
        RETURNING *`,
        ctx.orgId, id, expectedGeneration, encoded(payload), expectedStoreOnlyWorkerId);
      if (!result) p.fail('Demand changed during transfer', 409, 'revision_conflict');
      if (result.title !== titleBefore || !isDeepStrictEqual(result.payload.source, sourceBefore) || result.payload.sourceHash !== sourceHashBefore) {
        p.fail('Transfer must preserve demand identity', 500, 'identity_conflict');
      }
      const receipt = {
        status: 'transferred',
        replay: false,
        demand: safeDemand(result),
        liveOwnership: {
          demandId: result.id,
          state: result.state,
          generation: result.generation,
          storeOnlyWorkerId: result.payload.storeOnlyWorkerId,
          workerId: result.workerId || null,
        },
      };
      // ON CONFLICT DO NOTHING keeps the transaction usable (no 23505 → 25P02).
      // An empty RETURNING means another committed receipt won; fail closed so the
      // demand UPDATE above rolls back with the rest of this transaction.
      const inserted = await one(db, `INSERT INTO rssd_store_only_transfers ("orgId","requestId","demandId","payloadHash",result)
        VALUES ($1,$2,$3,$4,$5::jsonb)
        ON CONFLICT ("orgId","requestId") DO NOTHING
        RETURNING "requestId"`, ctx.orgId, requestId, id, fingerprint, encoded(receipt));
      if (!inserted) {
        const raced = await one(db,
          'SELECT * FROM rssd_store_only_transfers WHERE "orgId"=$1 AND "requestId"=$2',
          ctx.orgId, requestId);
        if (raced && raced.demandId !== id) {
          p.fail('Transfer request belongs to another demand', 409, 'request_conflict');
        }
        p.fail('Transfer request identity was reused with different content', 409, 'request_conflict');
      }
      await audit(db, ctx, 'demand.transfer_store_only', {
        id, requestId, generation: result.generation,
        fromWorkerId: expectedStoreOnlyWorkerId, toWorkerId,
        source: result.payload.source, sourceHash: result.payload.sourceHash,
      });
      return receipt;
    });
  }
  async work(ctx,id) {
    p.id(id);const work=await one(this.db,'SELECT * FROM rssd_works WHERE "orgId"=$1 AND id=$2',ctx.orgId,id);
    if(!work)p.fail('Work not found',404,'not_found');scope(ctx,work.workspaceId);
    const editions=await rows(this.db,`SELECT DISTINCT ON (locale) locale,revision,payload,hash,"createdAt" FROM rssd_editions
      WHERE "orgId"=$1 AND "workId"=$2 ORDER BY locale,revision DESC`,ctx.orgId,id);
    return {...work,editions};
  }
  async works(ctx,{workspaceId,search='',limit=100,offset=0}={}) {
    if(workspaceId)scope(ctx,p.id(workspaceId));limit=pageNumber(limit,'limit',1,200);offset=pageNumber(offset,'offset',0,1000000);p.text(search,'search',500,true);
    return rows(this.db,`SELECT w.*,COALESCE(e.editions,'[]'::jsonb) AS editions FROM rssd_works w LEFT JOIN LATERAL
      (SELECT jsonb_agg(jsonb_build_object('locale',x.locale,'revision',x.revision,'title',x.payload->>'title','hash',x.hash)) AS editions,
        bool_or(x.payload->>'title' ILIKE '%' || $4 || '%' OR x.payload->>'bodyMarkdown' ILIKE '%' || $4 || '%') AS matches FROM
      (SELECT DISTINCT ON (locale) locale,revision,payload,hash FROM rssd_editions WHERE "orgId"=w."orgId" AND "workId"=w.id ORDER BY locale,revision DESC) x) e ON true
      WHERE w."orgId"=$1 AND ($2::text IS NULL OR w."workspaceId"=$2)
      AND ($3::jsonb IS NULL OR w."workspaceId" IN (SELECT jsonb_array_elements_text($3::jsonb)))
      AND ($4='' OR e.matches) ORDER BY w."updatedAt" DESC,w.id LIMIT $5 OFFSET $6`,ctx.orgId,workspaceId||null,ctx.workspaceIds===null?null:encoded(ctx.workspaceIds),search,limit,offset);
  }
  async edition(ctx,workId,locale,revision) {
    await this.work(ctx,workId);p.locale(locale);p.integer(revision,'revision',1);
    const row=await one(this.db,'SELECT locale,revision,payload,hash,"createdAt" FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 AND revision=$4',ctx.orgId,workId,locale,revision);
    if(!row)p.fail('Edition revision not found',404,'not_found');return row;
  }
  // Delivery rules for a publishing edition whose claim froze none, or that has no claim; see
  // validatePublicDelivery. A section the published rules do not cover has nothing to be held to, and
  // neither has any section while no rules are published.
  async checkPublicDelivery(db,ctx,value,edition){
    if(!this.writingDefaults)return;
    let baseline;
    try{baseline=await this.writingDefaults.sectionRules(value.workspaceId,value.sectionId);}
    catch(error){if(['writing_defaults_scope','writing_defaults_unavailable'].includes(error.code))return;throw error;}
    const published=await one(db,`SELECT e.payload->>'bodyMarkdown' AS body FROM rssd_editions e WHERE e."orgId"=$1 AND e."workId"=$2 AND e.locale=$3
      AND EXISTS (SELECT 1 FROM rssd_publications p WHERE p."orgId"=e."orgId" AND p."workId"=e."workId" AND p.locale=e.locale AND p.revision=e.revision)
      ORDER BY e.revision DESC LIMIT 1`,ctx.orgId,value.workId,edition.locale);
    validatePublicDelivery(edition,baseline,published?.body);
  }
  async submit(ctx,input,{publish=true}={}) {
    const value=p.submission(input);scope(ctx,value.workspaceId);
    return this.transaction(async db=>{
      await lock(db,ctx.orgId+':request:'+value.requestId);
      let storeOnlyDemand=false;
      if(value.demandId){
        const peek=await one(db,'SELECT payload FROM rssd_demands WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.demandId);
        storeOnlyDemand=isStoreOnlyPayload(peek?.payload);
      }
      const fingerprint=p.hash(storeOnlyDemand?{storeOnly:true,value}:{publish,value});
      const previous=await one(db,'SELECT * FROM rssd_submissions WHERE "orgId"=$1 AND "requestId"=$2',ctx.orgId,value.requestId);
      if(previous){
        if(!canReadStoreOnlyReceipt(ctx,previous.result))p.fail('Submission not found',404,'not_found');
        if(previous.payloadHash!==fingerprint)p.fail('Request identity was reused with different content',409,'request_conflict');
        return previous.result;
      }
      // Check revocation inside the transaction, not only at the HTTP boundary.
      if(ctx.workerId){const worker=await one(db,'SELECT id FROM rssd_workers WHERE "orgId"=$1 AND id=$2 AND "revokedAt" IS NULL',ctx.orgId,ctx.workerId);if(!worker)p.fail('Device revoked',401);}
      await this.expireStaleClaims(db,ctx.orgId);
      const {section}=await this.workSection(db,ctx,value.workspaceId,value.sectionId,value.workId);
      await this.writable(db,ctx,value.workspaceId);
      let policy=section.policy,demand=null;
      if(value.demandId){
        demand=await one(db,'SELECT * FROM rssd_demands WHERE "orgId"=$1 AND id=$2 FOR UPDATE',ctx.orgId,value.demandId);
        if(!demand || !['claimed','blocked'].includes(demand.state) || demand.workerId!==ctx.workerId || demand.claimToken!==value.claimToken)p.fail('Claim no longer belongs to this device',409,'claim_revoked');
        if(demand.workspaceId!==value.workspaceId||demand.sectionId!==value.sectionId)p.fail('Submission does not match the claimed demand',409);
        if(demand.payload.source && demand.payload.source.workId!==value.workId)p.fail('Update or translation must retain the source work identity',409);
        if(demand.payload.workId && demand.payload.workId!==value.workId)p.fail('Language editions must retain the original submission work identity',409);
        policy=demand.payload.policy;
        // A new work of a section whose frozen policy names a persona carries that persona's name as its
        // byline and its ID in the edition's private metadata. Translations and updates keep the byline of
        // the edition they came from, so they are not checked here.
        // A claim that froze a voice decision is checked against that instead: the preset that wrote is
        // recorded privately, and the founder signs only where the section says so.
        const presetRecord=demand.payload.personaRecordVersion===2,voiceDecision=demand.payload.voiceDecision;
        if(voiceDecision && (demand.kind==='write' || (presetRecord && voiceDecision.state==='chosen'))){
          if(!this.mounts)p.fail('This Center has no persona library',409,'voice_conflict');
          const settled=await this.mounts.checkSubmission(voiceDecision,value.editions,{presetRecord});
          if(settled!==demand.payload.voiceDecision){
            demand.payload={...demand.payload,voiceDecision:settled};
            await execute(db,'UPDATE rssd_demands SET payload=$3::jsonb WHERE "orgId"=$1 AND id=$2',ctx.orgId,demand.id,encoded(demand.payload));
          }
        }else if(demand.kind==='write'&&policy?.persona){
          for(const edition of value.editions){
            if(edition.metadata?.author!==policy.persona.name||edition.metadata?.persona?.id!==policy.persona.id)
              p.fail('This section is signed by '+policy.persona.name+'; the '+edition.locale+' edition carries another byline',409,'byline_conflict');
          }
        }
        storeOnlyDemand=isStoreOnlyPayload(demand.payload);
        if(storeOnlyDemand){
          if(demand.payload.storeOnlyWorkerId!==ctx.workerId)p.fail('Store-only demand belongs to another device',403,'forbidden');
          if(value.editions.some(edition=>edition.locale!=='en'))p.fail('Store-only translate must submit English only',409,'source_conflict');
        }
        if(demand.kind==='translate'){
          if(value.editions.some(edition=>edition.locale===demand.payload.source.locale))p.fail('Translation must not rewrite the source edition',409,'source_conflict');
          const bound=demand.payload.source;
          const sourceEdition=await one(db,'SELECT revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 AND revision=$4',ctx.orgId,bound.workId,bound.locale,bound.revision);
          if(!sourceEdition)p.fail('Translation source revision not found',409,'source_conflict');
          if(demand.payload.sourceHash && sourceEdition.hash!==demand.payload.sourceHash)p.fail('Translation source fingerprint changed',409,'source_conflict');
          const head=await one(db,'SELECT revision FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 ORDER BY revision DESC LIMIT 1',ctx.orgId,bound.workId,bound.locale);
          if((head?.revision||0)!==bound.revision)p.fail('Translation source has a newer revision',409,'source_conflict');
        }
      }
      const writePublications=publish && !storeOnlyDemand;
      const completeDemand=Boolean(demand) && (publish || storeOnlyDemand);
      if(!storeOnlyDemand){
        const openStoreOnly=await one(db,`SELECT id FROM rssd_demands WHERE "orgId"=$1 AND kind='translate' AND state IN ('queued','claimed','blocked')
          AND payload->>'storeOnly'='true' AND payload->'source'->>'workId'=$2 LIMIT 1`,ctx.orgId,value.workId);
        if(openStoreOnly)p.fail('An open store-only translate forbids other writes to this work',409,'store_only_conflict');
      }
      await lock(db,ctx.orgId+':work:'+value.workId);
      const work=await one(db,'SELECT * FROM rssd_works WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.workId);
      if(work&&(work.workspaceId!==value.workspaceId||work.sectionId!==value.sectionId))p.fail('Work belongs to a different workspace or section',409,'identity_conflict');
      const result={requestId:value.requestId,workId:value.workId,workspaceId:value.workspaceId,status:(writePublications||storeOnlyDemand)?'accepted':'draft_saved',editions:[],publicationIds:[],...(storeOnlyDemand?{storeOnly:true,storeOnlyWorkerId:ctx.workerId}:{})};
      for(const edition of value.editions){
        if(writePublications){
          if(demand?.payload?.writingDefaults)validateWritingDelivery(edition,demand.payload.writingDefaults,demand.payload.images);
          else await this.checkPublicDelivery(db,ctx,value,edition);
        }
        // A pending card update changes only the live revision's card set, so a draft may be saved beside it.
        const action=await one(db,`SELECT id FROM rssd_editorial_actions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 AND state IN ('queued','dispatching') AND (action<>'cards' OR $4::boolean) LIMIT 1`,ctx.orgId,value.workId,edition.locale,writePublications);
        if(action)p.fail('A website visibility action is in progress; retain the local result until its receipt settles',409,'publication_pending');
        const visibility=await one(db,'SELECT visibility FROM rssd_editorial_states WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3',ctx.orgId,value.workId,edition.locale);
        if(visibility?.visibility==='deleted')p.fail('This edition was deleted; restore it explicitly before editing',409,'edition_deleted');
        if(writePublications&&visibility?.visibility==='withdrawn')p.fail('This website edition is withdrawn; explicitly publish or restore it through a visibility action',409,'edition_withdrawn');
        const deleted=await one(db,'SELECT "documentId" FROM rssd_legacy_documents WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 AND "deletedAt" IS NOT NULL',ctx.orgId,value.workId,edition.locale);
        if(deleted&&!visibility)p.fail('This historical edition was deleted; restore it explicitly before editing',409,'edition_deleted');
        if(demand?.kind==='translate' && (!edition.translationOf || p.hash(edition.translationOf)!==p.hash(demand.payload.source)))p.fail('Translation must identify the requested source revision',409,'source_conflict');
        const head=await one(db,'SELECT revision FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 ORDER BY revision DESC LIMIT 1',ctx.orgId,value.workId,edition.locale);
        if((head?.revision||0)!==value.baseRevisions[edition.locale])p.fail('Edition changed; keep local changes and reload',409,'revision_conflict');
        for(const mediaId of p.referencedMediaIds(edition.bodyMarkdown)){if(!edition.media.some(item=>item.id===mediaId))p.fail('Article references media missing from its edition manifest',400,'missing_media');}
        for(const media of edition.media){
          const own=await one(db,'SELECT id,"workspaceId" FROM rssd_media WHERE "orgId"=$1 AND id=$2',ctx.orgId,media.id);
          if(own&&own.workspaceId!==value.workspaceId)p.fail('Media belongs to another workspace',403,'invalid_media');
          const found=own||await one(db,'SELECT id FROM "Media" WHERE "organizationId"=$1 AND id=$2 AND "deletedAt" IS NULL',ctx.orgId,media.id);if(!found)p.fail('Media not found in this organization',400,'invalid_media');
        }
        if(edition.translationOf){
          if(edition.translationOf.workId!==value.workId || edition.translationOf.locale===edition.locale)p.fail('Invalid translation source');
          const sourceInPacket=value.editions.find(e=>e.locale===edition.translationOf.locale);
          const source=sourceInPacket&&value.baseRevisions[sourceInPacket.locale]+1===edition.translationOf.revision || await one(db,'SELECT revision FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 AND revision=$4',ctx.orgId,value.workId,edition.translationOf.locale,edition.translationOf.revision);
          if(!source)p.fail('Translation source revision not found',409,'source_conflict');
        }
        const revision=(head?.revision||0)+1,hash=p.hash(edition);
        await execute(db,'INSERT INTO rssd_editions ("orgId","workId",locale,revision,payload,hash) VALUES ($1,$2,$3,$4,$5::jsonb,$6)',ctx.orgId,value.workId,edition.locale,revision,encoded(edition),hash);
        result.editions.push({locale:edition.locale,revision,hash});
        if(writePublications)for(const target of policy.targets.filter(t=>t.locale===edition.locale)){
          const publicationId=randomUUID();
          await execute(db,`INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",payload)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,ctx.orgId,publicationId,value.workId,value.workspaceId,edition.locale,revision,target.destinationId,encoded({edition,sectionId:value.sectionId,policyVersion:policy.version,hash}));
          result.publicationIds.push(publicationId);
        }
      }
      await execute(db,`INSERT INTO rssd_works ("orgId",id,"workspaceId","sectionId") VALUES ($1,$2,$3,$4)
        ON CONFLICT ("orgId",id) DO UPDATE SET "updatedAt"=CURRENT_TIMESTAMP`,ctx.orgId,value.workId,value.workspaceId,value.sectionId);
      if(completeDemand){
        const submittedLocales=new Set([...(demand.payload.submittedLocales||[]),...value.editions.map(e=>e.locale)]);
        const completed=demand.payload.requiredLocales.every(l=>submittedLocales.has(l));
        await execute(db,`UPDATE rssd_demands SET state=$3,payload=$4::jsonb,"updatedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2`,ctx.orgId,demand.id,completed?'completed':'claimed',encoded({...demand.payload,submittedLocales:[...submittedLocales],workId:value.workId}));
        result.demandState=completed?'completed':'claimed';
      }
      await execute(db,'INSERT INTO rssd_submissions ("orgId","requestId","payloadHash","workspaceId","workId",result) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',ctx.orgId,value.requestId,fingerprint,value.workspaceId,value.workId,encoded(result));
      await audit(db,ctx,(writePublications||storeOnlyDemand)?'work.submit':'work.save',{workId:value.workId,requestId:value.requestId,editions:result.editions,storeOnly:storeOnlyDemand||undefined});
      return result;
    });
  }
  async submissionStatus(ctx,requestId) {
    p.id(requestId);const row=await one(this.db,'SELECT "workspaceId",result FROM rssd_submissions WHERE "orgId"=$1 AND "requestId"=$2',ctx.orgId,requestId);
    if(!row)p.fail('Submission not found',404,'not_found');scope(ctx,row.workspaceId);
    if(!canReadStoreOnlyReceipt(ctx,row.result))p.fail('Submission not found',404,'not_found');
    return row.result;
  }
  async publications(ctx,{workspaceId,limit=100,offset=0}={}) {
    if(workspaceId)scope(ctx,p.id(workspaceId));limit=pageNumber(limit,'limit',1,200);offset=pageNumber(offset,'offset',0,1000000);
    return rows(this.db,`SELECT id,"workId","workspaceId",locale,revision,"destinationId",state,receipt,error,attempts,"createdAt","updatedAt",payload->'edition'->>'title' AS title
      FROM rssd_publications WHERE "orgId"=$1 AND ($2::text IS NULL OR "workspaceId"=$2)
      AND ($3::jsonb IS NULL OR "workspaceId" IN (SELECT jsonb_array_elements_text($3::jsonb))) ORDER BY "createdAt" DESC,id LIMIT $4 OFFSET $5`,ctx.orgId,workspaceId||null,ctx.workspaceIds===null?null:encoded(ctx.workspaceIds),limit,offset);
  }
}
module.exports={RssdStore,scope,admin,schedulingGranted,CLAIM_TTL_MS};
