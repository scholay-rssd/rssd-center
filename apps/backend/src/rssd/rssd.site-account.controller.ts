import {Controller,Get,Post,Param,Req,Res,Body,UseFilters,Catch,ExceptionFilter,ArgumentsHost} from '@nestjs/common';
import {RssdService} from './rssd.service';
const {ProtocolError}=require('../../../../rssd/protocol.cjs');
// The same error shape as the other site services. Some errors say more than a code: a device record that is
// not the newest carries the number the Center holds (`seq`).
@Catch(ProtocolError)
class SiteAccountFilter implements ExceptionFilter {
 catch(error:any,host:ArgumentsHost){host.switchToHttp().getResponse().status(error.status).set('Cache-Control','no-store').json({error:{code:error.code||'account_error',message:error.message,...(error.detail||{})}});}
}
// Only the site's trusted reverse proxy holds its scoped credential; see rssd/SITE-SERVICES.md.
@Controller('/rssd/public/v1/sites/:siteId/account')
@UseFilters(SiteAccountFilter)
export class RssdSiteAccountController {
 constructor(private rssd:RssdService){}
 // The session cookie is the site's own: the proxy passes Set-Cookie through under the site's domain.
 private answer(res:any,result:any){
  res.set('Cache-Control','no-store');
  if(result.cookie)res.cookie(result.cookie.name,result.cookie.value,{httpOnly:true,secure:true,sameSite:'strict',path:'/',maxAge:365*86400*1000});
  if(result.sessionCookie)res.cookie(result.sessionCookie.name,result.sessionCookie.value,{httpOnly:true,secure:true,sameSite:'lax',path:'/',maxAge:result.sessionCookie.maxAge});
  if(result.clearCookie)res.clearCookie(result.clearCookie,{httpOnly:true,secure:true,sameSite:'lax',path:'/'});
  res.json(result.body);
 }
 // A sign-in with an outside platform is two addresses the browser itself opens, so they answer with a redirect.
 // The cookie that holds such a sign-in together lasts ten minutes and comes back on the platform's redirect (SameSite=Lax).
 private go(res:any,result:any){
  res.set('Cache-Control','no-store');
  if(result.oauthCookie)res.cookie(result.oauthCookie.name,result.oauthCookie.value,{httpOnly:true,secure:true,sameSite:'lax',path:'/',maxAge:result.oauthCookie.maxAge});
  if(result.clearOauth)res.clearCookie(result.clearOauth,{httpOnly:true,secure:true,sameSite:'lax',path:'/'});
  if(result.sessionCookie)res.cookie(result.sessionCookie.name,result.sessionCookie.value,{httpOnly:true,secure:true,sameSite:'lax',path:'/',maxAge:result.sessionCookie.maxAge});
  res.redirect(302,result.redirect);
 }
 @Get('/oauth/:platform/start') async oauthStart(@Param('siteId') siteId:string,@Param('platform') platform:string,@Req() req:any,@Res() res:any){this.go(res,await this.rssd.siteAccounts.oauthStart(siteId,platform,req.headers,req.cookies,req.query));}
 @Get('/oauth/:platform/callback') async oauthCallback(@Param('siteId') siteId:string,@Param('platform') platform:string,@Req() req:any,@Res() res:any){this.go(res,await this.rssd.siteAccounts.oauthCallback(siteId,platform,req.headers,req.cookies,req.query));}
 // An account that came in through a platform adds an address and a password.
 @Post('/credentials') async credentials(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.credentials(siteId,req.headers,req.cookies,body));}
 @Get('/session') async session(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.session(siteId,req.headers,req.cookies));}
 @Post('/register') async register(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.register(siteId,req.headers,req.cookies,body));}
 @Post('/sign-in') async signIn(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.signIn(siteId,req.headers,req.cookies,body));}
 @Post('/sign-out') async signOut(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.signOut(siteId,req.headers,req.cookies));}
 @Post('/password') async changePassword(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.changePassword(siteId,req.headers,req.cookies,body));}
 @Post('/email-code') async emailCode(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.emailCode(siteId,req.headers,req.cookies,body));}
 @Post('/password/reset') async resetPassword(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.resetPassword(siteId,req.headers,req.cookies,body));}
 // Whether the account's conversations may be kept to improve the site's AI, from the site's page or from a client.
 @Post('/improve') async improve(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.improve(siteId,req.headers,req.cookies,body));}
 // The visitor deletes their own account, from the site's page or from a client; see rssd/SITE-SERVICES.md.
 @Post('/delete') async deleteAccount(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.deleteAccount(siteId,req.headers,req.cookies,body));}
 // A client signs its user in through the site's page, then calls /token itself; see rssd/SITE-SERVICES.md.
 @Post('/authorize/check') async authorizeCheck(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.authorizeCheck(siteId,req.headers,req.cookies,body));}
 @Post('/authorize') async authorize(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.authorize(siteId,req.headers,req.cookies,body));}
 @Post('/token') async token(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.token(siteId,req.headers,body));}
 @Post('/token/revoke') async tokenRevoke(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.tokenRevoke(siteId,req.headers,body));}
 // Membership (rssd/site-payments.cjs): what the site sells, and a checkout at the payment platform for the account that is signed in.
 @Get('/membership/plans') async membershipPlans(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.sitePayments.offer(siteId,req.headers,req.cookies));}
 @Post('/membership/checkout') async membershipCheckout(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.sitePayments.checkout(siteId,req.headers,req.cookies,body));}
 // The platform's webhook. The platform calls it, not the site's proxy: its signature over the exact bytes is the credential.
 @Post('/membership/waffo/webhook') async waffoWebhook(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){
  const result=await this.rssd.sitePayments.webhook(siteId,req.headers['x-waffo-signature'],Buffer.isBuffer(req.body)?req.body:req.rawBody);
  res.status(result.status).set('Cache-Control','no-store').json(result.body);
 }
 @Get('/me') async me(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.me(siteId,req.headers));}
 // The device a client's sign-in runs on, and the account's other devices on the site (rssd/site-devices.cjs).
 @Post('/device') async device(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteDevices.register(siteId,req.headers,body));}
 @Get('/devices') async devices(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteDevices.list(siteId,req.headers));}
 @Post('/devices/remove') async removeDevice(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteDevices.remove(siteId,req.headers,body));}
 // The stream a signed-in client holds open to hear that something waits for it (rssd/site-events.cjs).
 // no-transform keeps the compression middleware from holding events back, and the header tells the site's proxy not to buffer.
 // An event is written when the client has taken the one before: under a client that takes nothing they pile up in the
 // stream, which then asks for the connection to be closed (`cut`).
 @Get('/events') async events(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){
  const gone=new AbortController();res.on('close',()=>gone.abort());
  const answer=await this.rssd.siteEvents.open(siteId,req.headers,{signal:gone.signal});
  res.status(answer.status).set({'Content-Type':answer.contentType,'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});res.flushHeaders();
  answer.stream.cut=()=>res.destroy();
  try{
   for await(const chunk of answer.stream){
    if(res.destroyed)break;
    if(!res.write(chunk))await new Promise<void>(resolve=>{const on=()=>{res.off('drain',on);res.off('close',on);resolve();};res.on('drain',on);res.on('close',on);});
   }
  }catch{}finally{if(!res.destroyed)res.end();}
 }
}
