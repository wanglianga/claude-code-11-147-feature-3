import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import AutoLoadPanel from './components/AutoLoadPanel';
import CargoPanel from './components/CargoPanel';
import Inspector from './components/Inspector';
import LiftWorkspace, { LiftLandingPayload } from './components/LiftWorkspace';
import ProjectPanel from './components/ProjectPanel';
import TopBar, { AppMode } from './components/TopBar';
import ValidationPanel from './components/ValidationPanel';
import Viewport3D from './components/Viewport3D';
import {
  deleteProject,
  getLastProjectId,
  listProjects,
  loadProject,
  newProjectId,
  ProjectMeta,
  saveProject,
  setLastProjectId,
} from './db';
import { emptyProject, newCargoId, seedProject } from './project';
import { initAppState, reducer } from './store';
import { IVec3 } from './types';
import { validateProject } from './validate';

type Tab = 'inspect' | 'validate' | 'auto' | 'project';

export default function App() {
  const [state, dispatch] = useReducer(reducer, undefined, () => initAppState(seedProject()));
  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectList, setProjectList] = useState<ProjectMeta[]>([]);
  const [ready, setReady] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('inspect');
  const [mode, setMode] = useState<AppMode>('cargo');
  const [showSupport, setShowSupport] = useState(true);
  const [saveNote, setSaveNote] = useState('尚未保存');
  const initRef = useRef(false);

  // 启动：恢复最近工程，否则写入种子示例（刷新不丢数据）
  useEffect(() => {
    if (initRef.current) return;
    initRef.current = true;
    (async () => {
      try {
        let metas = await listProjects();
        let state0 = null;
        let id0 = getLastProjectId();
        if (id0) state0 = await loadProject(id0);
        if (!state0 && metas.length > 0) {
          id0 = metas[0].id;
          state0 = await loadProject(id0);
        }
        if (state0 && id0) {
          dispatch({ type: 'project/replace', project: state0 });
          setProjectId(id0);
        } else {
          const seed = seedProject();
          const id = newProjectId();
          await saveProject(id, seed);
          setLastProjectId(id);
          setProjectId(id);
          metas = await listProjects();
        }
        setProjectList(metas);
        setSaveNote('已从本地存储恢复');
      } catch (e) {
        console.error('IndexedDB 初始化失败', e);
        setSaveNote('本地存储不可用');
      } finally {
        setReady(true);
      }
    })();
  }, []);

  // 自动保存（防抖），三维图与清单共用同一份状态
  useEffect(() => {
    if (!ready || !projectId) return;
    const t = setTimeout(async () => {
      try {
        await saveProject(projectId, state.project);
        setLastProjectId(projectId);
        setProjectList(await listProjects());
        setSaveNote(`已自动保存 ${new Date().toLocaleTimeString()}`);
      } catch {
        setSaveNote('保存失败');
      }
    }, 400);
    return () => clearTimeout(t);
  }, [state.project, ready, projectId]);

  // 撤销/重做快捷键
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        dispatch({ type: e.shiftKey ? 'redo' : 'undo' });
      } else if (k === 'y') {
        e.preventDefault();
        dispatch({ type: 'redo' });
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const { project } = state;
  const live = useMemo(
    () => validateProject(project.container, project.cargo, project.draft),
    [project.container, project.cargo, project.draft],
  );
  const selectedItem = project.cargo.find((c) => c.id === selectedId) ?? null;

  const selectCargo = (id: string | null) => {
    setSelectedId(id);
    if (id) setTab('inspect');
  };

  const addCargo = () => {
    const id = newCargoId(project.cargo);
    dispatch({
      type: 'cargo/add',
      item: { id, name: `新箱${id}`, dims: [1, 1, 1], weight: '1', allowedOrientations: ['XYZ', 'XZY', 'YXZ', 'YZX', 'ZXY', 'ZYX'], maxLoadOnTop: '10' },
    });
    selectCargo(id);
  };

  const switchProject = async (id: string) => {
    const st = await loadProject(id);
    if (!st) return;
    setProjectId(id);
    setLastProjectId(id);
    setSelectedId(null);
    dispatch({ type: 'project/replace', project: st });
  };

  const newProject = async () => {
    const name = window.prompt('新工程名称：', '未命名工程');
    if (name === null) return;
    const p = emptyProject(name.trim() || '未命名工程');
    const id = newProjectId();
    await saveProject(id, p);
    setProjectList(await listProjects());
    setProjectId(id);
    setLastProjectId(id);
    setSelectedId(null);
    dispatch({ type: 'project/replace', project: p });
  };

  const removeProject = async () => {
    if (!projectId) return;
    if (!window.confirm(`确定删除工程「${project.name}」？此操作不可恢复。`)) return;
    await deleteProject(projectId);
    const metas = await listProjects();
    setProjectList(metas);
    if (metas.length > 0) {
      await switchProject(metas[0].id);
    } else {
      const seed = seedProject();
      const id = newProjectId();
      await saveProject(id, seed);
      setProjectList(await listProjects());
      setProjectId(id);
      setLastProjectId(id);
      setSelectedId(null);
      dispatch({ type: 'project/replace', project: seed });
    }
  };

  const previewMove = (cargoId: string, pos: IVec3) =>
    dispatch({ type: 'placement/set', cargoId, patch: { pos }, transient: true });

  // 吊移完整落位：先用当前工程独立全量校验把关，再由 reducer 原子更新草稿与确认记录
  const handleLiftLand = (payload: LiftLandingPayload): { ok: boolean; error?: string } => {
    const orientation = payload.orientation === 'FIXED' ? 'XYZ' : payload.orientation;
    const nextDraft = project.draft.some((pl) => pl.cargoId === payload.cargoId)
      ? project.draft.map((pl) =>
          pl.cargoId === payload.cargoId
            ? { ...pl, pos: [...payload.pos] as IVec3, orientation, supportId: payload.supportId }
            : pl,
        )
      : [
          ...project.draft,
          { cargoId: payload.cargoId, pos: [...payload.pos] as IVec3, orientation, supportId: payload.supportId },
        ];
    const check = validateProject(project.container, project.cargo, nextDraft);
    if (!check.ok) return { ok: false, error: check.violations.slice(0, 3).map((v) => v.message).join('；') };
    dispatch({
      type: 'lift/confirm-landing',
      cargoId: payload.cargoId,
      pos: payload.pos,
      orientation,
      supportId: payload.supportId,
    });
    return { ok: true };
  };

  return (
    <div className="app">
      <TopBar
        project={project}
        projectId={projectId}
        projectList={projectList}
        canUndo={state.past.length > 0}
        canRedo={state.future.length > 0}
        saveNote={saveNote}
        onSwitchProject={(id) => void switchProject(id)}
        onNewProject={() => void newProject()}
        onDeleteProject={() => void removeProject()}
        onUndo={() => dispatch({ type: 'undo' })}
        onRedo={() => dispatch({ type: 'redo' })}
        mode={mode}
        onModeChange={setMode}
      />
      {mode === 'lift' ? (
        <LiftWorkspace project={project} projectId={projectId} onLandLift={handleLiftLand} />
      ) : (
      <div className="main">
        <CargoPanel
          cargo={project.cargo}
          placements={project.draft}
          live={live}
          selectedId={selectedId}
          onSelect={selectCargo}
          onAdd={addCargo}
        />
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <Viewport3D
            container={project.container}
            cargo={project.cargo}
            placements={project.draft}
            violations={live.violations}
            selectedId={selectedId}
            showSupportLines={showSupport}
            onSelect={selectCargo}
            onDragCheckpoint={() => dispatch({ type: 'history/checkpoint' })}
            onPreviewMove={previewMove}
          />
          <div style={{ padding: '2px 10px', background: '#eceff2', fontSize: 12, display: 'flex', gap: 14 }}>
            <label>
              <input type="checkbox" checked={showSupport} onChange={(e) => setShowSupport(e.target.checked)} /> 显示支承链
            </label>
            <span className="small">
              占长 {live.maxXEnd} / {project.container.L} · 堆高 {live.maxZEnd} / {project.container.H} · 违规 {live.violations.length} 项
            </span>
          </div>
        </div>
        <div className="panel panel-right">
          <div className="tabs">
            {(
              [
                ['inspect', '检查器'],
                ['validate', `校验${live.violations.length ? `(${live.violations.length})` : ''}`],
                ['auto', '自动装载'],
                ['project', '工程'],
              ] as [Tab, string][]
            ).map(([k, label]) => (
              <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
                {label}
              </button>
            ))}
          </div>
          <div className="tab-body">
            {tab === 'inspect' && (
              <Inspector
                item={selectedItem}
                container={project.container}
                cargo={project.cargo}
                placements={project.draft}
                live={live}
                dispatch={dispatch}
              />
            )}
            {tab === 'validate' && <ValidationPanel project={project} live={live} dispatch={dispatch} onSelectCargo={selectCargo} />}
            {tab === 'auto' && <AutoLoadPanel project={project} dispatch={dispatch} />}
            {tab === 'project' && <ProjectPanel project={project} dispatch={dispatch} />}
          </div>
        </div>
      </div>
      )}
      <div className="footer">
        <span>虚构数据演示 · 装载校验与单箱吊移预演均不构成真实运输/设备安全依据</span>
        <span>全部数据仅存于本机浏览器（IndexedDB，不可用时降级 localStorage）</span>
      </div>
    </div>
  );
}
