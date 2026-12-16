'use strict';
// Serves only a compiled public GitHub rule bundle, never workspace data.
const {readFile,writeFile,mkdir,rename}=require('node:fs/promises');
const {dirname,join}=require('node:path');
const {randomUUID}=require('node:crypto');
const rules=require('./writing-defaults-v1.cjs');
const {ProtocolError}=require('./protocol.cjs');
class WritingDefaults {
 constructor({file=process.env.RSSD_WRITING_DEFAULTS_FILE||'/config/rssd-writing-defaults/active.json'}={}){this.file=file;}
 async catalog(){
  try{const bytes=await readFile(this.file);if(bytes.length>1000000)throw Error('size');return rules.catalog(JSON.parse(bytes));}
  catch{throw new ProtocolError('Published writing defaults are unavailable',503,'writing_defaults_unavailable');}
 }
 async resolve(workspaceId,sectionId){
  try{return rules.resolve(await this.catalog(),workspaceId,sectionId);}
  catch(e){if(e.status)throw e;throw new ProtocolError('Enabled writing scope not found',404,'writing_defaults_scope');}
 }
 // The rules a write claim in this section would freeze now, from the active catalog, or from `catalog` when the
 // caller has read it. A section that catalog does not enable, or whose rules there do not resolve, fails with
 // writing_defaults_scope (409): no write demand in it could be claimed.
 async sectionRules(workspaceId,sectionId,catalog){
  const c=catalog||await this.catalog(),name=workspaceId+'/'+sectionId;
  if(!c.workspaces.find(w=>w.workspaceId===workspaceId)?.sections.some(s=>s.id===sectionId))throw new ProtocolError('Section '+name+' has no enabled writing defaults in the published catalog '+c.version,409,'writing_defaults_scope');
  try{return rules.resolve(c,workspaceId,sectionId);}
  catch(e){throw new ProtocolError('Writing defaults for section '+name+' in the published catalog '+c.version+' do not resolve: '+e.message,409,'writing_defaults_scope');}
 }
 async freeze(demand){
  // A demand keeps the rules an earlier claim froze. Translations and updates continue existing work, and a
  // write demand that has already delivered an edition continues under the contract that edition was written
  // to: both stay without rules. Any other write claim freezes the current rules, including a demand released
  // or expired after an earlier claim that predates frozen rules, since nothing was delivered under that claim.
  // Rules that cannot be frozen fail with writing_defaults_scope (see sectionRules) or, where the rules an
  // earlier claim froze no longer validate, with writing_defaults_invalid (409).
  if(demand.payload?.writingDefaults){
   try{return rules.snapshot(demand.payload.writingDefaults,{workspaceId:demand.workspaceId,sectionId:demand.sectionId});}
   catch(e){throw new ProtocolError('Writing defaults this demand froze on an earlier claim no longer validate: '+e.message,409,'writing_defaults_invalid');}
  }
  if(demand.kind!=='write'||demand.payload?.submittedLocales?.length)return null;
  return this.sectionRules(demand.workspaceId,demand.sectionId);
 }
}
// `ordered` is the demand's own picture adjustment (its `images`), if it sets one. Only the order may make a
// task adjustment to pictures: a delivery that records one must record exactly the order's. A delivery that
// records none, from a writer that predates the field, is still held to the order's pictures.
function validateWritingDelivery(edition,baseline,ordered){
 if(!baseline)return;
 const n=edition.metadata?.notebook,ref=edition.metadata?.writingDefaults;
 if(ref?.baselineHash!==baseline.hash||ref?.catalogHash!==baseline.catalogHash||ref?.sourceCommit!==baseline.source.commit)throw new ProtocolError('Writing baseline does not match the original claim',409,'writing_defaults_conflict');
 const task=ref.adjustmentOrigin==='task';
 if(task&&rules.canonical(ref.imageAdjustment??null)!==rules.canonical(ordered??null))throw new ProtocolError('A task picture adjustment must be the one the order set',409,'writing_defaults_conflict');
 const images=ordered&&!task?{...ref.imageAdjustment,...ordered}:ref.imageAdjustment;
 let effective;try{effective=rules.compose(baseline,{origin:ordered?'task':ref.adjustmentOrigin||'local',...(images?{images}:{}),...(ref.bodyLengthAdjustment?{bodyLength:ref.bodyLengthAdjustment}:{})});}catch{throw new ProtocolError('Writing adjustment is invalid',400,'writing_defaults_conflict');}
 const issues=rules.deliveryIssues(n,effective);
 for(const b of n?.blocks||[])if(b.type==='image'&&b.state==='ready'&&!edition.bodyMarkdown.includes(b.text))issues.push('Notebook image is absent from public body');
 if(issues.length)throw new ProtocolError(issues.join('; '),400,'writing_delivery_incomplete');
}
// For a publishing edition no claim froze rules for: an edit made outside a claim, a translation, an update.
// Such an edition carries the notebook of an earlier revision or none, so the picture rules are read from its
// public Markdown, against the section's current rules. `published` is the body of the last revision of this
// edition that went out for publication, if any: a problem that revision already had is let through, so a
// work written before these rules can still be corrected; only what this revision adds is refused. A work
// with no such revision is checked in full. A translation's alt length is not checked: the range is
// written for Chinese.
function validatePublicDelivery(edition,baseline,published){
 let effective;
 try{effective=rules.compose(baseline,edition.metadata?.workType==='note'?{workType:'note'}:{});}
 catch{effective=rules.compose(baseline);}
 const options={altLength:!edition.translationOf},issues=rules.markdownDeliveryIssues(edition.bodyMarkdown,effective,options);
 const kept=new Set(typeof published==='string'?rules.markdownDeliveryIssues(published,effective,options):[]);
 const added=issues.filter(issue=>!kept.has(issue));
 if(added.length)throw new ProtocolError(added.join('; '),400,'writing_delivery_incomplete');
}
async function publish(file,target){
 const bytes=await readFile(file);if(bytes.length>1000000)throw Error('Writing catalog is too large');
 const value=rules.catalog(JSON.parse(bytes));await mkdir(dirname(target),{recursive:true});
 const archive=join(dirname(target),value.hash+'.json');
 try{const old=await readFile(archive,'utf8');if(rules.hash(JSON.parse(old))!==rules.hash(value))throw Error('Immutable writing version changed');}
 catch(e){if(e.code!=='ENOENT')throw e;await writeFile(archive,JSON.stringify(value)+'\n',{flag:'wx',mode:0o644});}
 const temporary=target+'.'+randomUUID()+'.tmp';await writeFile(temporary,JSON.stringify(value)+'\n',{flag:'wx',mode:0o644});await rename(temporary,target);
 return {version:value.version,catalogHash:value.hash,source:value.source};
}
module.exports={WritingDefaults,publish,validateWritingDelivery,validatePublicDelivery};
if(require.main===module){const [, ,cmd,input,target]=process.argv;if(cmd!=='publish'||!input||!target){console.error('Usage: node writing-defaults.cjs publish <catalog.json> <active.json>');process.exitCode=1;}else publish(input,target).then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});}
