/**
 * 单箱吊移有限图搜索。
 *
 * 图：节点 = 被搬箱左下近角整数位置（网格域 + 轴锁）；
 * 边 = 沿声明轴方向顺序中的 6 向 ±1 动作（锁定轴方向剔除）；
 * 边权证据 = 整动作扫掠盒对全部障碍的精确穿透检查 + 对同一组评价隔挡的 L∞ 间隙。
 *
 * 算法：按步数分层的标签 DP。每个 (层 k, 节点) 只保留一条支配前缀
 * （路径余量越大越优；余量相同按声明方向秩序列字典序）。
 * 路径余量 = 路径上所有动作间隙的最小值，对前缀单调取 min，故支配剪枝安全。
 * 同一份分层表在目标节点的各层标签上分别选出：
 *   - shortest：(步数升, 余量降, 方向秩字典序)
 *   - margin ：(余量降, 步数升, 方向秩字典序)
 * 硬约束 H：只建 0..H 层，任何结果步数 ≤ H；绝不以大间隙为由超 H。
 * 每条入选路径都用 evaluateAction 从方向序列重新逐扫掠证明，不沿用搜索缓存。
 */
import {
  ActionEvidence,
  Criterion,
  LiftPathBundle,
  LiftRequest,
  LiftSolution,
  LiftSearchStats,
  LiftSite,
  LIFT_SOLVER_VERSION,
  MoveDir,
  RejectedEdgeRecord,
  dirRank,
  requestFingerprint,
  siteFingerprint,
} from './types';
import { enumerateNodes, evaluateAction, pathMarginOf } from './geometry';

export interface SolveProgress {
  layer: number;
  statesProcessed: number;
  edgesEvaluated: number;
}

export interface SolveLiftOptions {
  site: LiftSite;
  request: LiftRequest;
  /** 计算预算：最多评估的动作边数；耗尽即停，保留已核路径与覆盖。 */
  maxEdgeChecks?: number;
  onProgress?: (p: SolveProgress) => void;
  /** 外部取消信号（与现有自动装载搜索同风格）。 */
  signal?: { aborted: boolean };
  /** 拒绝诊断记录上限（去重后）。 */
  rejectionCap?: number;
}

interface Label {
  key: string;
  node: [number, number, number];
  /** 前缀余量（首动作为 Infinity）。 */
  margin: number;
  /** 每步方向在声明顺序中的秩（字典序平局键）。 */
  ranks: number[];
  /** 本标签使用的方向（层 0 为 null）。 */
  dir: MoveDir | null;
  /** 父标签所在层的节点 key。 */
  prevNode: string | null;
}

const nodeKey = (p: [number, number, number]) => p.join(',');

/** 方向秩序列字典序：返回 <0 表示 a 更优。 */
export function cmpRanks(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** 方案比较：按准则返回负值表示 a 更优。 */
export function cmpSolution(a: LiftSolution, b: LiftSolution, criterion: Criterion): number {
  const ma = a.pathMargin ?? Number.POSITIVE_INFINITY;
  const mb = b.pathMargin ?? Number.POSITIVE_INFINITY;
  if (criterion === 'shortest') {
    if (a.stepCount !== b.stepCount) return a.stepCount - b.stepCount;
    if (ma !== mb) return mb - ma; // 同步数先最大余量
  } else {
    if (ma !== mb) return mb - ma; // 先最大余量
    if (a.stepCount !== b.stepCount) return a.stepCount - b.stepCount; // 余量同先最短路
  }
  return cmpRanks(a.tieKey, b.tieKey);
}

/** 由方向序列重建完整方案（逐扫掠重新评估，作为最终证明）。 */
export function rebuildSolution(
  site: LiftSite,
  req: LiftRequest,
  criterion: Criterion,
  dirs: MoveDir[],
  provenOptimal: boolean,
  generatedAt: string = new Date().toISOString(),
): LiftSolution {
  let from: [number, number, number] = [...req.source] as [number, number, number];
  const steps: ActionEvidence[] = [];
  const tieKey: number[] = [];
  dirs.forEach((d, i) => {
    const ev = evaluateAction(site, req, from, d, i + 1);
    steps.push(ev);
    tieKey.push(dirRank(req.directionOrder, d));
    from = ev.to;
  });
  return {
    criterion,
    requestId: req.id,
    siteFingerprint: siteFingerprint(site),
    requestFingerprint: requestFingerprint(req),
    steps,
    stepCount: steps.length,
    pathMargin: pathMarginOf(steps),
    tieKey,
    provenOptimal,
    generatedAt,
    solverVersion: LIFT_SOLVER_VERSION,
  };
}

export async function solveLift(options: SolveLiftOptions): Promise<LiftPathBundle> {
  const { site, request: req } = options;
  const budget = options.maxEdgeChecks ?? 500_000;
  const rejectionCap = options.rejectionCap ?? 300;
  const signal = options.signal;
  const H = req.maxSteps;

  // 允许的扩展方向：声明顺序中剔除锁定轴方向（顺序即平局裁决顺序）
  const dirs = req.directionOrder.filter((d) => (req.lock ? d[0] !== 'xyz'[req.lock.axis] : true));

  const domainNodes = enumerateNodes(site, req);
  const srcKey = nodeKey(req.source);
  const tgtKey = nodeKey(req.target);

  const srcLabel: Label = {
    key: srcKey,
    node: [...req.source] as [number, number, number],
    margin: Number.POSITIVE_INFINITY,
    ranks: [],
    dir: null,
    prevNode: null,
  };
  const layers: Map<string, Label>[] = [new Map([[srcKey, srcLabel]])];

  const rejections = new Map<string, RejectedEdgeRecord>();
  let statesProcessed = 0;
  let edgesEvaluated = 0;
  let rejectedEvalCount = 0;
  let budgetStopped = false;
  let aborted = false;
  let lastYield = 0;

  const recordRejection = (from: [number, number, number], dir: MoveDir, layer: number, ev: ActionEvidence) => {
    rejectedEvalCount++;
    const key = `${nodeKey(from)}>${dir}`;
    if (rejections.has(key)) return;
    if (rejections.size >= rejectionCap) return;
    rejections.set(key, {
      from: [...from] as [number, number, number],
      dir,
      to: ev.to,
      evaluatedAtLayer: layer,
      collisions: ev.collisions,
      actionMargin: ev.actionMargin,
    });
  };

  outer: for (let k = 0; k < H; k++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const cur = layers[k];
    const next = new Map<string, Label>();
    layers.push(next); // 第 k+1 层（若中途停止则为部分层）

    for (const label of cur.values()) {
      statesProcessed++;
      for (const dir of dirs) {
        if (signal?.aborted) {
          aborted = true;
          break outer;
        }
        if (edgesEvaluated >= budget) {
          budgetStopped = true;
          break outer;
        }
        const ev = evaluateAction(site, req, label.node, dir, 0);
        edgesEvaluated++;
        if (!ev.legal) {
          recordRejection(label.node, dir, k, ev);
          continue;
        }
        const newMargin = Number.isFinite(label.margin) ? Math.min(label.margin, ev.actionMargin) : ev.actionMargin;
        const rank = dirRank(req.directionOrder, dir);
        const candidate: Label = {
          key: ev.to.join(','),
          node: ev.to,
          margin: newMargin,
          ranks: [...label.ranks, rank],
          dir,
          prevNode: label.key,
        };
        const existing = next.get(candidate.key);
        if (!existing) {
          next.set(candidate.key, candidate);
        } else if (candidate.margin > existing.margin || (candidate.margin === existing.margin && cmpRanks(candidate.ranks, existing.ranks) < 0)) {
          next.set(candidate.key, candidate);
        }
      }
      if (edgesEvaluated - lastYield >= 4096) {
        lastYield = edgesEvaluated;
        options.onProgress?.({ layer: k, statesProcessed, edgesEvaluated });
        await new Promise((r) => setTimeout(r, 0));
        if (signal?.aborted) {
          aborted = true;
          break outer;
        }
      }
    }
    options.onProgress?.({ layer: k + 1, statesProcessed, edgesEvaluated });
  }

  const exhausted = !budgetStopped && !aborted && layers.length === H + 1;

  // 从目标节点在各层的最优标签重建方向序列
  const reconstruct = (k: number, label: Label): MoveDir[] => {
    const dirsOut: MoveDir[] = [];
    let curLabel: Label | undefined = label;
    let layer = k;
    while (curLabel && curLabel.dir) {
      dirsOut.push(curLabel.dir);
      const prevKey = curLabel.prevNode!;
      layer--;
      curLabel = layers[layer]?.get(prevKey);
    }
    return dirsOut.reverse();
  };

  const targetHits: { k: number; label: Label; dirs: MoveDir[] }[] = [];
  layers.forEach((m, k) => {
    const label = m.get(tgtKey);
    if (label) targetHits.push({ k, label, dirs: reconstruct(k, label) });
  });

  const built: Record<Criterion, LiftSolution | null> = { shortest: null, margin: null };
  for (const hit of targetHits) {
    // 重建出的方向数必须与层 k 一致（防御）
    if (hit.dirs.length !== hit.k) continue;
    for (const criterion of ['shortest', 'margin'] as Criterion[]) {
      const sol = rebuildSolution(site, req, criterion, hit.dirs, exhausted);
      // 重建后必须全程合法且首尾一致
      const chainOk =
        sol.steps.length === hit.k &&
        sol.steps.every((s, i) => s.legal && s.from[0] === (i === 0 ? req.source[0] : sol.steps[i - 1].to[0]) && s.from[1] === (i === 0 ? req.source[1] : sol.steps[i - 1].to[1]) && s.from[2] === (i === 0 ? req.source[2] : sol.steps[i - 1].to[2])) &&
        (sol.steps.length === 0 || sol.steps[sol.steps.length - 1].to.every((v, i) => v === req.target[i]));
      if (!chainOk) continue;
      const cur = built[criterion];
      if (!cur || cmpSolution(sol, cur, criterion) < 0) built[criterion] = sol;
    }
  }

  const visitedNodes = new Set<string>();
  for (const m of layers) for (const k of m.keys()) visitedNodes.add(k);

  const stats: LiftSearchStats = {
    domainNodes: domainNodes.length,
    visitedNodes: visitedNodes.size,
    statesEvaluated: statesProcessed,
    edgesEvaluated,
    rejectedEdges: rejectedEvalCount,
    maxLayerReached: layers.length - 1,
    exhausted,
    budgetStopped,
    aborted,
    budget,
  };

  return {
    requestId: req.id,
    siteFingerprint: siteFingerprint(site),
    requestFingerprint: requestFingerprint(req),
    shortest: built.shortest,
    margin: built.margin,
    rejections: [...rejections.values()],
    stats,
    ranAt: new Date().toISOString(),
  };
}

/** 同步版单动作评估的便捷封装（UI 动作检查器使用）。 */
export { evaluateAction };
