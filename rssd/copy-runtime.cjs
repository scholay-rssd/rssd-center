const {mkdirSync,copyFileSync,readdirSync} = require('node:fs');
const {join} = require('node:path');
// fs.cpSync currently crashes the bundled Windows Node runtime on these
// directories. The build owns two small source closures; copy regular entries
// explicitly and reject symlinks instead of following external workspace data.
function copyDirectory(source,target){
 mkdirSync(target,{recursive:true});
 for(const entry of readdirSync(source,{withFileTypes:true})){
  if(entry.isDirectory())copyDirectory(join(source,entry.name),join(target,entry.name));
  else if(entry.isFile())copyFileSync(join(source,entry.name),join(target,entry.name));
  else throw Error('Runtime source contains a non-regular entry: '+entry.name);
 }
}
const target=join(__dirname,'../apps/backend/dist/rssd');mkdirSync(target,{recursive:true});
for(const file of ['writing-defaults.cjs','writing-defaults-v1.cjs'])copyFileSync(join(__dirname,file),join(target,file));
copyFileSync(join(__dirname,'obsidian-plugin-releases.cjs'),join(target,'obsidian-plugin-releases.cjs'));
copyFileSync(join(__dirname,'body-parsers.cjs'),join(target,'body-parsers.cjs'));
copyFileSync(join(__dirname,'device-auth.cjs'),join(target,'device-auth.cjs'));
for(const file of ['protocol.cjs','protocol.source.json','rssd-v1.cjs','rssd-media.cjs','rssd-record.cjs','publication.cjs','store.cjs','coordination.cjs','mcp.cjs','publisher.cjs','discourse.cjs','postiz.cjs','owner-context.cjs','media.cjs','migration.cjs','migration-cli.cjs','health.cjs','connectors.cjs','site-metrics.cjs','hot.cjs','minicod.cjs','guestbook.cjs','guestbook-cli.cjs','schema.sql','existing-site-publish.cjs','ops-messages.cjs'])copyFileSync(join(__dirname,file),join(target,file));
for(const file of ['labels.cjs','labels-schedule.cjs','connector-loop.cjs'])copyFileSync(join(__dirname,file),join(target,file));
copyDirectory(join(__dirname,'legacy-labels'),join(target,'legacy-labels'));
for(const file of ['mounts.cjs','persona-voice.mjs','sources.cjs','source-activity.cjs'])copyFileSync(join(__dirname,file),join(target,file));
for(const file of ['external-posts.cjs','external-posts.mjs'])copyFileSync(join(__dirname,file),join(target,file));
for(const file of ['annotations.cjs','annotation-forms.mjs','annotation-forms.json','work-types.mjs','writing-column-families.json'])copyFileSync(join(__dirname,file),join(target,file));
for(const file of ['community.cjs','community-engine.mjs','topic-repeat.mjs'])copyFileSync(join(__dirname,file),join(target,file));
for(const file of ['site-services.cjs','site-ai.cjs','site-accounts.cjs','site-devices.cjs','site-events.cjs','site-relay.cjs','site-storage.cjs','site-records.cjs','site-compliance.cjs','site-payments.cjs','platform-waffo.cjs','content-refusal.cjs','platform-linuxdo.cjs','mail.cjs'])copyFileSync(join(__dirname,file),join(target,file));
copyFileSync(join(__dirname,'editorial.cjs'),join(target,'editorial.cjs'));
copyFileSync(join(__dirname,'renditions.cjs'),join(target,'renditions.cjs'));
copyFileSync(join(__dirname,'editorial-actions.cjs'),join(target,'editorial-actions.cjs'));
for(const file of ['structured-draft.cjs','staged-drafts.cjs','staged-reconcile.cjs'])copyFileSync(join(__dirname,file),join(target,file));
copyDirectory(join(__dirname,'community-public'),join(target,'community-public'));
