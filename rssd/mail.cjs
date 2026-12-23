'use strict';
// The Center's outgoing mail, for the rssd services that write to a site's visitors
// (account codes). It uses the SMTP settings the Center already has for its own mail
// (EMAIL_PROVIDER=nodemailer and EMAIL_*), so there is one sender to configure.
// No mailer (null) when those settings are absent: the services then send nothing.
const text=(value,name,max)=>{if(typeof value!=='string'||!value.trim()||value.length>max||/[\r\n]/.test(value))throw Error(name+' is not usable');return value.trim();};

// `log` (a ConnectorLog, see connectors.cjs) is told how each send went. A mail error can name the server or a
// recipient, so only its code is kept.
function createMailer(env=process.env,{transport,log=null}={}){
 if(env.EMAIL_PROVIDER!=='nodemailer'||!env.EMAIL_HOST||!env.EMAIL_FROM_ADDRESS)return null;
 const from={address:text(env.EMAIL_FROM_ADDRESS,'EMAIL_FROM_ADDRESS',254),name:env.EMAIL_FROM_NAME?text(env.EMAIL_FROM_NAME,'EMAIL_FROM_NAME',100):''};
 let sender=transport;
 const open=()=>sender||(sender=require('nodemailer').createTransport({host:env.EMAIL_HOST,port:Number(env.EMAIL_PORT)||465,secure:env.EMAIL_SECURE==='true',
  auth:env.EMAIL_USER?{user:env.EMAIL_USER,pass:env.EMAIL_PASS}:undefined,connectionTimeout:15000,greetingTimeout:15000,socketTimeout:30000}));
 return {
  from,
  // `name` is the sender name for this mail (a site's own); the address is always the Center's.
  async send({to,subject,text:body,html,name}){
   const shown=name?text(name,'sender name',100):from.name;
   const subjectLine=text(subject,'subject',200);
   let result;
   try{
    result=await open().sendMail({from:shown?{name:shown,address:from.address}:from.address,to,subject:subjectLine,text:body,html});
    if(!result||!Array.isArray(result.accepted)||!result.accepted.length)throw Object.assign(Error('The mail server did not accept the message'),{code:'NOT_ACCEPTED'});
   }catch(error){void log?.failure('*','mail',typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{2,30}$/.test(error.code)?error.code:'SEND_FAILED');throw error;}
   void log?.success('*','mail');
   return {accepted:result.accepted.length};
  },
 };
}
module.exports={createMailer};
