/**
 * 独立全图参考证明器：刻意使用与主搜索（分层标签 DP）不同的算法，
 * 对同一份场地/申请重新求两种准则的结果，供测试与证据交叉核对：
 *
 * 1. referenceShortest：在全部合法边上做普通 BFS（邻接按声明方向顺序），
 *    首次发现目标即得到「方向秩序列字典序」的最短路；
 * 2. referenceMaxMarginWithinH：对间隙阈值 m 从大到小做「只保留 clearance>=m 边」
 *    的 BFS，求到达目标的最短步数；第一个最短步数 <= H 的 m 即 H 内最大余量。
 *
 * 两者都基于 evaluateAction 的逐扫掠精确判定（几何事实只有一份），
 * 但图搜索策略独立，不预设任何画线结果。
 */
import { LiftRequest, LiftSite, MoveDir, dirRank } from './types';
import { enumerateNodes, evaluateAction } from './geometry';

export interface ReferencePath {
  dirs: MoveDir[];
  nodes: [number, number, number][];
  steps: number;
  margin: number | null;
  /** 每条边的实际间隙（重算证据）。 */
  edgeMargins: number[];
}

export interface ReferenceResult {
  /** 全图最短路（不受 H 裁剪；仍受轴锁/网格域约束）。 */
  shortest: ReferencePath | null;
  /** H 内最大余量准则结果。 */
  marginWithinH: { margin: number; path: ReferencePath } | null;
  /** 阈值扫描明细（每个 m 的 BFS 最短距离，Infinity=不可达）。 */
  thresholdScan: { margin: number; shortestSteps: number | null }[];
  /** 图节点数 / 边评估数（参考实现自己计数）。 */
  domainNodes: number;
  edgeChecks: number;
}

function expansionDirs(req: LiftRequest): MoveDir[] {
  return req.directionOrder.filter((d) => (req.lock ? d[0] !== 'xyz'[req.lock.axis] : true));
}

const key = (p: [number, number, number]) => p.join(',');

interface BfsOutcome {
  path: ReferencePath | null;
  edgeChecks: number;
}

/**
 * 普通 BFS。edgeFilter 决定边是否可用（默认要求动作合法）；
 * minClearance 给出时额外要求动作间隙 >= 阈值。
 * 邻接按 dirs（声明顺序）展开，父节点首次发现即定案 → 确定性方向序平局。
 */
function bfs(
  site: LiftSite,
  req: LiftRequest,
  opts: { minClearance?: number; respectH?: boolean } = {},
): BfsOutcome {
  const dirs = expansionDirs(req);
  const src = req.source;
  const tgt = req.target;
  const parent = new Map<string, { fromKey: string; dir: MoveDir } | null>();
  parent.set(key(src), null);
  const queue: [number, number, number][] = [src];
  let head = 0;
  let edgeChecks = 0;

  while (head < queue.length) {
    const cur = queue[head++];
    if (key(cur) === key(tgt)) break;
    for (const d of dirs) {
      edgeChecks++;
      const ev = evaluateAction(site, req, cur, d, 0);
      if (!ev.legal) continue;
      if (opts.minClearance !== undefined && ev.actionMargin < opts.minClearance) continue;
      if (parent.has(key(ev.to))) continue;
      parent.set(key(ev.to), { fromKey: key(cur), dir: d });
      queue.push(ev.to);
    }
  }

  if (!parent.has(key(tgt))) return { path: null, edgeChecks };

  // 回溯方向序列
  const dirsRev: MoveDir[] = [];
  const nodesRev: [number, number, number][] = [tgt];
  let curKey = key(tgt);
  while (parent.get(curKey)!) {
    const pe = parent.get(curKey)!;
    dirsRev.push(pe.dir);
    const [x, y, z] = pe.fromKey.split(',').map(Number) as [number, number, number];
    nodesRev.push([x, y, z]);
    curKey = pe.fromKey;
  }
  const dirsOut = dirsRev.reverse();
  const nodesOut = nodesRev.reverse();
  // 用逐扫掠证据计算余量（再次精确评估，不相信 BFS 内的临时值）
  const edgeMargins: number[] = [];
  let edgeChecks2 = edgeChecks;
  for (let i = 0; i < dirsOut.length; i++) {
    const ev = evaluateAction(site, req, nodesOut[i], dirsOut[i], i + 1);
    edgeChecks2++;
    if (!ev.legal) return { path: null, edgeChecks: edgeChecks2 }; // 理论不可达
    edgeMargins.push(ev.actionMargin);
  }
  const margin = edgeMargins.length ? Math.min(...edgeMargins) : null;
  return {
    path: { dirs: dirsOut, nodes: nodesOut, steps: dirsOut.length, margin, edgeMargins },
    edgeChecks: edgeChecks2,
  };
}

/** 独立参考：最短路 + H 内最大余量（阈值 BFS 扫描）。 */
export function referenceSolve(site: LiftSite, req: LiftRequest): ReferenceResult {
  const domainNodes = enumerateNodes(site, req).length;
  const shortBfs = bfs(site, req);
  let edgeChecks = shortBfs.edgeChecks;

  // 间隙上界：评价隔挡数与坐标跨度决定的理论最大 L∞ 距离（保守取网格最大边长）
  const maxM = Math.max(...site.grid, req.dims.length ? Math.max(...req.dims) : 1);
  const thresholdScan: ReferenceResult['thresholdScan'] = [];
  let bestMarginPath: ReferencePath | null = null;
  let bestM = -1;
  for (let m = maxM; m >= 0; m--) {
    const r = bfs(site, req, { minClearance: m });
    edgeChecks += r.edgeChecks;
    if (r.path && r.path.steps <= req.maxSteps) {
      thresholdScan.push({ margin: m, shortestSteps: r.path.steps });
      if (m > bestM) {
        bestM = m;
        bestMarginPath = r.path;
      }
      break; // 从大到小，第一个可行阈值即最大余量
    }
    thresholdScan.push({ margin: m, shortestSteps: r.path ? r.path.steps : null });
  }

  return {
    shortest: shortBfs.path,
    marginWithinH: bestMarginPath ? { margin: bestM, path: bestMarginPath } : null,
    thresholdScan,
    domainNodes,
    edgeChecks,
  };
}

/** 把参考路径的方向秩键也算出来，便于与主搜索平局序列比对。 */
export function referenceTieKey(req: LiftRequest, path: ReferencePath): number[] {
  return path.dirs.map((d) => dirRank(req.directionOrder, d));
}
