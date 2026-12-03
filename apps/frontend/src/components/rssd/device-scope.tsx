'use client';
// The workspace scope of a device key, shared by key creation, the permissions drawer and the
// device authorization page. "All" also covers workspaces created later.
type Row = Record<string, any>;
export type DeviceScope = { allWorkspaces: boolean; workspaceIds: string[] };
export const emptyScope: DeviceScope = { allWorkspaces: false, workspaceIds: [] };
export const scopeReady = (scope: DeviceScope) => scope.allWorkspaces || scope.workspaceIds.length > 0;
export const scopeBody = (scope: DeviceScope) => scope.allWorkspaces ? { allWorkspaces: true } : { allWorkspaces: false, workspaceIds: scope.workspaceIds };
export const scopeOf = (worker: Row): DeviceScope => ({ allWorkspaces: worker.allWorkspaces === true, workspaceIds: worker.allWorkspaces ? [] : [...(worker.workspaceIds || [])] });

/** "全部工作空间（11）" or the workspace names. */
export function scopeSummary(worker: Row, spaces: Row[]) {
  if (worker.allWorkspaces) return `全部工作空间（${(worker.effectiveWorkspaceIds || spaces).length}）`;
  return (worker.workspaceIds || []).map((id: string) => spaces.find(w => w.id === id)?.name || id).join('、');
}

export function ScopePicker({ spaces, value, onChange, disabled }: { spaces: Row[]; value: DeviceScope; onChange: (next: DeviceScope) => void; disabled?: boolean }) {
  const toggle = (id: string, on: boolean) => onChange({ allWorkspaces: false, workspaceIds: on ? [...value.workspaceIds, id] : value.workspaceIds.filter(x => x !== id) });
  const everySelected = spaces.length > 0 && spaces.every(w => value.workspaceIds.includes(w.id));
  return <fieldset className="ca-scope" disabled={disabled}>
    <legend>工作空间范围</legend>
    <label className="ca-check"><input type="radio" name="scope-mode" checked={!value.allWorkspaces} onChange={() => onChange({ allWorkspaces: false, workspaceIds: value.workspaceIds })} />只限这些工作空间</label>
    {!value.allWorkspaces && <div className="ca-scopes">
      <button type="button" className="cp-text-button" onClick={() => onChange({ allWorkspaces: false, workspaceIds: everySelected ? [] : spaces.map(w => w.id) })}>{everySelected ? '全不选' : '全选'}</button>
      {spaces.map(w => <label className="ca-check" key={w.id}><input type="checkbox" checked={value.workspaceIds.includes(w.id)} onChange={event => toggle(w.id, event.target.checked)} />{w.name}</label>)}
    </div>}
    <label className="ca-check"><input type="radio" name="scope-mode" checked={value.allWorkspaces} onChange={() => onChange({ allWorkspaces: true, workspaceIds: value.workspaceIds })} />全部工作空间（包括以后新建的）</label>
  </fieldset>;
}
