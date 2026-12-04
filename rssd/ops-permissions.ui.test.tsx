import React from 'react';
import {render,screen,cleanup,fireEvent,waitFor} from '@testing-library/react';
import {OpsPermissions,opsSummary} from '../apps/frontend/src/components/rssd/ops-permissions';

const grok={id:'grok',name:'Grok writer',grants:[{id:'g1',operation:'opsReceive',workspaceIds:[],destinationIds:[]}]};
const mac={id:'mac',name:'Maintainer (Mac)',grants:[{id:'g2',operation:'opsDispatch',workspaceIds:[],destinationIds:['worker:grok']}]};
const plain={id:'plain',name:'Part-timer',grants:[{id:'g3',operation:'opsReceive',workspaceIds:[],destinationIds:[],revokedAt:'2026-12-04T00:00:00Z'}]};
afterEach(cleanup);

test('the device list summarises who receives and who may send operations messages',()=>{
 expect(opsSummary(grok)).toBe(' · 接收运维消息');
 expect(opsSummary(mac)).toBe(' · 可向 1 台设备发运维消息');
 expect(opsSummary(plain)).toBe('');
});

test('the owner grants sending only to receiving devices, and the webhook key is never shown',async()=>{
 const calls:any[]=[];
 const api=jest.fn(async(path:string,method='GET',data?:any)=>{calls.push({path,method,data});
  if(path.endsWith('/ops-webhook')&&method==='GET')return {workerId:'mac',url:null,enabled:false,hasKey:false};
  return {};});
 const saved=jest.fn(async()=>{});
 render(<OpsPermissions api={api} worker={{id:'mac',name:'Maintainer (Mac)',grants:[]}} workers={[mac,grok,plain]} onSaved={saved}/>);
 expect(screen.getByText('不接收运维消息。')).toBeTruthy();
 // Only Grok, which receives, is offered as a target; the part-timer's grant is revoked.
 expect(screen.getByLabelText('Grok writer')).toBeTruthy();
 expect(screen.queryByLabelText('Part-timer')).toBeNull();
 fireEvent.click(screen.getByLabelText('Grok writer'));
 fireEvent.click(screen.getByRole('button',{name:'授予发送'}));
 await waitFor(()=>expect(saved).toHaveBeenCalledWith('已授予发送运维消息的权限。'));
 const grant=calls.find(c=>c.method==='POST');
 expect(grant.path).toBe('/workers/mac/grants');
 expect(grant.data).toMatchObject({operation:'opsDispatch',workspaceIds:[],destinationIds:['worker:grok']});
 // A device that does not receive has no push settings.
 expect(screen.queryByRole('button',{name:'保存推送'})).toBeNull();
});

test('a receiving device keeps its stored key when the owner leaves the key field empty',async()=>{
 const calls:any[]=[];
 const api=jest.fn(async(path:string,method='GET',data?:any)=>{calls.push({path,method,data});
  if(method==='GET')return {workerId:'grok',url:'https://api.example/hook',enabled:true,hasKey:true};
  return {workerId:'grok',url:data.url,enabled:data.enabled,hasKey:true};});
 render(<OpsPermissions api={api} worker={grok} workers={[mac,grok]} onSaved={async()=>{}}/>);
 await screen.findByText(/已设置：https:\/\/api\.example\/hook/);
 const key=screen.getByLabelText('密钥') as HTMLInputElement;
 expect(key.type).toBe('password');expect(key.value).toBe('');expect(key.required).toBe(false);
 fireEvent.click(screen.getByRole('button',{name:'保存推送'}));
 await waitFor(()=>expect(calls.some(c=>c.method==='PUT')).toBe(true));
 const put=calls.find(c=>c.method==='PUT');
 expect(put.path).toBe('/workers/grok/ops-webhook');
 expect(put.data).toEqual({url:'https://api.example/hook',enabled:true});
});
