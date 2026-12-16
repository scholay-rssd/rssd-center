import {Controller,Get,Post,Param,Req,Res,Body,UseFilters,Catch,ExceptionFilter,ArgumentsHost} from '@nestjs/common';
import {RssdService} from './rssd.service';
const {ProtocolError}=require('../../../../rssd/protocol.cjs');
// The same error shape as the other site services.
@Catch(ProtocolError)
class SiteAccountFilter implements ExceptionFilter {
 catch(error:any,host:ArgumentsHost){host.switchToHttp().getResponse().status(error.status).set('Cache-Control','no-store').json({error:{code:error.code||'account_error',message:error.message}});}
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
 @Get('/session') async session(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.session(siteId,req.headers,req.cookies));}
 @Post('/register') async register(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.register(siteId,req.headers,req.cookies,body));}
 @Post('/sign-in') async signIn(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.signIn(siteId,req.headers,req.cookies,body));}
 @Post('/sign-out') async signOut(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.signOut(siteId,req.headers,req.cookies));}
 @Post('/password') async changePassword(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.changePassword(siteId,req.headers,req.cookies,body));}
 @Post('/email-code') async emailCode(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.emailCode(siteId,req.headers,req.cookies,body));}
 @Post('/password/reset') async resetPassword(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.resetPassword(siteId,req.headers,req.cookies,body));}
 // The visitor deletes their own account, from the site's page or from a client; see rssd/SITE-SERVICES.md.
 @Post('/delete') async deleteAccount(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.deleteAccount(siteId,req.headers,req.cookies,body));}
 // A client signs its user in through the site's page, then calls /token itself; see rssd/SITE-SERVICES.md.
 @Post('/authorize/check') async authorizeCheck(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.authorizeCheck(siteId,req.headers,req.cookies,body));}
 @Post('/authorize') async authorize(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.authorize(siteId,req.headers,req.cookies,body));}
 @Post('/token') async token(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.token(siteId,req.headers,body));}
 @Post('/token/revoke') async tokenRevoke(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.tokenRevoke(siteId,req.headers,body));}
 @Get('/me') async me(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteAccounts.me(siteId,req.headers));}
}
