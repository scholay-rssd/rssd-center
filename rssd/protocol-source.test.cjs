// The files below are byte copies of contract files in the RSSD core repository
// (scholay-rssd/rssd, contracts/). Core's sync scripts write them together with a manifest of the
// source hashes. A copy that no longer matches its manifest entry was edited here, and the next
// sync would overwrite that edit: change the file in core's contracts/ and sync instead.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const sha256=file=>crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,file))).digest('hex');
const manifest=file=>JSON.parse(fs.readFileSync(path.join(__dirname,file),'utf8'));
// Two copies carry a different name here than in core.
const RENAMED={'rssd-v1.cjs':'protocol.cjs','rssd-publication.cjs':'publication.cjs'};
const fix='edit it in the core repository under contracts/ and run the sync script there';
test('protocol copies match the source hashes core recorded',()=>{
 const {files}=manifest('protocol.source.json');
 assert.ok(Object.keys(files).length>=10);
 for(const [source,hash] of Object.entries(files)){
  const name=path.basename(source),copy=RENAMED[name]||name;
  assert.equal(sha256(copy),hash,`rssd/${copy} differs from ${source}: ${fix}`);
 }
});
test('the protocol entry point still forwards to the copied protocol',()=>{
 assert.equal(fs.readFileSync(path.join(__dirname,'rssd-v1.cjs'),'utf8'),"module.exports=require('./protocol.cjs');\n");
});
test('the writing defaults contract matches the source hash core recorded',()=>{
 const {path:source,sha256:hash}=manifest('writing-defaults.source.json');
 assert.equal(sha256(path.basename(source)),hash,`rssd/${path.basename(source)} differs from ${source}: ${fix}`);
});
