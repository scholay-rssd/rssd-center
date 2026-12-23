// Small parts the long tables share: a workspace's mark beside its name, and language chips.
import { WorkspaceIcon } from './view/center/preview/PreviewIcons';
import './cards-tables.css';

const LOCALES: Record<string, string> = { 'zh-CN': '中文', zh: '中文', en: 'English' };
export const localeName = (locale: string) => LOCALES[locale] || locale;

/** A workspace as its mark and its name. Without a name only the mark is drawn. */
export function SpaceName({ id, name, size = 20 }: { id: string; name: string; size?: number }) {
  return <span className="ct-space"><WorkspaceIcon workspaceId={id} name={name} size={size} /><span>{name}</span></span>;
}

/** Languages as small chips, each with its revision where one is given. */
export function Languages({ items }: { items: Array<{ locale: string; revision?: number }> }) {
  return <ul className="ct-langs" aria-label="语言">{items.map(item =>
    <li className="ct-lang" key={item.locale} title={item.locale}>{localeName(item.locale)}{item.revision != null && <small>v{item.revision}</small>}</li>)}</ul>;
}
