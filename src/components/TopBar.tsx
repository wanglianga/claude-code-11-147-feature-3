import { ProjectMeta } from '../db';
import { ProjectState } from '../types';

export type AppMode = 'cargo' | 'lift';

interface Props {
  project: ProjectState;
  projectId: string | null;
  projectList: ProjectMeta[];
  canUndo: boolean;
  canRedo: boolean;
  saveNote: string;
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  onSwitchProject: (id: string) => void;
  onNewProject: () => void;
  onDeleteProject: () => void;
  onUndo: () => void;
  onRedo: () => void;
}

/** 顶栏：模式切换、工程切换、整笔撤销/重做、版本与资格徽章。 */
export default function TopBar({
  project,
  projectId,
  projectList,
  canUndo,
  canRedo,
  saveNote,
  mode,
  onModeChange,
  onSwitchProject,
  onNewProject,
  onDeleteProject,
  onUndo,
  onRedo,
}: Props) {
  const { cargoVersion, draftVersion, validation, confirmed } = project;
  const valFresh = validation && validation.cargoVersion === cargoVersion && validation.draftVersion === draftVersion;
  const confFresh = confirmed && confirmed.cargoVersion === cargoVersion && confirmed.draftVersion === draftVersion;
  return (
    <div className="topbar">
      <span className="title">三维装载</span>
      <div className="mode-switch" role="group" aria-label="工作模式">
        <button className={mode === 'cargo' ? 'mode-active' : ''} onClick={() => onModeChange('cargo')}>
          装载编辑
        </button>
        <button className={mode === 'lift' ? 'mode-active' : ''} onClick={() => onModeChange('lift')}>
          单箱吊移预演
        </button>
      </div>
      <select value={projectId ?? ''} onChange={(e) => e.target.value && onSwitchProject(e.target.value)}>
        {projectList.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
        {projectId && !projectList.some((p) => p.id === projectId) && <option value={projectId}>{project.name}</option>}
      </select>
      <button onClick={onNewProject}>新建工程</button>
      <button onClick={onDeleteProject} disabled={!projectId}>
        删除
      </button>
      <span style={{ width: 10 }} />
      <button onClick={onUndo} disabled={!canUndo} title="撤销整笔变化（Ctrl+Z）">
        ↩ 撤销
      </button>
      <button onClick={onRedo} disabled={!canRedo} title="重做（Ctrl+Shift+Z / Ctrl+Y）">
        ↪ 重做
      </button>
      <span style={{ width: 10 }} />
      <span className="badge">货 v{cargoVersion}</span>
      <span className="badge">草 v{draftVersion}</span>
      <span className={`badge ${valFresh ? (validation!.ok ? 'ok' : 'err') : 'warn'}`}>
        {valFresh ? (validation!.ok ? '校验✓' : `校验✗${validation!.violationCount}`) : validation ? '校验已失效' : '未记录校验'}
      </span>
      <span className={`badge ${confFresh ? 'ok' : confirmed ? 'err' : ''}`}>
        {confFresh ? '确认✓有效' : confirmed ? '确认已失效' : '未确认'}
      </span>
      <span style={{ flex: 1 }} />
      <span className="badge">{saveNote}</span>
    </div>
  );
}
