import {Controller,Get,Post,Param,Req,Res,Body,UseFilters,Catch,ExceptionFilter,ArgumentsHost} from '@nestjs/common';
import {RssdService} from './rssd.service';
const {ProtocolError}=require('../../../../rssd/protocol.cjs');
// The same error shape as the other site services. An epoch that moved on is told with the error (`epoch`).
@Catch(ProtocolError)
class SiteStorageFilter implements ExceptionFilter {
 catch(error:any,host:ArgumentsHost){host.switchToHttp().getResponse().status(error.status).set('Cache-Control','no-store').json({error:{code:error.code||'storage_error',message:error.message,...(error.detail||{})}});}
}
// Storage: objects a client keeps for its account, encrypted by the client (rssd/site-storage.cjs).
// Only the site's trusted reverse proxy holds its scoped credential; see rssd/SITE-SERVICES.md.
@Controller('/rssd/public/v1/sites/:siteId/storage')
@UseFilters(SiteStorageFilter)
export class RssdSiteStorageController {
 constructor(private rssd:RssdService){}
 private answer(res:any,result:any){res.set('Cache-Control','no-store');res.json(result.body);}
 @Get('/status') async status(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteStorage.status(siteId,req.headers));}
 @Get('/changes') async changes(@Param('siteId') siteId:string,@Req() req:any,@Res() res:any){this.answer(res,await this.rssd.siteStorage.changes(siteId,req.headers,req.query));}
 @Post('/write') async write(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteStorage.write(siteId,req.headers,body));}
 @Post('/reset') async reset(@Param('siteId') siteId:string,@Req() req:any,@Body() body:any,@Res() res:any){this.answer(res,await this.rssd.siteStorage.reset(siteId,req.headers,body));}
}
