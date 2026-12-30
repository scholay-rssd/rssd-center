'use strict';
const {json,raw}=require('express');

function registerBodyParsers(app) {
  const editorial=json({limit:'68mb'});
  const stagedDraft=json({limit:'4mb'});
  const rendition=json({limit:'2mb'});
  // Nest detects a parser by its function name, without checking its route.
  // Wrap this scoped parser so other routes still receive Nest's default
  // JSON parser, rawBody capture and small request limit.
  app.use('/rssd/v1/editorial',(req,res,next)=>{
    if(req.method==='POST'&&/^\/[^/]+\/renditions\/?$/.test(req.path))return rendition(req,res,next);
    return req.method==='POST'&&/^\/[^/]+\/staged-drafts\/?$/.test(req.path)?stagedDraft(req,res,next):editorial(req,res,next);
  });
  app.use(['/copilot/{*splat}','/posts','/rssd/v1/submissions','/rssd/v1/drafts','/rssd/v1/media'],(req,res,next)=>{
    json({limit:'50mb'})(req,res,next);
  });
  // The source catalogue is one file of every workspace's feeds, larger than the default limit.
  app.use('/rssd/v1/sources/catalog',(req,res,next)=>{
    json({limit:'4mb'})(req,res,next);
  });
  // A chat request carries its whole conversation; each site sets its own lower limit.
  // A payment platform's webhook is verified against the bytes it sent, so those are kept as they came.
  const paymentWebhook=raw({type:()=>true,limit:'512kb'});
  app.use('/rssd/public/v1/sites',(req,res,next)=>{
    if(req.method==='POST'&&/^\/[^/]+\/account\/membership\/[a-z]+\/webhook\/?$/.test(req.path))return paymentWebhook(req,res,next);
    json({limit:'4mb'})(req,res,next);
  });
  app.use('/rssd/public/v1/community/discourse',raw({type:'application/json',limit:'512kb'}));
}

module.exports={registerBodyParsers};
