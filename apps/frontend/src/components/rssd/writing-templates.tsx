'use client';
// 写作模板: what a writer is given for each section, in one place and read-only. Two sources:
// - the published writing-defaults catalog the Center serves at /rssd/public/v1/writing-defaults (the section's
//   scope, required elements, picture rules, delivery format and mounted skills with their full text);
// - the section rules set on this Center (the 工作空间 board's 栏目规则), from the registry.
// The catalog changes in rssd's contracts/ and is published under the deploy lock; the section rules are edited
// on the workspaces board. Desktop notebook templates live on each computer and are not shown here.
import { useEffect, useState } from 'react';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Drawer, Loading } from './view/center/preview/parts';
import { WorkspaceIcon } from './view/center/preview/PreviewIcons';
import Icon from './view/components/Icon';
import './center-admin.css';
import './cards-tables.css';

type Row = Record<string, any>;
const SOURCE_MODES: Record<string, string> = { 'actual-object': '实物或原始图片', 'source-or-illustration': '来源图片或示意图' };
const MODES: Record<string, string> = {
  calendar: '年度事项', history: '历史事件', xiwen: '习文', observation: '观察', documentation: '文档', design: '设计',
  essay: '随笔', encyclopedia: '百科', opensource: '开源资源',
};
/** The picture rule of a section, said in one line. */
export function pictureRule(images: Row | undefined): string {
  if (!images) return '—';
  return [
    `至少 ${images.minimum} 张`,
    SOURCE_MODES[images.sourceMode] || images.sourceMode,
    images.dataFigures === 'computed-only' ? '数据图须由数据算出' : '',
    images.altMin && images.altMax ? `替代文字 ${images.altMin}–${images.altMax} 字` : '',
  ].filter(Boolean).join('；');
}
/** A section rule longer than this is folded behind a disclosure. */
const LONG_RULE = 140;
const deliveryText = (delivery: Row | undefined) => delivery
  ? [delivery.format + ' v' + delivery.version, delivery.captions ? '写图注' : '', delivery.altLength ? '检查替代文字长度' : ''].filter(Boolean).join(' · ')
  : '—';

export function WritingTemplates({ registry }: { registry: Row[] }) {
  const fetch = useFetch();
  const [catalog, setCatalog] = useState<Row | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(true), [tick, setTick] = useState(0);
  const [chosen, setChosen] = useState(''), [skillId, setSkillId] = useState('');
  useEffect(() => {
    let live = true; setError(''); setBusy(true);
    (async () => {
      const response = await fetch('/rssd/public/v1/writing-defaults');
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(response.status === 503 ? '中心还没有已发布的写作默认值' : body.message || '读取写作默认值失败');
      return body;
    })().then(value => { if (live) setCatalog(value); }).catch(e => { if (live) setError(e.message); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [fetch, tick]);
  // The account's own workspaces, in the catalog's order; before the registry answers, every workspace in the catalog.
  const mine = new Map(registry.map(w => [w.id, w]));
  const spaces: Row[] = (catalog?.workspaces || []).filter((w: Row) => !mine.size || mine.has(w.workspaceId));
  const space = spaces.find(w => w.workspaceId === chosen) || spaces[0];
  const skills = new Map<string, Row>((catalog?.skills || []).map((s: Row) => [s.id, s]));
  const name = (w: Row) => mine.get(w.workspaceId)?.name || w.name;
  const rules = (sectionId: string) => String(mine.get(space?.workspaceId)?.sections?.find((s: Row) => s.id === sectionId)?.policy?.instructions || '').trim();
  const skill = skills.get(skillId);
  const skillButtons = (ids: string[] = []) => <div className="ct-skills">{ids.map(id =>
    <button key={id} onClick={() => setSkillId(id)} disabled={!skills.has(id)}>{id}<small>{skills.get(id)?.version || '目录里没有'}</small></button>)}</div>;
  const elements = (items: string[] = []) => <ul className="ct-elements">{items.map(e => <li key={e}>{e}</li>)}</ul>;
  const source = catalog?.source;
  return <section aria-label="写作模板">
    <div className="cp-section-heading"><div><h2>写作模板</h2><p>每个栏目写手实际拿到的要求：中心的栏目规则，加上已发布的写作默认值。这里只读；写作默认值在 rssd 仓库修改后发布，栏目规则在工作空间里修改。</p></div>
      <button disabled={busy} onClick={() => setTick(n => n + 1)}>{busy ? '正在读取…' : '刷新'}</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {!catalog && !error && <Loading label="正在读取写作默认值…" rows={6} />}
    {catalog && <>
      <dl className="ca-board-facts">
        <div><dt>写作默认值版本</dt><dd>{catalog.version}</dd><small>{source?.commit ? <>来自 <a href={`https://github.com/${source.repository}/commit/${source.commit}`} target="_blank" rel="noreferrer">{source.commit.slice(0, 7)}</a></> : '来源未记录'}</small></div>
        <div><dt>公共写作规则</dt><dd className="ca-fact-text">{catalog.writingPolicy?.version || '—'}</dd><small>每次写作都先读的通用规则</small></div>
        <div><dt>Skills</dt><dd>{skills.size}</dd><small>{(catalog.workspaces || []).length} 个工作空间共用</small></div>
      </dl>
      <div className="cp-filter-row">
        <div className="cp-state-filters" role="group" aria-label="工作空间">
          {spaces.map(w => <button key={w.workspaceId} className="ct-tab" aria-pressed={w === space} onClick={() => setChosen(w.workspaceId)}><WorkspaceIcon workspaceId={w.workspaceId} name={name(w)} size={18} />{name(w)}</button>)}
        </div>
      </div>
      {!space && <div className="cp-empty"><h3>这个账号的工作空间都不在写作默认值里</h3><p>写作默认值里只有启用了写作的栏目。</p></div>}
      {space && <div className="ct-templates">
        {space.sections.map((s: Row) => {
          const own = rules(s.id), long = own.length > LONG_RULE || own.split('\n').length > 3;
          return <article key={s.id} className="ca-item ct-template" aria-label={s.name}>
            <header className="ca-item-head"><div><h3>{s.name}</h3><small>{s.id} · {MODES[s.mode] || s.mode}</small></div>
              <span className="ca-chip" title="栏目类型"><Icon name="folder" size={12} />{s.familyId}</span></header>
            <p>{s.scope}</p>
            <section><h4>{s.note ? '长文要素' : '必备要素'}</h4>{elements(s.requiredElements)}</section>
            {s.note && <section><h4>笔记要素</h4>{elements(s.note.requiredElements)}</section>}
            <div className="ct-metas">
              <span className="ca-meta" title="配图"><Icon name="image" size={13} /><span>{pictureRule(s.images)}</span></span>
              <span className="ca-meta" title="交付格式"><Icon name="file" size={13} /><span>{deliveryText(s.delivery)}</span></span>
              {(s.referencePaths || []).length > 0 && <span className="ca-meta" title="参考"><Icon name="bookmark" size={13} /><span>参考：{s.referencePaths.join('、')}</span></span>}
            </div>
            <section><h4>{s.note ? '长文 Skills' : 'Skills'}</h4>{skillButtons(s.skillIds)}</section>
            {s.note && <section><h4>笔记 Skills</h4>{skillButtons(s.note.skillIds)}</section>}
            {long
              ? <details className="ct-rules"><summary><Icon name="chevron-right" size={13} />栏目规则<small>{own.length} 字</small></summary><p className="ct-rule-text">{own}</p></details>
              : <section><h4>栏目规则</h4>{own ? <p className="ct-rule-text">{own}</p> : <span className="ca-note">中心没有为这个栏目另写规则。</span>}</section>}
          </article>;
        })}
      </div>}
      <p className="ca-note">桌面端写作面板里的段落模板保存在各台电脑上，不经过中心，这里看不到。</p>
    </>}
    {skill && <Drawer title={skill.name + ' · ' + skill.version} onClose={() => setSkillId('')}>
      <pre className="ca-skill-text">{skill.content}</pre>
    </Drawer>}
  </section>;
}
