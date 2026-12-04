import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';import LiftViewport from '../components/LiftViewport';
import LiftPanel, { LiftMessage, LiftPanelProps } from '../components/LiftPanel';
import { OrientationKey, ProjectState } from '../types';
import {
  EMPTY_LIFT_STATE,
  LiftPersistState,
  advanceRun,
  bottleneckIndex,
  bundleIsCurrent,
  cancelRun,
  jumpRunCursor,
  liftReducer,
  makeRun,
  returnToSourceRun,
  retreatRun,
  runIsCurrent,
} from '../lift/liftStore';
import { defaultLiftStorage, LiftStorage } from '../lift/storage';
import { SolveProgress, solveLift } from '../lift/search';
import { createCanonicalScenario, deriveLiftFromConfirmed, projectConfirmedFingerprint, validateLiftRequest, CANONICAL_REQUEST_ID } from '../lift/scenario';
import { checkTargetLanding, evaluateAction, findLeafCargoIds } from '../lift/geometry';
import {
  buildEvidenceDocument,
  exportLiftEvidenceJSON,
  ReplayReport,
  replayEvidenceText,
} from '../lift/evidence';
import { downloadText } from '../lift/download';
import {
  ActionEvidence,
  Criterion,
  IVec3,
  LiftRequest,
  LiftRun,
  LiftSite,
  LiftSolution,
  MoveDir,
  solutionKeyOf,
} from '../lift/types';

export interface LiftLandingPayload {
  cargoId: string;
  pos: IVec3;
  orientation: OrientationKey | 'FIXED';
  supportId: string | null;
}

interface Props {
  project: ProjectState;
  projectId: string | null;
  onLandLift: (payload: LiftLandingPayload) => { ok: boolean; error?: string };
}

function toRecord<T extends { id: string }>(arr: T[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const x of arr) out[x.id] = x;
  return out;
}

/**
 * 吊移预演工作区：持有场地/申请/路径包/游标四份分离状态并分别持久化；
 * 搜索结果带令牌与指纹双重时效保护（旧路径晚到、场地修改均不会误执行）；
 * 只有完整路径 + 版本核对 + 目标支承通过后才允许确认落位并回调主工程更新确认。
 */
export default function LiftWorkspace({ project, projectId, onLandLift }: Props) {
  const [state, dispatch] = useReducer(liftReducer, EMPTY_LIFT_STATE);
  const storageRef = useRef<LiftStorage>(defaultLiftStorage());
  const [hydrated, setHydrated] = useState(false);
  const [storageBackend, setStorageBackend] = useState('memory');

  const [criterion, setCriterion] = useState<Criterion>('shortest');
  const [searching, setSearching] = useState(false);
  const [progress, setProgress] = useState<SolveProgress | null>(null);
  const [searchBudget, setSearchBudget] = useState(200000);
  const searchBudgetRef = useRef(searchBudget);
  searchBudgetRef.current = searchBudget;

  const [autoPlaying, setAutoPlaying] = useState(false);
  const [focusStep, setFocusStep] = useState<number | null>(null);
  const [diagnostic, setDiagnostic] = useState<ActionEvidence | null>(null);
  const [replayReport, setReplayReport] = useState<ReplayReport | null>(null);
  const [message, setMessage] = useState<LiftMessage | null>(null);
  const [deriveCargoId, setDeriveCargoId] = useState('');
  const [deriveMessage, setDeriveMessage] = useState<string | null>(null);

  const stateRef = useRef(state);
  stateRef.current = state;
  const searchTokenRef = useRef(0);
  const abortRef = useRef<{ aborted: boolean } | null>(null);
  const autoTimerRef = useRef<number | null>(null);
  const autoStepRef = useRef<() => void>(() => {});
  const autoRanKeyRef = useRef<string | null>(null);

  // ---------- 启动：从四个独立存储恢复，并确保标准样例存在 ----------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const st = storageRef.current;
      setStorageBackend(st.backend);
      const [sites, requests, bundles, runs, meta] = await Promise.all([
        st.listSites(), st.listRequests(), st.listBundles(), st.listRuns(), st.getMeta(),
      ]);
      if (cancelled) return;
      const canon = createCanonicalScenario();
      const next: LiftPersistState = {
        sites: toRecord(sites),
        requests: toRecord(requests),
        bundles: Object.fromEntries(bundles.map((b) => [b.requestId, b])),
        runs: Object.fromEntries(runs.map((r) => [r.requestId, r])),
        activeSiteId: meta.activeSiteId,
        activeRequestId: meta.activeRequestId,
      };
      if (!next.sites[canon.site.id]) next.sites[canon.site.id] = canon.site;
      if (!next.requests[canon.request.id]) next.requests[canon.request.id] = canon.request;
      if (!next.activeSiteId || !next.activeRequestId || !next.requests[next.activeRequestId]) {
        next.activeSiteId = canon.site.id;
        next.activeRequestId = canon.request.id;
      }
      dispatch({ type: 'lift/hydrate', state: next });
      setHydrated(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ---------- 状态变化防抖分别写回四个存储 ----------
  useEffect(() => {
    if (!hydrated) return;
    const t = window.setTimeout(() => {
      const st = storageRef.current;
      void Promise.all([
        ...Object.values(state.sites).map((x) => st.putSite(x)),
        ...Object.values(state.requests).map((x) => st.putRequest(x)),
        ...Object.values(state.bundles).map((x) => st.putBundle(x)),
        ...Object.values(state.runs).map((x) => st.putRun(x)),
        st.putMeta({ id: 'active', activeSiteId: state.activeSiteId, activeRequestId: state.activeRequestId }),
      ]).catch(() => undefined);
    }, 250);
    return () => window.clearTimeout(t);
  }, [state, hydrated]);

  useEffect(() => () => {
    if (autoTimerRef.current !== null) window.clearInterval(autoTimerRef.current);
  }, []);

  // ---------- 当前实体 ----------
  const req: LiftRequest | null = state.activeRequestId ? state.requests[state.activeRequestId] ?? null : null;
  const site: LiftSite | null = req ? state.sites[req.siteId] ?? null : null;
  const bundle = req ? state.bundles[req.id] ?? null : null;
  const sol: LiftSolution | null = (bundle?.[criterion] ?? null) as LiftSolution | null;
  const run = req ? state.runs[req.id] ?? null : null;
  const stale = !!(req && site && bundle && !bundleIsCurrent(bundle, req, site));

  const movableIds = useMemo(
    () => (project.confirmed ? findLeafCargoIds(project.confirmed.snapshot) : []),
    [project.confirmed],
  );
  useEffect(() => {
    if (!deriveCargoId || !movableIds.includes(deriveCargoId)) setDeriveCargoId(movableIds[0] ?? '');
  }, [movableIds, deriveCargoId]);

  const baseCheck = useMemo(() => {
    if (!req) return { ok: false, text: '无搬运申请' };
    if (req.base.kind === 'scene') return { ok: true, text: '基线：独立样例场景（固定指纹）' };
    const conf = project.confirmed;
    if (!conf) return { ok: false, text: '主工程确认装载不存在，源版本无法核对' };
    const fp = projectConfirmedFingerprint(conf, projectId ?? undefined);
    const ok = fp === req.base.fingerprint && conf.cargoVersion === req.base.cargoVersion && conf.draftVersion === req.base.draftVersion;
    return {
      ok,
      text: ok
        ? `执行前源装载同版（确认 货v${conf.cargoVersion}/草v${conf.draftVersion}）`
        : `源装载已不同版（申请基线 货v${req.base.cargoVersion}/草v${req.base.draftVersion}；当前 货v${conf.cargoVersion}/草v${conf.draftVersion}），执行已拦截`,
    };
  }, [req, project.confirmed, projectId]);

  const landingCheck = useMemo(() => {
    if (!req) return null;
    const remaining = (req.base.otherBoxes ?? []).map((b) => ({
      id: b.id, label: b.label, box: { min: b.min, max: b.max },
    }));
    return checkTargetLanding(req.target, req.dims, remaining, site?.obstacles ?? []);
  }, [req, site]);

  const canConfirm = !!sol && !!run && run.phase === 'arrived' && run.cursor === sol.steps.length && !stale && baseCheck.ok && landingCheck?.ok === true;

  // ---------- 搜索 ----------
  const runSearch = useCallback(async (override?: { site: LiftSite; req: LiftRequest }) => {
    const cur = stateRef.current;
    const r = override?.req ?? (cur.activeRequestId ? cur.requests[cur.activeRequestId] : null);
    const s = override?.site ?? (r ? cur.sites[r.siteId] : null);
    if (!r || !s) {
      setMessage({ kind: 'err', text: '没有可搜索的场地或申请。' });
      return;
    }
    const errors = validateLiftRequest(s, r);
    if (errors.length) {
      setMessage({ kind: 'err', text: `申请参数不合法：${errors.join('；')}` });
      return;
    }
    const token = ++searchTokenRef.current;
    const signal = { aborted: false };
    abortRef.current = signal;
    setSearching(true);
    setProgress(null);
    setMessage(null);
    try {
      const b = await solveLift({
        site: s,
        request: r,
        maxEdgeChecks: searchBudgetRef.current,
        onProgress: setProgress,
        signal,
      });
      if (token !== searchTokenRef.current) {
        setMessage({ kind: 'warn', text: '搜索结果在申请/场地修改后才到达（旧路径晚到），已丢弃，未覆盖当前路径。' });
        return;
      }
      const now = stateRef.current;
      const curR = now.requests[r.id];
      const curS = curR ? now.sites[curR.siteId] : null;
      if (!curR || !curS || !bundleIsCurrent(b, curR, curS)) {
        setMessage({ kind: 'warn', text: '搜索期间场地或申请已被修改，结果与当前版本不符，未采纳；请用最新参数重新搜索。' });
        return;
      }
      dispatch({ type: 'lift/setBundle', bundle: b });
      setCriterion('shortest');
      setFocusStep(null);
      setDiagnostic(null);
      const chosen = b.shortest;
      const existingRun = now.runs[r.id];
      if (chosen) {
        if (!(existingRun && existingRun.criterion === 'shortest' && existingRun.solutionKey === solutionKeyOf(chosen))) {
          dispatch({ type: 'lift/upsertRun', run: makeRun(r, chosen) });
        }
        const parts: string[] = [];
        if (b.shortest) parts.push(`最短路 ${b.shortest.stepCount} 步/余量 ${b.shortest.pathMargin ?? '—'}`);
        if (b.margin) parts.push(`余量优先 ${b.margin.stepCount} 步/余量 ${b.margin.pathMargin ?? '—'}`);
        setMessage({
          kind: b.shortest || b.margin ? 'ok' : 'warn',
          text: parts.length
            ? `搜索完成：${parts.join('；')}。每条路径均经逐扫掠复核，可单步执行或跳到瓶颈。`
            : b.stats.exhausted
              ? `H=${r.maxSteps} 层有限图已搜尽，两种准则在 H 内均无完整路径（H 约束结论，不代表无限图不可达）。`
              : '预算/取消后未得到完整路径；已保留覆盖统计，可增大预算重试，未找到不等于不可达。',
        });
      } else {
        setMessage({
          kind: 'warn',
          text: b.stats.exhausted
            ? `H=${r.maxSteps} 层已搜尽，H 内无合法完整路径。`
            : '预算耗尽或取消，未取得完整路径；覆盖统计已保留，可增大预算重试。',
        });
      }
    } catch (e) {
      setMessage({ kind: 'err', text: `搜索出错：${(e as Error).message}` });
    } finally {
      setSearching(false);
      abortRef.current = null;
    }
  }, []);

  // 首次水合后仅对标准样例自动搜索（已有路径则不重搜，支持刷新恢复）；
  // 从确认装载派生、恢复样例都由各自按钮显式触发搜索，避免并发双搜。
  useEffect(() => {
    if (!hydrated) return;
    const rid = state.activeRequestId;
    if (!rid || rid !== CANONICAL_REQUEST_ID) return;
    const r = state.requests[rid];
    const s = r ? state.sites[r.siteId] : null;
    if (r && s && !state.bundles[rid] && autoRanKeyRef.current !== rid) {
      autoRanKeyRef.current = rid;
      void runSearch({ site: s, req: r });
    }
  }, [hydrated, state.activeRequestId, state.requests, state.sites, state.bundles, runSearch]);

  const cancelSearch = () => {
    if (abortRef.current) abortRef.current.aborted = true;
  };

  const changeCriterion = (c: Criterion) => {
    setCriterion(c);
    setFocusStep(null);
    setDiagnostic(null);
    if (!req || !bundle) return;
    const solC = bundle[c];
    if (!solC) return;
    const existing = stateRef.current.runs[req.id];
    if (existing && existing.criterion === c && existing.solutionKey === solutionKeyOf(solC)) return;
    dispatch({ type: 'lift/upsertRun', run: makeRun(req, solC) });
  };

  // ---------- 执行守卫与游标操作 ----------
  const guardExecution = (): { ok: true } | { ok: false; msg: string } => {
    if (!req || !site || !sol) return { ok: false, msg: '当前准则还没有已核路径，请先搜索。' };
    if (stale) return { ok: false, msg: '路径与当前场地/申请版本不一致，请重新搜索后再执行。' };
    if (run && !runIsCurrent(run, req, site, sol)) return { ok: false, msg: '执行游标引用的路径版本已失效，请重新选择准则或搜索。' };
    if (!baseCheck.ok) return { ok: false, msg: baseCheck.text };
    return { ok: true };
  };

  const persistRun = (r: LiftRun) => {
    dispatch({ type: 'lift/upsertRun', run: r });
    void storageRef.current.putRun(r).catch(() => undefined);
  };

  // 普通函数：每次渲染拿到最新 state 闭包；自动播放定时器通过 autoStepRef 始终调用最新版。
  const doStep = () => {
    const g = guardExecution();
    if (!g.ok) {
      stopAutoTimer();
      setMessage({ kind: 'err', text: g.msg });
      return;
    }
    const cur = stateRef.current;
    const rq = cur.activeRequestId ? cur.requests[cur.activeRequestId] : null;
    const st = rq ? cur.sites[rq.siteId] : null;
    const bd = rq ? cur.bundles[rq.id] : null;
    const sl: LiftSolution | null = (bd?.[criterion] ?? null) as LiftSolution | null;
    if (!rq || !st || !sl) return;
    const baseRun = cur.runs[rq.id] ?? makeRun(rq, sl);
    const next = advanceRun(baseRun, rq, sl);
    persistRun(next);
    setFocusStep(Math.max(0, next.cursor - 1));
    if (next.phase === 'arrived') {
      stopAutoTimer();
      setMessage({ kind: 'ok', text: `已完成全部 ${next.cursor} 个动作到达目标；请核对支承后「确认落位并更新装载」。` });
    }
  };
  autoStepRef.current = doStep;

  const toggleAuto = () => {
    if (autoPlaying) {
      if (autoTimerRef.current !== null) window.clearInterval(autoTimerRef.current);
      autoTimerRef.current = null;
      setAutoPlaying(false);
      return;
    }
    const g = guardExecution();
    if (!g.ok) {
      setMessage({ kind: 'err', text: g.msg });
      return;
    }
    setAutoPlaying(true);
    autoTimerRef.current = window.setInterval(() => autoStepRef.current(), 650);
  };

  const cancelExecution = () => {
    if (autoTimerRef.current !== null) {
      window.clearInterval(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    setAutoPlaying(false);
    if (!run || !req || !sol) return;
    const next = cancelRun(run);
    persistRun(next);
    setMessage({
      kind: 'warn',
      text: `已取消执行：箱保存在动作 ${next.cursor} 后的实际悬停位置 (${next.hoverNode.join(',')})，由虚构吊具承托，状态为待归位；系统不会自动返回源位。可继续单步前进，或显式退格/全部归位。`,
    });
  };

  const retreatOne = () => {
    const g = guardExecution();
    if (!g.ok) {
      setMessage({ kind: 'err', text: g.msg });
      return;
    }
    if (!req || !sol) return;
    const baseRun = run ?? makeRun(req, sol);
    const next = retreatRun(baseRun, req, sol);
    persistRun(next);
    setFocusStep(Math.max(0, next.cursor - 1));
  };

  const returnAll = () => {
    const g = guardExecution();
    if (!g.ok) {
      setMessage({ kind: 'err', text: g.msg });
      return;
    }
    if (!req || !sol) return;
    const baseRun = run ?? makeRun(req, sol);
    const next = returnToSourceRun(baseRun, req, sol);
    persistRun(next);
    setFocusStep(null);
    setMessage({ kind: 'ok', text: '已沿同一条已核路径的反向扫掠逐格归位到源节点；反向扫掠包络与正向动作相同，证据可复用。' });
  };

  const jumpBottleneck = () => {
    if (!req || !sol) return;
    const bi = bottleneckIndex(sol);
    if (bi < 0) return;
    const baseRun = run ?? makeRun(req, sol);
    const next = jumpRunCursor(baseRun, req, sol, bi);
    persistRun(next);
    setFocusStep(bi);
    const step = sol.steps[bi];
    setMessage({ kind: 'ok', text: `已跳到瓶颈动作 #${bi + 1}（${step.dir}，该动作间隙 ${step.actionMargin}）；3D 中红色/青色高亮其扫掠，可单步执行该动作。` });
  };

  const confirmLanding = () => {
    const g = guardExecution();
    if (!g.ok) {
      setMessage({ kind: 'err', text: g.msg });
      return;
    }
    if (!canConfirm || !req || !sol || !run) {
      setMessage({ kind: 'err', text: '只有完整走完全部动作、版本一致且目标支承核对通过，才能确认落位。' });
      return;
    }
    if (!landingCheck?.ok) {
      setMessage({ kind: 'err', text: `目标支承核对未通过：${landingCheck?.violations.join('；') ?? ''}` });
      return;
    }
    if (req.base.kind === 'project-confirmed') {
      const payload: LiftLandingPayload = {
        cargoId: req.cargoId,
        pos: [...req.target] as IVec3,
        orientation: req.orientation === 'FIXED' ? 'XYZ' : req.orientation,
        supportId: landingCheck.carrierId,
      };
      const res = onLandLift(payload);
      if (!res.ok) {
        setMessage({ kind: 'err', text: `落位被主工程独立校验拒绝：${res.error ?? '未知原因'}；装载确认未更新。` });
        return;
      }
    }
    const next = { ...run, phase: 'confirmed' as const, pendingReturn: false, updatedAt: new Date().toISOString() };
    persistRun(next);
    setMessage({
      kind: 'ok',
      text: req.base.kind === 'project-confirmed'
        ? `落位完成：${req.cargoId} 已在目标 (${req.target.join(',')}) 就位，主工程草稿与装载确认已更新到新版本（可在「装载编辑」模式查看）。`
        : '标准样例已完整执行并确认落位；该样例为独立虚构场地，不改动主工程装载。',
    });
  };

  // ---------- 场地/申请编辑 ----------
  const applyH = (h: number) => {
    if (!req) return;
    stopAutoTimer();
    dispatch({ type: 'lift/upsertRequest', request: { ...req, maxSteps: h } });
    setMessage({ kind: 'warn', text: `H 已改为 ${h}；旧路径基于 H=${req.maxSteps}，已标记过期，请重新搜索。` });
  };

  const applyOrder = (order: MoveDir[]) => {
    if (!req) return;
    const valid = order.length === 6 && new Set(order).size === 6 && order.every((d) => ['x+', 'x-', 'y+', 'y-', 'z+', 'z-'].includes(d));
    if (!valid) {
      setMessage({ kind: 'err', text: '方向顺序必须是 x+/x-/y+/y-/z+/z- 六个方向的完整排列。' });
      return;
    }
    stopAutoTimer();
    dispatch({ type: 'lift/upsertRequest', request: { ...req, directionOrder: order } });
    setMessage({ kind: 'warn', text: '平局裁决方向顺序已更新；旧路径已过期，请重新搜索。' });
  };

  const applyLock = (lock: { axis: 0 | 1 | 2; value: number } | null) => {
    if (!req) return;
    stopAutoTimer();
    dispatch({ type: 'lift/upsertRequest', request: { ...req, lock } });
    setMessage({ kind: 'warn', text: lock ? `轴锁已设为 ${'xyz'[lock.axis]}=${lock.value}；旧路径已过期，请重新搜索。` : '轴锁已解除（三轴自由）；旧路径已过期，请重新搜索。' });
  };

  const updateSiteAndEval = (nextSite: LiftSite, nextReq: LiftRequest) => {
    stopAutoTimer();
    dispatch({ type: 'lift/upsertSite', site: nextSite });
    dispatch({ type: 'lift/upsertRequest', request: nextReq });
  };

  const toggleEval = (obstacleId: string, evaluate: boolean) => {
    if (!site || !req) return;
    const nextObstacles = site.obstacles.map((o) => (o.id === obstacleId ? { ...o, evaluateClearance: evaluate } : o));
    let evalIds = nextObstacles.filter((o) => o.evaluateClearance).map((o) => o.id);
    if (evalIds.length === 0) {
      setMessage({ kind: 'err', text: '操作间隙评价隔挡集合必须非空，至少保留一个。' });
      return;
    }
    const nextSite: LiftSite = { ...site, obstacles: nextObstacles, siteVersion: site.siteVersion + 1, updatedAt: new Date().toISOString() };
    const nextReq: LiftRequest = { ...req, clearanceObstacleIds: evalIds };
    updateSiteAndEval(nextSite, nextReq);
    setMessage({ kind: 'warn', text: '间隙评价集合已修改，场地版本 +1，旧路径过期，请重新搜索。' });
  };

  const addTemp = (spec: { label: string; min: IVec3; max: IVec3 }) => {
    if (!site || !req) return;
    if (spec.min.some((v, i) => spec.max[i] < v)) {
      setMessage({ kind: 'err', text: '临时障碍最大角必须各轴不小于最小角。' });
      return;
    }
    const id = `temp-${site.siteVersion + 1}-${site.obstacles.length}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    const obstacle = {
      id, label: spec.label, min: spec.min, max: spec.max, kind: 'temporary' as const, temporary: true, evaluateClearance: false,
    };
    const nextSite: LiftSite = { ...site, obstacles: [...site.obstacles, obstacle], siteVersion: site.siteVersion + 1, updatedAt: new Date().toISOString() };
    updateSiteAndEval(nextSite, req);
    setMessage({ kind: 'warn', text: `已添加临时障碍「${spec.label}」；它参与全部碰撞检查（默认不评价间隙，可在列表勾选）。旧路径过期，请重新搜索。` });
  };

  const removeObstacle = (id: string) => {
    if (!site || !req) return;
    const target = site.obstacles.find((o) => o.id === id);
    const wasEval = req.clearanceObstacleIds.includes(id);
    const nextObstacles = site.obstacles.filter((o) => o.id !== id);
    let evalIds = req.clearanceObstacleIds.filter((x) => x !== id);
    if (wasEval && evalIds.length === 0) {
      setMessage({ kind: 'err', text: '不能删除最后一个间隙评价隔挡；请先勾选其他隔挡。' });
      return;
    }
    const nextSite: LiftSite = { ...site, obstacles: nextObstacles, siteVersion: site.siteVersion + 1, updatedAt: new Date().toISOString() };
    const nextReq: LiftRequest = { ...req, clearanceObstacleIds: evalIds };
    updateSiteAndEval(nextSite, nextReq);
    setMessage({ kind: 'warn', text: `已删除障碍「${target?.label ?? id}」，场地版本 +1，旧路径过期，请重新搜索。` });
  };

  const resetCanonical = () => {
    const canon = createCanonicalScenario();
    stopAutoTimer();
    dispatch({ type: 'lift/upsertSite', site: canon.site });
    dispatch({ type: 'lift/upsertRequest', request: canon.request });
    dispatch({ type: 'lift/setActive', siteId: canon.site.id, requestId: canon.request.id });
    setCriterion('shortest');
    setFocusStep(null);
    setDiagnostic(null);
    setReplayReport(null);
    setDeriveMessage(null);
    setMessage({ kind: 'ok', text: '已恢复题目标准样例（10×8×1、源(1,1,0)、目标(8,1,0)、z锁0、隔挡 P、H=17）。' });
    void runSearch({ site: canon.site, req: canon.request });
  };

  const derive = () => {
    if (!deriveCargoId) return;
    const res = deriveLiftFromConfirmed(project, projectId, deriveCargoId);
    setDeriveMessage(res.error ?? null);
    stopAutoTimer();
    dispatch({ type: 'lift/upsertSite', site: res.site });
    dispatch({ type: 'lift/upsertRequest', request: res.request });
    dispatch({ type: 'lift/setActive', siteId: res.site.id, requestId: res.request.id });
    setCriterion('shortest');
    setFocusStep(null);
    setDiagnostic(null);
    if (res.movableIds.length) setDeriveCargoId(res.movableIds[0]);
    setMessage({
      kind: res.error ? 'warn' : 'ok',
      text: res.error ? `场景已生成但有提示：${res.error}` : `已从确认装载派生 ${res.request.cargoId} 的吊移场景（网格 ${res.site.grid.join('×')}），开始搜索。`,
    });
    if (!res.error) void runSearch({ site: res.site, req: res.request });
  };

  // ---------- 诊断与证据 ----------
  const diagnose = (from: IVec3, dir: MoveDir) => {
    if (!site || !req) return;
    const ev = evaluateAction(site, req, from, dir, 0);
    setDiagnostic(ev);
    setFocusStep(null);
  };

  const exportEvidence = () => {
    if (!site || !req || !bundle) {
      setMessage({ kind: 'err', text: '请先完成搜索，再导出证据。' });
      return;
    }
    const doc = buildEvidenceDocument(site, req, bundle, run);
    downloadText(`${req.id}-evidence.json`, exportLiftEvidenceJSON(doc));
    setMessage({ kind: 'ok', text: '已导出逐步位置、碰撞与间隙证据 JSON（自包含原场地与执行游标）。' });
  };

  const replayCurrent = () => {
    if (!site || !req || !bundle) {
      setMessage({ kind: 'err', text: '请先完成搜索，再重放证据。' });
      return;
    }
    const text = exportLiftEvidenceJSON(buildEvidenceDocument(site, req, bundle, run));
    const report = replayEvidenceText(text);
    setReplayReport(report);
    setMessage({ kind: report.ok ? 'ok' : 'err', text: report.ok ? `重放通过：逐扫掠复核 ${report.checkedActions} 个动作全部一致。` : '重放发现证据不一致，见报告。' });
  };

  const importReplay = async (file: File) => {
    const text = await file.text();
    const report = replayEvidenceText(text);
    setReplayReport(report);
    setMessage({ kind: report.ok ? 'ok' : 'err', text: report.ok ? `导入证据重放通过：${report.checkedActions} 个动作。` : '导入证据重放未通过，见报告。' });
  };

  function stopAutoTimer() {
    if (autoTimerRef.current !== null) {
      window.clearInterval(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    setAutoPlaying(false);
  }

  if (!req || !site) {
    return (
      <div className="main lift-workspace" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div className="warn-box">吊移工作区初始化中…若长时间无内容，请刷新页面（数据保存在本机浏览器）。</div>
      </div>
    );
  }

  const panelProps: LiftPanelProps = {
    project,
    movableIds,
    deriveCargoId,
    deriveMessage,
    onDeriveCargoChange: setDeriveCargoId,
    onDerive: derive,

    site,
    req,
    bundle,
    criterion,
    solution: sol,
    run,
    stale,
    baseOk: baseCheck.ok,
    baseText: baseCheck.text,
    storageBackend,

    searching,
    progress,
    searchBudget,
    onSearchBudgetChange: setSearchBudget,
    onSearch: () => void runSearch(),
    onCancelSearch: cancelSearch,
    onCriterionChange: changeCriterion,

    autoPlaying,
    onStep: doStep,
    onAutoToggle: toggleAuto,
    onCancelRun: cancelExecution,
    onRetreatOne: retreatOne,
    onReturnAll: returnAll,
    onJumpBottleneck: jumpBottleneck,
    onConfirmLand: confirmLanding,
    canConfirm,
    landingCheck,

    focusStep,
    onFocusStep: (i) => {
      setFocusStep(i);
      if (i !== null) setDiagnostic(null);
    },
    diagnostic,
    onDiagnose: diagnose,

    onApplyH: applyH,
    onApplyOrder: applyOrder,
    onApplyLock: applyLock,
    onToggleEval: toggleEval,
    onAddTemp: addTemp,
    onRemoveObstacle: removeObstacle,
    onResetCanonical: resetCanonical,

    onExport: exportEvidence,
    onReplayCurrent: replayCurrent,
    onImportReplay: (f) => void importReplay(f),
    replayReport,

    message,
  };

  return (
    <div className="main lift-workspace">
      <LiftViewport
        site={site}
        dims={req.dims}
        source={req.source}
        target={req.target}
        solution={sol}
        cursor={run?.cursor ?? 0}
        focusStep={focusStep}
        rejectView={diagnostic ? {
          sweep: diagnostic.sweep,
          hitIds: diagnostic.collisions.map((c) => c.obstacleId).filter((x): x is string => !!x),
          label: '诊断动作',
        } : null}
      />
      <LiftPanel {...panelProps} />
    </div>
  );
}
