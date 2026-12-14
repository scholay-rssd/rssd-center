import {Controller,Get,Post,Param,Req,Res,Body,UseFilters,Catch,ExceptionFilter,ArgumentsHost} from '@nestjs/common';
import {RssdService} from './rssd.service';
const {ProtocolError}=require('../../../../rssd/protocol.cjs');
// Errors use the shape OpenAI-compatible clients already read.
@Catch(ProtocolError)
class SiteAiFilter implements ExceptionFilter {
 catch(error:any,host:ArgumentsHost){host.switchToHttp().getResponse().status(error.status).set('Cache-Control','no-store').json({error:{code:error.code||'ai_error',message:error.message}});}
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
 @Post('/chat') async chat(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){
  // Stop the upstream request as soon as the visitor goes away. no-transform keeps the compression
  // middleware from holding a streamed answer back.
  const gone=new AbortController();res.on('close',()=>gone.abort());
  const answer=await this.rssd.siteAi.chat(siteId,req.headers,req.cookies,body,{signal:gone.signal});
  res.status(answer.status).set({'Content-Type':answer.contentType,'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});res.flushHeaders();
  try{for await(const chunk of answer.stream)res.write(chunk);}catch{}finally{res.end();}
 }
}
