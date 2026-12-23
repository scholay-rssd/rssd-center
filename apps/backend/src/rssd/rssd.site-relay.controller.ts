import {Controller,Get,Post,Param,Req,Res,Body,UseFilters,Catch,ExceptionFilter,ArgumentsHost} from '@nestjs/common';
import {RssdService} from './rssd.service';
const {ProtocolError}=require('../../../../rssd/protocol.cjs');
// The same error shape as the other site services.
@Catch(ProtocolError)
class SiteRelayFilter implements ExceptionFilter {
 catch(error:any,host:ArgumentsHost){host.switchToHttp().getResponse().status(error.status).set('Cache-Control','no-store').json({error:{code:error.code||'relay_error',message:error.message,...(error.detail||{})}});}
}
// The device relay: an account's devices pass sealed envelopes to each other (rssd/site-relay.cjs).
// Only the site's trusted reverse proxy holds its scoped credential; see rssd/SITE-SERVICES.md.
@Controller('/rssd/public/v1/sites/:siteId/relay')
@UseFilters(SiteRelayFilter)
export class RssdSiteRelayController {
 constructor(private rssd:RssdService){}
 private answer(res:any,result:any){res.set('Cache-Control','no-store');res.json(result.body);}
 @Post('/send') async send(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteRelay.send(siteId,req.headers,body));}
 @Get('/inbox') async inbox(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteRelay.inbox(siteId,req.headers,req.query));}
 @Post('/ack') async ack(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteRelay.ack(siteId,req.headers,body));}
}
