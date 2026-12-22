import {Controller,Get,Post,Param,Req,Res,Body,UseFilters,Catch,ExceptionFilter,ArgumentsHost} from '@nestjs/common';
import {RssdService} from './rssd.service';
const {ProtocolError}=require('../../../../rssd/protocol.cjs');
const {errorBody}=require('../../../../rssd/site-ai.cjs');
// Errors use the shape the route's own clients already read.
@Catch(ProtocolError)
class SiteAiFilter implements ExceptionFilter {
 catch(error:any,host:ArgumentsHost){
  const http=host.switchToHttp(),format=/\/messages\/?$/.test(http.getRequest().path)?'messages':'chat';
  http.getResponse().status(error.status).set('Cache-Control','no-store').json(errorBody(format,error.status,error.code||'ai_error',error.message));
 }
}
// Only the site's trusted reverse proxy holds its scoped credential; see rssd/SITE-SERVICES.md.
@Controller('/rssd/public/v1/sites/:siteId/ai')
@UseFilters(SiteAiFilter)
export class RssdSiteAiController {
 constructor(private rssd:RssdService){}
 @Get('/session') async session(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){
  const {cookie,body}=await this.rssd.siteAi.session(siteId,req.headers,req.cookies);
  res.set('Cache-Control','no-store');
  if(cookie)res.cookie(cookie.name,cookie.value,{httpOnly:true,secure:true,sameSite:'strict',path:'/',maxAge:365*86400*1000});
  res.json(body);
 }
 @Post('/chat') chat(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){return this.relay('chat',siteId,req,body,res);}
 // The same relay for callers that speak the messages format.
 @Post('/messages') messages(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){return this.relay('messages',siteId,req,body,res);}
 // A user of an outside platform, calling from inside it with the platform's own signed identity (rssd/platform-linuxdo.cjs).
 // The token is bound to the site's route for this platform, which is fixed here and never read from a header.
 @Post('/platform/:platform/chat') platformChat(@Param('siteId') siteId:string,@Param('platform') platform:string,@Req() req:any,@Body() body:any,@Res() res:any){
  return this.answer(res,signal=>this.rssd.siteAi.platformChat(siteId,platform,req.headers,body,{signal,path:'/api/ai/platform/'+platform+'/chat',query:String(req.originalUrl||req.url||'').includes('?')}));
 }
 private relay(format:string,siteId:string,req:any,body:any,res:any){return this.answer(res,signal=>this.rssd.siteAi.chat(siteId,req.headers,req.cookies,body,{signal,format}));}
 private async answer(res:any,ask:(signal:AbortSignal)=>Promise<any>){
  // Stop the upstream request as soon as the visitor goes away. no-transform keeps the compression
  // middleware from holding a streamed answer back.
  const gone=new AbortController();res.on('close',()=>gone.abort());
  const answer=await ask(gone.signal);
  res.status(answer.status).set({'Content-Type':answer.contentType,'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});res.flushHeaders();
  try{for await(const chunk of answer.stream)res.write(chunk);}catch{}finally{res.end();}
 }
}
