// The mark on a device card: one stroke icon for the program the device runs (插件与设备, 设置 → 执行设备).
import Icon, { type IconName } from './view/components/Icon';
import './cards-devices.css';

const KIND_ICONS: Record<string, IconName> = { obsidian: 'file', desktop: 'panel-left', headless: 'command' };
export const DEVICE_KINDS: Record<string, string> = { obsidian: 'Obsidian 插件', desktop: '桌面端', headless: '无头执行端' };
export function DeviceMark({ kind, size = 34 }: { kind?: string; size?: number }) {
  return <span className="cp-brand cd-mark" style={{ width: size, height: size }} aria-hidden="true"><Icon name={(kind && KIND_ICONS[kind]) || 'circle'} size={Math.round(size * 0.5)} /></span>;
}
