import { Fragment, useEffect, useState } from 'react';
import {
  ActionEvidence,
  Criterion,
  LiftPathBundle,
  LiftRequest,
  LiftRun,
  LiftSite,
  MoveDir,
  MOVE_DIRS,
  IVec3,
} from '../lift/types';
import { SolveProgress } from '../lift/search';
import { LandingCheck } from '../lift/geometry';
import { ReplayReport, formatReplayReport } from '../lift/evidence';
import { ProjectState } from '../types';

export interface LiftMessage {
  kind: 'ok' | 'warn' | 'err';
  text: string;
}

export interface LiftPanelProps {
  project: ProjectState;
  movableIds: string[];
  deriveCargoId: string;
  deriveMessage: string | null;
  onDeriveCargoChange: (id: string) => void;
  onDerive: () => void;

  site: LiftSite;
  req: LiftRequest;
  bundle: LiftPathBundle | null;
  criterion: Criterion;
  solution: import('../lift/types').LiftSolution | null;
  run: LiftRun | null;
  stale: boolean;
  baseOk: boolean;
  baseText: string;
  storageBackend: string;

  searching: boolean;
  progress: SolveProgress | null;
  searchBudget: number;
  onSearchBudgetChange: (n: number) => void;
  onSearch: () => void;
  onCancelSearch: () => void;
  onCriterionChange: (c: Criterion) => void;

  autoPlaying: boolean;
  onStep: () => void;
  onAutoToggle: () => void;
  onCancelRun: () => void;
  onRetreatOne: () => void;
  onReturnAll: () => void;
  onJumpBottleneck: () => void;
  onConfirmLand: () => void;
  canConfirm: boolean;
  landingCheck: LandingCheck | null;

  focusStep: number | null;
  onFocusStep: (i: number | null) => void;
  diagnostic: ActionEvidence | null;
  onDiagnose: (from: IVec3, dir: MoveDir) => void;

  onApplyH: (h: number) => void;
  onApplyOrder: (order: MoveDir[]) => void;
  onApplyLock: (lock: { axis: 0 | 1 | 2; value: number } | null) => void;
  onToggleEval: (obstacleId: string, evaluate: boolean) => void;
  onAddTemp: (spec: { label: string; min: IVec3; max: IVec3 }) => void;
  onRemoveObstacle: (id: string) => void;
  onResetCanonical: () => void;

  onExport: () => void;
  onReplayCurrent: () => void;
  onImportReplay: (file: File) => void;
  replayReport: ReplayReport | null;

  message: LiftMessage | null;
}

type Tab = 'run' | 'site' | 'evidence';

const DIR_LABEL: Record<MoveDir, string> = {
  'x+': 'X+', 'x-': 'X−', 'y+': 'Y+', 'y-': 'Y−', 'z+': 'Z+', 'z-': 'Z−',
};

export default function LiftPanel(p: LiftPanelProps) {
  const [tab, setTab] = useState<Tab>('run');
  const [hDraft, setHDraft] = useState(String(p.req.maxSteps));
  const [orderDraft, setOrderDraft] = useState(p.req.directionOrder.join(' '));
  const [lockAxis, setLockAxis] = useState<'none' | '0' | '1' | '2'>(p.req.lock ? String(p.req.lock.axis) as '0' | '1' | '2' : 'none');
  const [lockValue, setLockValue] = useState(String(p.req.lock?.value ?? 0));
  const [diagFrom, setDiagFrom] = useState<[string, string, string]>([
    String(p.req.source[0]), String(p.req.source[1]), String(p.req.source[2]),
  ]);
  const [diagDir, setDiagDir] = useState<MoveDir>('x+');
  const [tempLabel, setTempLabel] = useState('临时障碍');
  const [tempMin, setTempMin] = useState<[string, string, string]>(['9', '7', '0']);
  const [tempMax, setTempMax] = useState<[string, string, string]>(['10', '8', '1']);
  const [fileRef, setFileRef] = useState<HTMLInputElement | null>(null);

  useEffect(() => {
    setHDraft(String(p.req.maxSteps));
  }, [p.req.id, p.req.maxSteps]);
  useEffect(() => {
    setOrderDraft(p.req.directionOrder.join(' '));
  }, [p.req.id, p.req.directionOrder]);
  useEffect(() => {
    setLockAxis(p.req.lock ? String(p.req.lock.axis) as '0' | '1' | '2' : 'none');
    setLockValue(String(p.req.lock?.value ?? 0));
  }, [p.req.id, p.req.lock]);

  const applyOrder = () => {
    const parts = orderDraft.trim().split(/[\s,，]+/).filter(Boolean) as MoveDir[];
    p.onApplyOrder(parts);
  };

  const applyLock = () => {
    if (lockAxis === 'none') {
      p.onApplyLock(null);
      return;
    }
    const value = Number(lockValue);
    if (!Number.isInteger(value)) {
      p.onApplyLock(null);
      return;
    }
    p.onApplyLock({ axis: Number(lockAxis) as 0 | 1 | 2, value });
  };

  const runDiagnose = () => {
    const from: IVec3 = [Number(diagFrom[0]), Number(diagFrom[1]), Number(diagFrom[2])];
    if (from.some((v) => !Number.isInteger(v))) return;
    p.onDiagnose(from, diagDir);
  };

  const addTemp = () => {
    const min: IVec3 = [Number(tempMin[0]), Number(tempMin[1]), Number(tempMin[2])];
    const max: IVec3 = [Number(tempMax[0]), Number(tempMax[1]), Number(tempMax[2])];
    if ([...min, ...max].some((v) => !Number.isInteger(v))) return;
    p.onAddTemp({ label: tempLabel.trim() || '临时障碍', min, max });
  };

  const cursor = p.run?.cursor ?? 0;
  const stepCount = p.solution?.stepCount ?? 0;
  const bottleneck = p.solution
    ? p.solution.steps.reduce((bi, s, i) => (s.actionMargin < p.solution!.steps[bi].actionMargin ? i : bi), 0)
    : -1;
  const bottleneckStep = bottleneck >= 0 ? p.solution!.steps[bottleneck] : null;

  return (
    <div className="panel panel-right lift-panel">
      <div className="tabs lift-tabs">
        <button className={tab === 'run' ? 'active' : ''} onClick={() => setTab('run')}>预演执行</button>
        <button className={tab === 'site' ? 'active' : ''} onClick={() => setTab('site')}>场地与申请</button>
        <button className={tab === 'evidence' ? 'active' : ''} onClick={() => setTab('evidence')}>证据重放</button>
      </div>
      <div className="tab-body">
        {p.message && (
          <div className={`${p.message.kind === 'ok' ? 'ok-box' : p.message.kind === 'warn' ? 'warn-box' : 'violation'}`} style={{ marginBottom: 8 }}>
            {p.message.text}
          </div>
        )}
        <div className="small" style={{ marginBottom: 8 }}>
          存储后端：{p.storageBackend} · {p.baseText}
        </div>
        {p.stale && (
          <div className="warn-box" style={{ marginBottom: 8 }}>
            路径与当前场地/申请版本不一致（修改了 H、轴锁、方向顺序或障碍）。旧路径已保留但<b>不可执行</b>，请重新搜索；预算/搜索不会把未找到当成不可达。
          </div>
        )}

        {tab === 'run' && (
          <>
            <div className="section">
              <h4>搬运申请（题目标准样例已预置）</h4>
              <div className="kv">
                <b>场地</b><span>{p.site.name}（网格 {p.site.grid.join('×')}）</span>
                <b>被搬箱</b><span>{p.req.cargoName} {p.req.dims.join('×')}，姿态 {p.req.orientation}</span>
                <b>源 → 目标</b><span className="mono">({p.req.source.join(',')}) → ({p.req.target.join(',')})</span>
                <b>轴锁</b><span>{p.req.lock ? `${'xyz'[p.req.lock.axis]}=${p.req.lock.value}（锁定层）` : '三轴自由'}</span>
                <b>H 上限</b><span>{p.req.maxSteps} 步（两准则均不得超过）</span>
                <b>评价隔挡</b><span>{p.req.clearanceObstacleIds.length} 个：{p.req.clearanceObstacleIds.join('、')}</span>
              </div>
              <div className="field">
                <label>最大步数 H</label>
                <input type="number" min={1} step={1} aria-label="最大步数 H" value={hDraft}
                  onChange={(e) => setHDraft(e.target.value)} />
                <button onClick={() => p.onApplyH(Math.max(1, Math.floor(Number(hDraft) || 1)))}>应用 H</button>
              </div>
              <div className="field" style={{ alignItems: 'flex-start' }}>
                <label>方向顺序</label>
                <input aria-label="轴方向顺序" value={orderDraft} onChange={(e) => setOrderDraft(e.target.value)}
                  style={{ fontFamily: 'ui-monospace, Consolas, monospace' }} />
                <button onClick={applyOrder}>应用</button>
              </div>
              <div className="small">平局按该顺序的方向秩裁决；需为 6 个方向的完整排列（如 x+ y+ z+ x- y- z-）。</div>
              <div className="field" style={{ marginTop: 6 }}>
                <label>轴锁定</label>
                <select aria-label="轴锁定" value={lockAxis} onChange={(e) => setLockAxis(e.target.value as typeof lockAxis)}>
                  <option value="none">不锁定</option>
                  <option value="0">锁 X 层</option>
                  <option value="1">锁 Y 层</option>
                  <option value="2">锁 Z 层</option>
                </select>
                <input type="number" aria-label="锁定整数层" value={lockValue} onChange={(e) => setLockValue(e.target.value)} style={{ width: 70, flex: 'none' }} />
                <button onClick={applyLock}>应用锁</button>
              </div>
            </div>

            <div className="section">
              <h4>有限图搜索（逐扫掠精确判定，非采样）</h4>
              <div className="field">
                <label>扫掠检查预算</label>
                <input type="number" min={100} step={1000} value={p.searchBudget}
                  onChange={(e) => p.onSearchBudgetChange(Math.max(100, Math.floor(Number(e.target.value) || 100)))} />
              </div>
              <div className="btn-row">
                {!p.searching ? (
                  <button className="primary" onClick={p.onSearch}>开始搜索（两准则）</button>
                ) : (
                  <button className="danger" onClick={p.onCancelSearch}>取消搜索</button>
                )}
              </div>
              {p.searching && p.progress && (
                <>
                  <div className="progress"><div style={{ width: '30%' }} /></div>
                  <div className="small">第 {p.progress.layer} 层 · 已评估 {p.progress.edgesEvaluated.toLocaleString()} 个动作扫掠</div>
                </>
              )}
              {p.bundle && (
                <div className="small" style={{ marginTop: 4 }}>
                  覆盖：域内节点 {p.bundle.stats.domainNodes} · 到达 {p.bundle.stats.visitedNodes} ·
                  评估边 {p.bundle.stats.edgesEvaluated} · 拒绝 {p.bundle.stats.rejectedEdges} ·
                  {p.bundle.stats.exhausted ? 'H 层搜尽（结果可证最优）' : p.bundle.stats.budgetStopped ? '预算耗尽（保留已核路径）' : p.bundle.stats.aborted ? '已取消' : '未穷尽'}
                </div>
              )}
            </div>

            <div className="section">
              <h4>两种准则结果</h4>
              <div className="btn-row">
                <button className={p.criterion === 'shortest' ? 'primary' : ''} onClick={() => p.onCriterionChange('shortest')}>准则一·最短路</button>
                <button className={p.criterion === 'margin' ? 'primary' : ''} onClick={() => p.onCriterionChange('margin')}>准则二·H 内余量优先</button>
              </div>
              {(['shortest', 'margin'] as Criterion[]).map((c) => {
                const sol = p.bundle?.[c] ?? null;
                const active = p.criterion === c;
                return (
                  <div key={c} className={`candidate ${active ? 'best' : ''}`} data-testid={`summary-${c}`}>
                    {sol ? (
                      <>
                        <div><b>{c === 'shortest' ? '最短路准则' : '余量优先准则'}</b>：
                          <span className="mono"> {sol.stepCount} 步</span> ·
                          整条路径余量 <b>{sol.pathMargin === null ? '—' : sol.pathMargin}</b> ·
                          {sol.provenOptimal ? '可证最优' : '未证最优（预算/取消）'}
                        </div>
                        <div className="small">
                          方向序列：{sol.steps.map((s) => DIR_LABEL[s.dir]).join(' ')}
                        </div>
                      </>
                    ) : (
                      <div className="warn-box">
                        {p.bundle?.stats.exhausted
                          ? `H=${p.req.maxSteps} 层已搜尽，该准则在 H 内无完整路径（这是 H 约束下的结论，不代表无限图不可达）。`
                          : '预算/取消后尚无已核完整路径；可增大预算重试，未找到不等于不可达。'}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="section">
              <h4>执行游标（只有完整路径可确认）</h4>
              <div className="kv">
                <b>当前进度</b><span className="mono" data-testid="cursor-text">动作 {cursor} / {stepCount}</span>
                <b>状态</b><span>{p.run ? p.run.phase : '未建立游标'}{p.run?.pendingReturn ? '（待归位，不会自动回源）' : ''}</span>
                <b>实际悬停</b><span className="mono">({(p.run?.hoverNode ?? p.req.source).join(',')})</span>
                {bottleneckStep && (
                  <>
                    <b>瓶颈</b><span data-testid="bottleneck-text">
                      瓶颈动作 #{bottleneck + 1}（{DIR_LABEL[bottleneckStep.dir]}，间隙 {bottleneckStep.actionMargin}）
                    </span>
                  </>
                )}
              </div>
              <div className="btn-row">
                <button className="primary" onClick={p.onStep} disabled={!p.solution || p.stale || p.run?.phase === 'confirmed' || cursor >= stepCount}>
                  单步执行
                </button>
                <button onClick={p.onAutoToggle} disabled={!p.solution || p.stale || p.run?.phase === 'confirmed'}>
                  {p.autoPlaying ? '暂停自动' : '自动播放'}
                </button>
                <button className="danger" onClick={p.onCancelRun} disabled={!p.run || cursor === 0 || p.run.phase === 'confirmed' || p.run.phase === 'arrived'}>
                  取消执行（保位）
                </button>
              </div>
              <div className="btn-row">
                <button onClick={p.onJumpBottleneck} disabled={!p.solution}>跳到瓶颈</button>
                <button onClick={p.onRetreatOne} disabled={!p.solution || cursor === 0}>退一格（反向已核扫掠）</button>
                <button onClick={p.onReturnAll} disabled={!p.solution || cursor === 0}>全部归位到源</button>
              </div>
              <div className="btn-row">
                <button className="primary" onClick={p.onConfirmLand} disabled={!p.canConfirm} data-testid="confirm-landing">
                  确认落位并更新装载
                </button>
              </div>
              {p.landingCheck && !p.landingCheck.ok && (
                <div className="violation">目标落位支承核对未通过：{p.landingCheck.violations.join('；')}</div>
              )}
              {p.run?.phase === 'confirmed' && <div className="ok-box">已确认落位：主工程装载确认已更新（样例场景仅记录在吊移证据中）。</div>}
            </div>

            <div className="section">
              <h4>逐步动作证据（点击行在 3D 中高亮该扫掠）</h4>
              {p.solution ? (
                <div className="step-list">
                  {p.solution.steps.map((s: ActionEvidence, i: number) => (
                    <button key={i}
                      className={`step-row ${p.focusStep === i ? 'selected' : ''} ${s.actionMargin === 0 ? 'tight' : ''}`}
                      onClick={() => p.onFocusStep(p.focusStep === i ? null : i)}
                      title="查看该扫掠的碰撞与间隙证据">
                      <span className="mono">#{s.actionNo} {DIR_LABEL[s.dir]}</span>
                      <span className="mono">({s.from.join(',')})→({s.to.join(',')})</span>
                      <span>间隙 {s.actionMargin}</span>
                      <span>{s.legal ? '✓无穿透' : '✗穿透'}</span>
                    </button>
                  ))}
                </div>
              ) : <div className="small">选择一个准则并完成搜索后显示逐步证据。</div>}
              {p.focusStep !== null && p.solution?.steps[p.focusStep] && (
                <StepDetail ev={p.solution.steps[p.focusStep]} />
              )}
            </div>

            <div className="section">
              <h4>拒绝动作诊断（搜索中被拒的边，点击复算）</h4>
              <div className="btn-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                {p.bundle && p.bundle.rejections.length > 0 ? p.bundle.rejections.slice(0, 50).map((r, i) => (
                  <button key={i} className="rej-row" onClick={() => p.onDiagnose(r.from, r.dir)}>
                    拒绝边 ({r.from.join(',')}) {DIR_LABEL[r.dir]} → ({r.to.join(',')})｜
                    {r.collisions[0]?.label ?? '越界'}｜间隙 {r.actionMargin}
                  </button>
                )) : <span className="small">本次搜索没有拒绝边记录（图很小或全部边合法）。</span>}
              </div>
              <div className="field" style={{ marginTop: 6 }}>
                <label>任意动作</label>
                {(['0', '1', '2'] as const).map((ax, i) => (
                  <input key={ax} type="number" aria-label={`诊断起点 ${'xyz'[i]}`} value={diagFrom[i]}
                    onChange={(e) => setDiagFrom((f) => { const n = [...f] as [string, string, string]; n[i] = e.target.value; return n; })}
                    style={{ width: 52, flex: 'none' }} />
                ))}
                <select aria-label="诊断方向" value={diagDir} onChange={(e) => setDiagDir(e.target.value as MoveDir)}>
                  {MOVE_DIRS.map((d) => <option key={d} value={d}>{DIR_LABEL[d]}</option>)}
                </select>
                <button onClick={runDiagnose}>检查</button>
              </div>
              {p.diagnostic && <StepDetail ev={p.diagnostic} />}
            </div>
          </>
        )}

        {tab === 'site' && (
          <>
            <div className="section">
              <h4>从主工程「基础确认装载」派生</h4>
              {!p.project.confirmed ? (
                <div className="warn-box">当前工程还没有确认装载。请先在「装载编辑」模式完成校验与确认；也可直接使用下方题目标准样例。</div>
              ) : (
                <>
                  <div className="field">
                    <label>无支承后代的箱</label>
                    <select aria-label="选择可搬运箱" value={p.deriveCargoId} onChange={(e) => p.onDeriveCargoChange(e.target.value)}>
                      {p.movableIds.length === 0 && <option value="">（确认快照中没有叶箱）</option>}
                      {p.movableIds.map((id) => <option key={id} value={id}>{id}</option>)}
                    </select>
                  </div>
                  <button className="primary" onClick={p.onDerive} disabled={!p.deriveCargoId}>从确认装载生成吊移场景</button>
                  {p.deriveMessage && <div className="warn-box" style={{ marginTop: 6 }}>{p.deriveMessage}</div>}
                  <div className="small" style={{ marginTop: 4 }}>
                    仅可选择确认装载中没有任何箱压在其上的叶箱；生成时固化其余箱为固定闭障碍，目标按完整支承规则预检；执行前会核对确认装载版本指纹。
                  </div>
                </>
              )}
              <div className="btn-row" style={{ marginTop: 8 }}>
                <button onClick={p.onResetCanonical}>恢复题目标准样例（10×8×1）</button>
              </div>
            </div>

            <div className="section">
              <h4>固定障碍与间隙评价隔挡</h4>
              <div className="small" style={{ marginBottom: 6 }}>
                全部障碍都参与碰撞检查；勾选「评价间隙」的非空集合才参与路径余量评分。地板、支承面与场地外廓边界只核不穿透，不在此列表。
              </div>
              {p.site.obstacles.map((o) => (
                <div key={o.id} className="obstacle-row">
                  <label className="obs-check">
                    <input type="checkbox" checked={!!o.evaluateClearance}
                      onChange={(e) => p.onToggleEval(o.id, e.target.checked)} />
                    评价
                  </label>
                  <div className="meta">
                    <div><b>{o.label}</b> <span className="badge">{o.kind}</span>{o.temporary ? <span className="badge warn">临时</span> : null}</div>
                    <div className="sub mono">[{o.min.join(',')}] → [{o.max.join(',')}]</div>
                  </div>
                  <button className="danger" onClick={() => p.onRemoveObstacle(o.id)}>删除</button>
                </div>
              ))}
              {p.site.openings.length > 0 && (
                <div className="small">明确门洞开口：{p.site.openings.map((o) => `${o.id}@${o.face} a[${o.a}] b[${o.b}]`).join('；')}</div>
              )}
            </div>

            <div className="section">
              <h4>添加临时障碍（修改场地，旧路径立即失效）</h4>
              <div className="field">
                <label>名称</label>
                <input value={tempLabel} onChange={(e) => setTempLabel(e.target.value)} />
              </div>
              <div className="field">
                <label>最小角</label>
                {(['x', 'y', 'z'] as const).map((ax, i) => (
                  <input key={ax} type="number" aria-label={`临时障碍 min ${ax}`} value={tempMin[i]}
                    onChange={(e) => setTempMin((m) => { const n = [...m] as [string, string, string]; n[i] = e.target.value; return n; })}
                    style={{ width: 56, flex: 'none' }} />
                ))}
              </div>
              <div className="field">
                <label>最大角</label>
                {(['x', 'y', 'z'] as const).map((ax, i) => (
                  <input key={ax} type="number" aria-label={`临时障碍 max ${ax}`} value={tempMax[i]}
                    onChange={(e) => setTempMax((m) => { const n = [...m] as [string, string, string]; n[i] = e.target.value; return n; })}
                    style={{ width: 56, flex: 'none' }} />
                ))}
              </div>
              <button onClick={addTemp}>添加临时障碍</button>
              <div className="small">障碍为闭轴对齐盒，接触允许、内部穿透拒绝；添加后请重新搜索。</div>
            </div>
          </>
        )}

        {tab === 'evidence' && (
          <>
            <div className="section">
              <h4>逐步证据 JSON</h4>
              <div className="small" style={{ marginBottom: 6 }}>
                导出内容自包含原场地、申请、两准则全部逐扫掠位置/碰撞/间隙证据与执行游标；可从原场地重放核对每个扫掠。
              </div>
              <div className="btn-row">
                <button className="primary" onClick={p.onExport}>导出逐步位置/碰撞/间隙 JSON</button>
                <button onClick={p.onReplayCurrent}>重放当前证据</button>
                <button onClick={() => fileRef?.click()}>导入 JSON 重放…</button>
                <input ref={setFileRef} type="file" accept=".json,application/json" style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void p.onImportReplay(f);
                    e.target.value = '';
                  }} />
              </div>
              <div className="small">也可用文件输入选择此前导出的证据文件；重放不信任文件内任何结论。</div>
            </div>
            {p.replayReport && (
              <div className="section">
                <h4>重放报告</h4>
                <pre className="replay-report">{formatReplayReport(p.replayReport)}</pre>
              </div>
            )}
            <div className="section">
              <h4>声明</h4>
              <div className="small">
                本模式使用虚构顶吊：箱在搬运中由吊具承托、不要求沿途落地，吊具与绳索视为不碰障碍，只验证箱体几何。
                结果仅用于算法与演示，<b>明确不用于真实设备安全认证</b>。
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function StepDetail({ ev }: { ev: ActionEvidence }) {
  return (
    <div className="step-detail">
      <div className="kv">
        <b>动作</b><span className="mono">#{ev.actionNo} {DIR_LABEL[ev.dir]}：({ev.from.join(',')}) → ({ev.to.join(',')})</span>
        <b>扫掠盒</b><span className="mono">min[{ev.sweep.min.join(',')}] max[{ev.sweep.max.join(',')}]</span>
        <b>判定</b><span style={{ color: ev.legal ? 'var(--ok)' : 'var(--danger)', fontWeight: 600 }}>{ev.legal ? '无穿透（接触允许）' : `穿透 ${ev.collisions.length} 处`}</span>
        {ev.collisions.map((c, i) => (
          <Fragment key={i}>
            <b>碰撞 {i + 1}</b><span>{c.message}</span>
          </Fragment>
        ))}
        <b>间隙证据</b>
        <span>
          {ev.clearances.length === 0 ? '（无评价隔挡）' : ev.clearances.map((c) =>
            `${c.label}：L∞=${c.linf}（轴分离 x/y/z=[${c.perAxis.join(',')}]）`).join('；')}
          {' '}→ 本动作间隙 <b>{ev.actionMargin < 0 ? '—' : ev.actionMargin}</b>
        </span>
      </div>
    </div>
  );
}
