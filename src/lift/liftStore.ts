/**
 * 吊移工作区状态：场地 / 申请 / 路径包 / 执行游标四份数据分表存放，
 * reducer 只做确定性状态迁移；持久化由 LiftWorkspace 按切片单独写存储。
 * 执行游标状态机为纯函数，便于测试「单步不多走、取消保位、显式归位」。
 */
import {
  LiftPathBundle,
  LiftRequest,
  LiftRun,
  LiftSite,
  LiftSolution,
  nodeAtCursor,
  requestFingerprint,
  siteFingerprint,
  solutionKeyOf,
} from './types';

export interface LiftPersistState {
  sites: Record<string, LiftSite>;
  requests: Record<string, LiftRequest>;
  bundles: Record<string, LiftPathBundle>;
  runs: Record<string, LiftRun>;
  activeSiteId: string | null;
  activeRequestId: string | null;
}

export const EMPTY_LIFT_STATE: LiftPersistState = {
  sites: {},
  requests: {},
  bundles: {},
  runs: {},
  activeSiteId: null,
  activeRequestId: null,
};

export type LiftAction =
  | { type: 'lift/hydrate'; state: LiftPersistState }
  | { type: 'lift/seed'; site: LiftSite; request: LiftRequest }
  | { type: 'lift/upsertSite'; site: LiftSite }
  | { type: 'lift/upsertRequest'; request: LiftRequest }
  | { type: 'lift/setBundle'; bundle: LiftPathBundle }
  | { type: 'lift/upsertRun'; run: LiftRun }
  | { type: 'lift/setActive'; siteId?: string | null; requestId?: string | null }
  | { type: 'lift/clearBundleFor'; requestId: string }
  | { type: 'lift/reset' };

export function liftReducer(state: LiftPersistState, action: LiftAction): LiftPersistState {
  switch (action.type) {
    case 'lift/hydrate':
      return action.state;
    case 'lift/seed': {
      // 种子只在不存在时写入，不覆盖用户已保存的同 id 数据
      const sites = state.sites[action.site.id] ? state.sites : { ...state.sites, [action.site.id]: action.site };
      const requests = state.requests[action.request.id]
        ? state.requests
        : { ...state.requests, [action.request.id]: action.request };
      return {
        ...state,
        sites,
        requests,
        activeSiteId: state.activeSiteId ?? action.site.id,
        activeRequestId: state.activeRequestId ?? action.request.id,
      };
    }
    case 'lift/upsertSite':
      return { ...state, sites: { ...state.sites, [action.site.id]: action.site } };
    case 'lift/upsertRequest':
      return { ...state, requests: { ...state.requests, [action.request.id]: action.request } };
    case 'lift/setBundle':
      return { ...state, bundles: { ...state.bundles, [action.bundle.requestId]: action.bundle } };
    case 'lift/upsertRun':
      return { ...state, runs: { ...state.runs, [action.run.requestId]: action.run } };
    case 'lift/setActive':
      return {
        ...state,
        activeSiteId: action.siteId !== undefined ? action.siteId : state.activeSiteId,
        activeRequestId: action.requestId !== undefined ? action.requestId : state.activeRequestId,
      };
    case 'lift/clearBundleFor': {
      const bundles = { ...state.bundles };
      delete bundles[action.requestId];
      return { ...state, bundles };
    }
    case 'lift/reset':
      return { ...EMPTY_LIFT_STATE };
    default:
      return state;
  }
}

// ---------- 执行游标状态机（纯函数） ----------

export function makeRun(req: LiftRequest, sol: LiftSolution, now: string = new Date().toISOString()): LiftRun {
  return {
    requestId: req.id,
    criterion: sol.criterion,
    solutionKey: solutionKeyOf(sol),
    cursor: 0,
    phase: 'ready',
    hoverNode: [...req.source] as [number, number, number],
    pendingReturn: false,
    executedActionNos: [],
    lastError: null,
    updatedAt: now,
  };
}

function withCursor(run: LiftRun, req: LiftRequest, sol: LiftSolution, cursor: number, patch: Partial<LiftRun>, now: string): LiftRun {
  const c = Math.max(0, Math.min(cursor, sol.steps.length));
  return {
    ...run,
    cursor: c,
    hoverNode: nodeAtCursor(req, sol, c),
    executedActionNos: Array.from({ length: c }, (_, i) => i + 1),
    updatedAt: now,
    ...patch,
  };
}

/** 前进一步（单步/自动播放共用）：每次恰好 +1，重复调用同一动作不会多走。 */
export function advanceRun(run: LiftRun, req: LiftRequest, sol: LiftSolution, now: string = new Date().toISOString()): LiftRun {
  if (run.phase === 'confirmed') return run;
  if (run.cursor >= sol.steps.length) {
    return withCursor(run, req, sol, run.cursor, { phase: 'arrived', pendingReturn: false, lastError: null }, now);
  }
  const next = run.cursor + 1;
  const arrived = next >= sol.steps.length;
  return withCursor(run, req, sol, next, {
    phase: arrived ? 'arrived' : 'playing',
    pendingReturn: false,
    lastError: null,
  }, now);
}

/** 中途取消/停止：保留当前实际悬停位置，置待归位，绝不自动回源。 */
export function cancelRun(run: LiftRun, now: string = new Date().toISOString()): LiftRun {
  if (run.phase === 'arrived' || run.phase === 'confirmed' || run.cursor === 0) {
    // 已到目标或尚在源位：取消不产生待归位
    return { ...run, phase: run.cursor === 0 ? 'ready' : run.phase, pendingReturn: false, updatedAt: now };
  }
  return { ...run, phase: 'cancelled', pendingReturn: true, updatedAt: now };
}

/** 显式归位一步：沿已核路径反向退一格（反向扫掠包络与正向同一盒，证据可复用）。 */
export function retreatRun(run: LiftRun, req: LiftRequest, sol: LiftSolution, now: string = new Date().toISOString()): LiftRun {
  if (run.cursor <= 0) return withCursor(run, req, sol, 0, { phase: 'ready', pendingReturn: false }, now);
  const next = run.cursor - 1;
  return withCursor(run, req, sol, next, {
    phase: next === 0 ? 'ready' : 'returning',
    pendingReturn: next > 0,
  }, now);
}

/** 手动定位游标（跳到瓶颈/点击步骤）：只改变检视位置，不改变已核路径。 */
export function jumpRunCursor(
  run: LiftRun,
  req: LiftRequest,
  sol: LiftSolution,
  cursor: number,
  now: string = new Date().toISOString(),
): LiftRun {
  const c = Math.max(0, Math.min(cursor, sol.steps.length));
  const phase: LiftRun['phase'] =
    run.phase === 'confirmed' ? 'confirmed' : c >= sol.steps.length ? 'arrived' : run.phase === 'cancelled' || run.phase === 'returning' ? run.phase : 'paused';
  return withCursor(run, req, sol, c, { phase, pendingReturn: run.pendingReturn }, now);
}

/** 显式全部归位：沿已核反向扫掠回到源节点，清除待归位。 */
export function returnToSourceRun(
  run: LiftRun,
  req: LiftRequest,
  sol: LiftSolution,
  now: string = new Date().toISOString(),
): LiftRun {
  return withCursor(run, req, sol, 0, { phase: 'ready', pendingReturn: false, lastError: null }, now);
}

/** 确认落位：仅在走完全程时允许。 */
export function confirmRun(run: LiftRun, now: string = new Date().toISOString()): LiftRun {
  if (run.cursor < 1) return run;
  return { ...run, phase: 'confirmed', pendingReturn: false, lastError: null, updatedAt: now };
}

/** 瓶颈动作下标（0-based）：路径余量第一次出现最小值的动作。 */
export function bottleneckIndex(sol: LiftSolution): number {
  if (sol.steps.length === 0) return -1;
  let idx = 0;
  let min = Infinity;
  sol.steps.forEach((s, i) => {
    if (s.actionMargin < min) {
      min = s.actionMargin;
      idx = i;
    }
  });
  return idx;
}

/** 路径包/方案与当前场地、申请的指纹是否一致（场地或 H 等修改后即失效）。 */
export function bundleIsCurrent(bundle: LiftPathBundle | null | undefined, req: LiftRequest, site: LiftSite): boolean {
  if (!bundle) return false;
  return bundle.siteFingerprint === siteFingerprint(site) && bundle.requestFingerprint === requestFingerprint(req);
}

/** 路径/申请/场地指纹是否与运行引用一致（防旧路径晚到、场地修改后误执行）。 */
export function runIsCurrent(run: LiftRun, req: LiftRequest, site: LiftSite, sol: LiftSolution | null): boolean {
  if (!sol) return false;
  return (
    run.requestId === req.id &&
    run.criterion === sol.criterion &&
    run.solutionKey === solutionKeyOf(sol) &&
    sol.siteFingerprint === siteFingerprint(site) &&
    sol.requestFingerprint === requestFingerprint(req)
  );
}
