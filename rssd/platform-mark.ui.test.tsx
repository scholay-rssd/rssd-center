import React from 'react';
import {render} from '@testing-library/react';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {PLATFORM_MARKS,PlatformMark} from '../apps/frontend/src/components/rssd/view/center/preview/PreviewIcons';

test('a platform the Center ships a mark for shows it, by its id or its board id; any other gets a letter',()=>{
  const src=(id:string|undefined,name='微博')=>render(<PlatformMark id={id} name={name}/>).container.querySelector('img')?.getAttribute('src');
  expect(src('weibo')).toBe('/rssd-ui/platforms/weibo.png');
  expect(src('wallstreetcn-hot')).toBe('/rssd-ui/platforms/wallstreetcn.png');
  expect(src('Discourse 回调')).toBe('/rssd-ui/platforms/discourse.svg');
  expect(src('xiaohongshu')).toBeUndefined();expect(src(undefined)).toBeUndefined();
  expect(render(<PlatformMark id="xiaohongshu" name="小红书"/>).container.querySelector('.cp-brand-letter')?.textContent).toBe('小');
});
test('every listed mark has its file',()=>{
  for(const id of PLATFORM_MARKS)expect([id,existsSync(join(__dirname,'../apps/frontend/public/rssd-ui/platforms',id+'.png'))]).toEqual([id,true]);
});
