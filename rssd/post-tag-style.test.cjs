const test=require('node:test');
const assert=require('node:assert/strict');

// The Center pages draw post tags from a generated data file; it must keep up with the contract copies.
test('the generated tag style data matches the contract copies and draws every icon',async()=>{
 const {problems,stored}=await import('./build-post-tag-style.mjs');
 assert.deepEqual(await problems(),[]);
 const data=await stored();
 assert.equal(data.icons[0].id,'brand-wechat');
 for(const id of ['brand-douyin','brand-xiaohongshu'])assert.ok(data.icons.find(i=>i.id===id)?.d,id);
 assert.equal(data.platforms['wechat-channels'].brand,'brand-wechat');
});
