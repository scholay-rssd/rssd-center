'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {mkdtemp,writeFile,readFile,rm}=require('node:fs/promises'),{tmpdir}=require('node:os'),{join}=require('node:path');
const rules=require('./writing-defaults-v1.cjs');
const {WritingDefaults,publish,validateWritingDelivery,validatePublicDelivery}=require('./writing-defaults.cjs');
function fixture(version='fixture.1'){
 const content='Synthetic writing instructions',policy='Synthetic public/private protocol';
 const body={schemaVersion:1,version,source:{repository:'scholay-rssd/rssd',commit:'a'.repeat(40),files:[{path:'contracts/fixture.cjs',sha256:'b'.repeat(64)}]},writingPolicy:{version:'fixture',instructions:policy,sha256:rules.textHash(policy)},skills:[{id:'fixture-skill',name:'fixture-skill',version,content,contentHash:rules.textHash(content)}],references:[{path:'fixture/images.md',content,contentHash:rules.textHash(content)}],workspaces:[{workspaceId:'fixture',siteId:'fixture',name:'Synthetic fixture',sections:[{id:'section',name:'Section',mode:'design',familyId:'visual',scope:'Describe the actual fixture',requiredElements:['actual object'],skillIds:['fixture-skill'],referencePaths:['fixture/images.md'],images:{minimum:1,sourceMode:'actual-object',dataFigures:'computed-only'}}]}]};return {...body,hash:rules.hash(body)};
}
test('publishing is atomic and retains immutable catalogs; an old claim keeps its original baseline',async t=>{
 const root=await mkdtemp(join(tmpdir(),'center-writing-'));t.after(()=>rm(root,{recursive:true,force:true}));const input=join(root,'input.json'),active=join(root,'active.json'),service=new WritingDefaults({file:active});
 await assert.rejects(service.catalog(),e=>e.status===503);
 await writeFile(input,JSON.stringify(fixture()));const first=await publish(input,active);assert.equal((await service.catalog()).hash,first.catalogHash);
 const demand={workspaceId:'fixture',sectionId:'section',kind:'write',generation:0,payload:{}};const baseline=await service.freeze(demand);
 await writeFile(input,JSON.stringify(fixture('fixture.2')));await publish(input,active);
 assert.notEqual((await service.freeze(demand)).hash,baseline.hash);
 assert.equal((await service.freeze({...demand,generation:1,payload:{writingDefaults:baseline}})).hash,baseline.hash);
 // Claimed before rules existed, then released or expired with nothing delivered: the next claim freezes the current rules.
 assert.equal((await service.freeze({...demand,generation:1})).hash,(await service.freeze(demand)).hash);
 // Part of the demand was delivered without rules; finishing it keeps that contract. Continuations never freeze.
 assert.equal(await service.freeze({...demand,generation:1,payload:{submittedLocales:['zh-CN'],workId:'work-1'}}),null);
 assert.equal(await service.freeze({...demand,kind:'translate'}),null);
 assert.equal(JSON.parse(await readFile(join(root,first.catalogHash+'.json'))).hash,first.catalogHash);
 await assert.rejects(service.resolve('fixture','retired'),e=>e.status===404);
 // A section the catalog does not enable has no rules to freeze, nor have rules frozen earlier that no longer validate.
 const current=await service.sectionRules('fixture','section');assert.equal(current.sectionId,'section');assert.equal(current.version,'fixture.2');
 await assert.rejects(service.sectionRules('fixture','retired'),e=>e.status===409&&e.code==='writing_defaults_scope'&&e.message.includes('fixture/retired')&&e.message.includes('fixture.2'));
 await assert.rejects(service.freeze({...demand,sectionId:'retired'}),{status:409,code:'writing_defaults_scope'});
 await assert.rejects(service.freeze({...demand,generation:1,payload:{writingDefaults:{...baseline,instructions:'Edited after the claim'}}}),{status:409,code:'writing_defaults_invalid'});
 await assert.rejects(service.freeze({...demand,sectionId:'retired',generation:1,payload:{writingDefaults:baseline}}),{status:409,code:'writing_defaults_invalid'});
 // Nor has a section the catalog lists with rules that do not resolve: here a skill named twice, which publishing accepts.
 const {hash:_,...broken}=fixture('fixture.3');broken.workspaces[0].sections[0].skillIds=['fixture-skill','fixture-skill'];
 await writeFile(input,JSON.stringify({...broken,hash:rules.hash(broken)}));await publish(input,active);
 await assert.rejects(service.sectionRules('fixture','section'),e=>e.status===409&&e.code==='writing_defaults_scope'&&/fixture\/section .*fixture\.3 do not resolve: 写作技能重复/.test(e.message));
 await assert.rejects(service.freeze(demand),{status:409,code:'writing_defaults_scope'});
});
test('a new writing delivery needs its actual baseline and a captioned image in the public body',()=>{
 const b=rules.resolve(fixture(),'fixture','section'),ref={baselineHash:b.hash,catalogHash:b.catalogHash,sourceCommit:b.source.commit};
 const edition={bodyMarkdown:'Synthetic text',metadata:{writingDefaults:ref,notebook:{blocks:[]}}};
 assert.throws(()=>validateWritingDelivery(edition,b),e=>e.code==='writing_delivery_incomplete');
 edition.metadata.notebook.blocks=[{id:'image',type:'image',state:'ready',text:'https://example.org/fixture.png',alt:'Synthetic fixture image'},{type:'annotation',role:'caption',targetId:'image',state:'ready',text:'Synthetic image attribution'}];
 assert.throws(()=>validateWritingDelivery(edition,b),/absent/);
 edition.bodyMarkdown+='\n![Synthetic](https://example.org/fixture.png)';assert.doesNotThrow(()=>validateWritingDelivery(edition,b));
 edition.metadata.writingDefaults.baselineHash='c'.repeat(64);assert.throws(()=>validateWritingDelivery(edition,b),e=>e.status===409);
});
test('an order that sets its pictures is the only source of a task picture adjustment',()=>{
 const b=rules.resolve(fixture(),'fixture','section'),base={baselineHash:b.hash,catalogHash:b.catalogHash,sourceCommit:b.source.commit};
 const delivery=(ref,pictures=0)=>{
  const blocks=[],body=['Synthetic text'];
  for(let i=0;i<pictures;i++){const text='https://example.org/fixture-'+i+'.png';blocks.push({id:'image-'+i,type:'image',state:'ready',text,alt:'Synthetic fixture image'},{type:'annotation',role:'caption',targetId:'image-'+i,state:'ready',text:'Synthetic image attribution'});body.push('![Synthetic]('+text+')');}
  return {bodyMarkdown:body.join('\n'),metadata:{writingDefaults:{...base,...ref},notebook:{blocks}}};
 };
 const task={adjustmentOrigin:'task',imageAdjustment:{minimum:0}};
 assert.equal(b.images.minimum,1);
 // The order asks for no picture and the writer recorded it: no picture is due.
 assert.doesNotThrow(()=>validateWritingDelivery(delivery(task),b,{minimum:0}));
 // A writer cannot lower the pictures on its own, nor record another number than the order's.
 assert.throws(()=>validateWritingDelivery(delivery(task),b),e=>e.status===409&&e.code==='writing_defaults_conflict');
 assert.throws(()=>validateWritingDelivery(delivery(task),b,{minimum:2}),e=>e.status===409&&e.code==='writing_defaults_conflict');
 assert.throws(()=>validateWritingDelivery(delivery({adjustmentOrigin:'local',imageAdjustment:{minimum:0}}),b),e=>e.code==='writing_defaults_conflict');
 // A writer that predates the field records no adjustment and is held to the order's pictures.
 assert.doesNotThrow(()=>validateWritingDelivery(delivery({}),b,{minimum:0}));
 assert.throws(()=>validateWritingDelivery(delivery({},1),b,{minimum:2}),e=>e.code==='writing_delivery_incomplete'&&/2 张/.test(e.message));
 assert.doesNotThrow(()=>validateWritingDelivery(delivery({},2),b,{minimum:2}));
 // Without an order's pictures the section's minimum stands.
 assert.throws(()=>validateWritingDelivery(delivery({}),b),e=>e.code==='writing_delivery_incomplete');
});
module.exports={fixture};
test('new baseline checks alt bounds and explicit body budgets while notes cannot substitute for body',()=>{
 const c=fixture('fixture.3'),s=c.workspaces[0].sections[0];s.delivery={version:1,format:'notebook-v2-flat',altLength:true};s.images.altMin=20;s.images.altMax=60;delete c.hash;c.hash=rules.hash(c);
 const b=rules.resolve(c,'fixture','section'),image={id:'image',type:'image',state:'ready',text:'https://example.org/fixture.png',alt:'白底展示两枚真实图标及空心与实心轮廓的对照关系'};
 const n={blocks:[{id:'body',type:'paragraph',state:'ready',text:'甲乙丙丁戊己庚辛壬癸'},image,{type:'annotation',role:'caption',targetId:'image',state:'ready',text:'Synthetic attribution'}],internalNotes:{verification:'备'.repeat(1000)}};
 const ref={baselineHash:b.hash,catalogHash:b.catalogHash,sourceCommit:b.source.commit,bodyLengthAdjustment:{unit:'han',minimum:9,target:10,maximum:11}};
 const edition={bodyMarkdown:'![Fixture]('+image.text+')',metadata:{writingDefaults:ref,notebook:n}};
 assert.doesNotThrow(()=>validateWritingDelivery(edition,b));
 image.alt='𠀀'.repeat(61);assert.throws(()=>validateWritingDelivery(edition,b),/当前 61/);
 image.alt='𠀀'.repeat(20);n.blocks[0].text='甲';assert.throws(()=>validateWritingDelivery(edition,b),/当前 1/);
 ref.bodyLengthAdjustment.minimum=20;assert.throws(()=>validateWritingDelivery(edition,b),e=>e.code==='writing_defaults_conflict');
});
test('an edition published without frozen rules is held to the section rules for what it adds',()=>{
 const c=fixture('fixture.3'),s=c.workspaces[0].sections[0];s.delivery={version:2,format:'notebook-v2-flat',altLength:true,captions:true};s.images.altMin=20;s.images.altMax=60;delete c.hash;c.hash=rules.hash(c);
 const b=rules.resolve(c,'fixture','section'),incomplete=e=>e.status===400&&e.code==='writing_delivery_incomplete';
 const picture=(n,alt='白底展示两枚真实图标及空心与实心轮廓的对照关系')=>'!['+alt+'](https://example.org/'+n+'.png)',caption='图：两枚图标的轮廓。某设计者，[Example](https://example.org/icons)';
 const good='# 标题\n\n正文。\n\n'+picture('one')+'\n\n'+caption+'\n',edition=(bodyMarkdown,extra={})=>({locale:'zh-CN',bodyMarkdown,metadata:{},...extra});
 // A work with nothing published before is checked in full.
 assert.doesNotThrow(()=>validatePublicDelivery(edition(good),b));
 assert.throws(()=>validatePublicDelivery(edition('# 标题\n\n只有正文。\n'),b),e=>incomplete(e)&&/当前 0 张/.test(e.message));
 assert.throws(()=>validatePublicDelivery(edition('# 标题\n\n'+picture('one')+'\n'),b),e=>incomplete(e)&&/缺少图注/.test(e.message));
 // The notebook an edit carried over from an earlier revision is not consulted.
 assert.throws(()=>validatePublicDelivery(edition('# 标题\n\n只有正文。\n',{metadata:{notebook:{blocks:[{id:'i',type:'image',state:'ready',text:'https://example.org/one.png',alt:'白底展示两枚真实图标及空心与实心轮廓的对照关系'}]}}}),b),incomplete);
 // What the published revision already lacked is let through, so an old work can still be corrected.
 const old='# 旧文\n\n旧正文，有错别子。\n\n![](https://example.org/old.png)\n';
 assert.throws(()=>validatePublicDelivery(edition(old),b),incomplete);
 assert.doesNotThrow(()=>validatePublicDelivery(edition(old.replace('错别子','错别字')),b,old));
 assert.doesNotThrow(()=>validatePublicDelivery(edition('# 旧文\n\n没有图的旧文，改了一个字。\n'),b,'# 旧文\n\n没有图的旧文。\n'));
 // What the edit adds is refused, and only that is reported.
 assert.throws(()=>validatePublicDelivery(edition(old+'\n'+picture('new','新图')+'\n\n'+caption+'\n'),b,old),e=>incomplete(e)&&/当前 2：https:\/\/example\.org\/new\.png/.test(e.message)&&!/old\.png/.test(e.message));
 assert.throws(()=>validatePublicDelivery(edition('# 标题\n\n正文。\n'),b,good),e=>incomplete(e)&&/当前 0 张/.test(e.message));
 assert.doesNotThrow(()=>validatePublicDelivery(edition(old+'\n'+picture('new')+'\n\n'+caption+'\n'),b,old));
 // A translation is held to everything but the alt length.
 const en='# Title\n\nBody.\n\n![Two icons](https://example.org/one.png)\n\nFigure: Outlines of two icons. A designer, [Example](https://example.org/icons)\n',translationOf={workId:'work',locale:'zh-CN',revision:1};
 assert.throws(()=>validatePublicDelivery(edition(en,{locale:'en'}),b),e=>incomplete(e)&&/当前 9/.test(e.message));
 assert.doesNotThrow(()=>validatePublicDelivery(edition(en,{locale:'en',translationOf}),b));
 assert.throws(()=>validatePublicDelivery(edition(en.replace('![Two icons]','![]'),{locale:'en',translationOf}),b),e=>incomplete(e)&&/缺少 alt/.test(e.message));
 assert.throws(()=>validatePublicDelivery(edition('# Title\n\nBody only.\n',{locale:'en',translationOf}),b),incomplete);
 // A note in a section that takes none is still held to the article rules.
 assert.throws(()=>validatePublicDelivery(edition('# 笔记\n\n只有正文。\n',{metadata:{workType:'note'}}),b),incomplete);
});
test('a section that takes notes freezes its note form with the claim',async t=>{
 const root=await mkdtemp(join(tmpdir(),'center-writing-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const {hash,...body}=fixture('fixture.note');body.workspaces[0].sections[0].note={skillIds:['fixture-skill'],requiredElements:['one point']};
 const input=join(root,'input.json'),active=join(root,'active.json'),service=new WritingDefaults({file:active});
 await writeFile(input,JSON.stringify({...body,hash:rules.hash(body)}));await publish(input,active);
 const baseline=await service.freeze({workspaceId:'fixture',sectionId:'section',kind:'write',generation:0,payload:{workType:'note'}});
 assert.deepEqual(baseline.note.requiredElements,['one point']);assert.match(baseline.note.instructions,/作品类型：笔记/);
 assert.equal(rules.compose(baseline,{workType:'note'}).workType,'note');
 assert.equal(rules.compose(baseline).instructions.includes('作品类型：笔记'),false);
});
