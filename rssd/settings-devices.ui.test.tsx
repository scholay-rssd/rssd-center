import React from 'react';
import {render,screen,cleanup,within,fireEvent} from '@testing-library/react';
import {SettingsPanel} from '../apps/frontend/src/components/rssd/settings';

jest.mock('@gitroom/helpers/utils/custom.fetch',()=>({useFetch:()=>jest.fn()}));
jest.mock('@gitroom/frontend/components/layout/user.context',()=>({useUser:()=>({orgId:'fixture'})}));
jest.mock('next/dynamic',()=>()=>()=>null);
afterEach(cleanup);

const workers=[
 {id:'w1',name:'Writer',state:'idle',details:{},workspaceIds:[],effectiveWorkspaceIds:[],grants:[],heartbeatAt:'2026-12-20T10:00:00.000Z',revokedAt:null},
 {id:'w2',name:'Old vault',state:'revoked',details:{},workspaceIds:[],effectiveWorkspaceIds:[],grants:[],heartbeatAt:null,revokedAt:'2026-12-01T00:00:00.000Z'},
 {id:'w3',name:'Older vault',state:'revoked',details:{},workspaceIds:[],effectiveWorkspaceIds:[],grants:[],heartbeatAt:null,revokedAt:'2026-12-01T00:00:00.000Z'},
];
const api=jest.fn(async(path:string)=>{if(path==='/workers')return workers;if(path.startsWith('/demands'))return [];if(path==='/destinations')return [];throw Error('unexpected '+path);});

test('revoked devices are folded away until the owner asks for them',async()=>{
 render(<SettingsPanel api={api as any} registry={[]}/>);
 const devices=await screen.findByRole('region',{name:'执行设备'});
 expect(await within(devices).findByText('Writer')).toBeTruthy();
 expect(within(devices).queryByText('Old vault')).toBeNull();
 const toggle=within(devices).getByRole('button',{name:'显示已撤销的 2 台设备'});
 expect(toggle.getAttribute('aria-expanded')).toBe('false');
 fireEvent.click(toggle);
 expect(within(devices).getByText('Old vault')).toBeTruthy();expect(within(devices).getByText('Older vault')).toBeTruthy();
 expect(within(devices).getAllByText('已撤销').length).toBe(2);
 fireEvent.click(within(devices).getByRole('button',{name:'收起已撤销的设备'}));
 expect(within(devices).queryByText('Old vault')).toBeNull();
});
