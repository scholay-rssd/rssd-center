'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{generateKeyPairSync,sign,createPrivateKey}=require('node:crypto');
const {record,relayAddress,deviceIdOf,unpadded,sizeOf,DEVICE_ID}=require('./site-devices.cjs');

// The published vector of the input method's device record v1 (docs/protocols/vectors/identity-v1.json in scholay-xsime/xsime).
const VECTOR={
 signSeed:'000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
 signPub:'03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8',
 deviceId:'kzdvvj2umnduyauf35o36k6kw4',
 encoding:'0103a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f00000000000000070003696f73000de6b58be8af95206950686f6e6500167773733a2f2f72656c61792e6578616d706c652f7631',
 signature:'b255f0c93c6633284ce80f8006b566e59986d007c85cf7c8a298e88c4c9933c7fd4d0622686d8dc8eab525818f20e000790ca29b76538398fd2232041bf3e206',
};
const SIGNED=Buffer.from('xsime-device-record-v1\0');
const b64=hex=>Buffer.from(hex,'hex').toString('base64url');
const invalid=value=>assert.throws(()=>record(value),error=>error.code==='account_device_invalid'&&error.status===400);
// The vector's own key signs other encodings, so a test can change one field at a time.
const key=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.from(VECTOR.signSeed,'hex')]),format:'der',type:'pkcs8'});
const signed=encoding=>Buffer.concat([encoding,sign(null,Buffer.concat([SIGNED,encoding]),key)]).toString('base64url');
const text=value=>{const body=Buffer.isBuffer(value)?value:Buffer.from(value,'utf8'),size=Buffer.alloc(2);size.writeUInt16BE(body.length);return Buffer.concat([size,body]);};
function encode({version=1,seq=7n,platform='ios',name='测试 iPhone',inboxRelay='wss://relay.example/v1',tail=Buffer.alloc(0)}={}){
 const number=Buffer.alloc(8);number.writeBigUInt64BE(seq);
 return Buffer.concat([Buffer.from([version]),Buffer.from(VECTOR.signPub,'hex'),Buffer.from('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f','hex'),number,text(platform),text(name),text(inboxRelay),tail]);
}

test('the published vector is read as its document says',()=>{
 const read=record(b64(VECTOR.encoding+VECTOR.signature));
 assert.equal(read.deviceId,VECTOR.deviceId);assert.equal(read.seq,7n);assert.equal(read.platform,'ios');assert.equal(read.name,'测试 iPhone');
 assert.equal(read.encoding.toString('hex'),VECTOR.encoding);assert.equal(read.signedRecord,b64(VECTOR.encoding+VECTOR.signature));
 assert.equal(deviceIdOf(Buffer.from(VECTOR.signPub,'hex')),VECTOR.deviceId);assert.match(read.deviceId,DEVICE_ID);
 // The helpers here build the same bytes, so what the other tests change is one field of a record that is otherwise good.
 assert.equal(encode().toString('hex'),VECTOR.encoding);assert.equal(signed(encode()),b64(VECTOR.encoding+VECTOR.signature));
});

test('a record is refused when its signature, its length or its transport encoding is not right',()=>{
 const good=Buffer.from(VECTOR.encoding+VECTOR.signature,'hex');
 // One bit of the signature, one bit of what was signed.
 for(const at of [good.length-1,good.length-64,40,70]){const bytes=Buffer.from(good);bytes[at]^=1;invalid(bytes.toString('base64url'));}
 // Signed by another key: the record names its own key, so it cannot pass as that device.
 const other=generateKeyPairSync('ed25519').privateKey,encoding=Buffer.from(VECTOR.encoding,'hex');
 invalid(Buffer.concat([encoding,sign(null,Buffer.concat([SIGNED,encoding]),other)]).toString('base64url'));
 // Signed without the prefix that says what the signature is for.
 invalid(Buffer.concat([encoding,sign(null,encoding,key)]).toString('base64url'));
 // Cut short, padded, in the other base64 alphabet, or not text at all.
 invalid(good.subarray(0,good.length-1).toString('base64url'));invalid(good.subarray(0,100).toString('base64url'));
 invalid(good.toString('base64'));invalid(b64(VECTOR.encoding+VECTOR.signature)+'=');invalid(good.toString('hex'));
 for(const bad of ['',null,undefined,7,{},[],'A'.repeat(1101),' '+b64(VECTOR.encoding+VECTOR.signature)])invalid(bad);
});

test('each field of a record is held to its rule',()=>{
 // What is allowed.
 for(const fields of [{platform:'macos'},{platform:'android'},{platform:'windows'},{platform:'linux'},{name:'a'},{name:'字'.repeat(42)},{name:'x'.repeat(128)},{inboxRelay:''},{inboxRelay:'https://relay.example:8443/a/b?x=1'},
  {inboxRelay:'wss://[2001:db8::1]/v1'},{seq:0n},{seq:(1n<<63n)-1n},{name:'emoji 😀 name'}])assert.equal(record(signed(encode(fields))).deviceId,VECTOR.deviceId,JSON.stringify(fields,(k,v)=>typeof v==='bigint'?String(v):v));
 // What is not: the version, the number, the platform, the name, the relay address, bytes after the last field.
 for(const fields of [{version:0},{version:2},{seq:1n<<63n},{seq:(1n<<64n)-1n},{platform:'iOS'},{platform:''},{platform:'web'},{platform:'ios '},
  {name:''},{name:'x'.repeat(129)},{name:'字'.repeat(43)},{name:'a\u0000b'},{name:'a\nb'},{name:'a\u007fb'},{name:'a\u0085b'},{name:Buffer.from([0x61,0xff,0x62])},{name:Buffer.from([0xed,0xa0,0x80])},{name:Buffer.from([0xc0,0xaf])},
  {inboxRelay:'http://relay.example/'},{inboxRelay:'https://user@relay.example/'},{inboxRelay:'https://@relay.example/'},{inboxRelay:'wss://'},{inboxRelay:'relay.example'},{inboxRelay:'wss://relay.example/'+'a'.repeat(500)},
  {inboxRelay:'https://relay.example/#top'},{inboxRelay:'https://relay.example/a b'},{inboxRelay:Buffer.from([0x68,0xff])},{tail:Buffer.from([0])},{tail:text('more')}])
  invalid(signed(encode(fields)));
 // A length that runs past the end, and a record with a field missing.
 const short=encode(),cut=short.subarray(0,short.length-3);invalid(signed(cut));
 const lying=Buffer.from(short);lying.writeUInt16BE(600,73);invalid(signed(lying));
});

test('a relay address is one plain shape, whatever a URL parser would make of the rest',()=>{
 for(const good of ['','wss://relay.example/v1','https://relay.example','https://relay.example:8443/a/b?x=1&y=%E4%BD%A0','wss://[2001:db8::1]:443/v1','https://10.0.0.1/','wss://a-b.c-d.example:65535'])assert.equal(relayAddress(good),true,good);
 for(const bad of ['http://relay.example','ws://relay.example','wss://','wss:///path','https://user@relay.example/','https://user:pw@relay.example/','https://@relay.example/','https://relay.example/#frag','https://relay.example/a b',
  'HTTPS://relay.example','https://relay.example:0/','https://relay.example:65536/','https://relay.example:99999/','https://relay.example:/','https://rel_ay.example/','https://relay..example/','https://-relay.example/','https://relay.example./',
  'https://relay.example\\path','https://relay.example\\@evil.example/','https://[::1%25eth0]/','https://[1.2.3.4]/','https://[::1/','https://relay.example/%zz','https://relay.example/%2','https://relay.example/你','https://例子.example/',
  'wss://:443/','ftp://relay.example','https:relay.example','https:/relay.example',' https://relay.example','https://relay.example/\n','https://relay.example/\u0000','javascript://relay.example/%0Aalert(1)','https://'+'a'.repeat(254)+'/'])
  assert.equal(relayAddress(bad),false,JSON.stringify(bad));
});

test('opaque bytes travel as base64url without padding, and are measured without being decoded',()=>{
 for(const size of [1,2,3,4,31,32,33,96*1024]){
  const value=Buffer.alloc(size,7).toString('base64url');
  assert.equal(sizeOf(value),size);assert.equal(unpadded(value,value.length).length,size);
 }
 // Padding, the other alphabet, a length no encoding has, and anything that is not text.
 for(const bad of ['','AA==','AA=','a+b/','A','AAAAA','AA AA','AA\n',null,undefined,5,{},['AA']]){assert.equal(sizeOf(bad),-1,JSON.stringify(bad));assert.equal(unpadded(bad,100),null);}
 assert.equal(unpadded('AAAA',3),null);
});
