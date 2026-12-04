/**
 * 吊移几何：闭轴盒的精确扫掠、内部穿透判定（接触允许）、L∞ 间隙。
 * 全部计算为整数/精确比较，不做帧采样。
 */
import { Rect, rectContains, rectOverlapArea } from '../geometry';
import type { CargoItem, OrientationKey, Placement } from '../types';
import { worldDims } from '../types';
import {
  ActionEvidence,
  Axis,
  ClearanceEvidence,
  CollisionHit,
  DoorOpening,
  LiftObstacle,
  LiftRequest,
  LiftSite,
  MoveDir,
  RangeBox,
  moveNode,
} from './types';

// 便于场景构建/UI 统一从几何模块取用姿态尺寸函数与类型。
export type { CargoItem, OrientationKey, Placement };
export { worldDims };

export function rangeOfBox(min: number[], max: number[]): RangeBox {
  return { min: [...min] as [number, number, number], max: [...max] as [number, number, number] };
}

/** 节点 p 处被搬箱的闭盒（占据 [p_i, p_i+d_i]）。 */
export function boxAtNode(p: [number, number, number], dims: [number, number, number]): RangeBox {
  return { min: [...p] as [number, number, number], max: [p[0] + dims[0], p[1] + dims[1], p[2] + dims[2]] };
}

/**
 * 一次 1 格动作的轴向扫掠盒：起点盒与终点盒的并集 AABB。
 * 平移量恰为 1 格，扫掠体即整条连续运动轨迹的精确包络。
 */
export function sweepBox(from: [number, number, number], dir: MoveDir, dims: [number, number, number]): RangeBox {
  const to = moveNode(from, dir);
  const a = boxAtNode(from, dims);
  const b = boxAtNode(to, dims);
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

/**
 * 两闭盒的「内部」是否相交。
 * 碰撞规则：扫掠盒内部不能进入障碍内部；仅共面/共边接触（任一轴投影只在边界相等）不算穿透。
 */
export function interiorsIntersect(a: RangeBox, b: RangeBox): boolean {
  for (let i = 0 as Axis; i < 3; i = (i + 1) as Axis) {
    // 该轴内部投影不重叠（含恰好接触）→ 整体无内部相交
    if (a.max[i] <= b.min[i] || b.max[i] <= a.min[i]) return false;
  }
  return true;
}

/** 两闭区间的非负分离间距：投影相交或接触为 0，否则为间隙长度。 */
export function axisSeparation(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.max(a0, b0) - Math.min(a1, b1));
}

/** 两不相交（或仅接触）轴盒的 L∞ 非负距离 = 各轴分离间距的最大值。 */
export function linfDistance(a: RangeBox, b: RangeBox): number {
  return Math.max(
    axisSeparation(a.min[0], a.max[0], b.min[0], b.max[0]),
    axisSeparation(a.min[1], a.max[1], b.min[1], b.max[1]),
    axisSeparation(a.min[2], a.max[2], b.min[2], b.max[2]),
  );
}

/** 节点是否在有限网格域内（箱完整落在 [0,G] 外廓，含边界接触）。 */
export function nodeInDomain(p: [number, number, number], dims: [number, number, number], grid: [number, number, number]): boolean {
  return p[0] >= 0 && p[1] >= 0 && p[2] >= 0 && p[0] + dims[0] <= grid[0] && p[1] + dims[1] <= grid[1] && p[2] + dims[2] <= grid[2];
}

/** 轴锁下节点是否符合锁定层。 */
export function nodeMatchesLock(p: [number, number, number], lock: LiftRequest['lock']): boolean {
  return !lock || p[lock.axis] === lock.value;
}

/** 网格域内全部合法节点（含轴锁过滤），确定性序：z,y,x 升序。 */
export function enumerateNodes(site: LiftSite, req: LiftRequest): [number, number, number][] {
  const [dx, dy, dz] = req.dims;
  const [Gx, Gy, Gz] = site.grid;
  const out: [number, number, number][] = [];
  for (let z = 0; z + dz <= Gz; z++) {
    for (let y = 0; y + dy <= Gy; y++) {
      for (let x = 0; x + dx <= Gx; x++) {
        const p: [number, number, number] = [x, y, z];
        if (nodeMatchesLock(p, req.lock)) out.push(p);
      }
    }
  }
  return out;
}

const BOUNDARY_LABEL: Record<string, string> = {
  'x-': '场地外壁 x=0（车厢/操作区边界）',
  'x+': '场地外壁 x=网格上限',
  'y-': '场地外壁 y=0',
  'y+': '场地外壁 y=网格上限',
  'z-': '地板 z=0',
  'z+': '场地顶界 z=网格上限',
};

/** 外廓穿透诊断：扫掠盒任一部分越出 [0,G] 即命中地板/外壁（接触不算）。 */
export function boundaryCollisions(sweep: RangeBox, grid: [number, number, number]): CollisionHit[] {
  const hits: CollisionHit[] = [];
  const checks: { axis: Axis; low: boolean; face: 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+' }[] = [
    { axis: 0, low: true, face: 'x-' },
    { axis: 0, low: false, face: 'x+' },
    { axis: 1, low: true, face: 'y-' },
    { axis: 1, low: false, face: 'y+' },
    { axis: 2, low: true, face: 'z-' },
    { axis: 2, low: false, face: 'z+' },
  ];
  for (const c of checks) {
    const i = c.axis;
    if (c.low) {
      if (sweep.min[i] < 0) {
        hits.push({
          kind: 'boundary',
          label: BOUNDARY_LABEL[c.face],
          axis: i,
          overlapAxis: i,
          sweepRange: [sweep.min[i], sweep.max[i]],
          obstacleRange: [0, 0],
          message: `扫掠盒在 ${'xyz'[i]} 轴越出场地边界（min=${sweep.min[i]} < 0），穿透${BOUNDARY_LABEL[c.face]}`,
        });
      }
    } else if (sweep.max[i] > grid[i]) {
      hits.push({
        kind: 'boundary',
        label: BOUNDARY_LABEL[c.face],
        axis: i,
        overlapAxis: i,
        sweepRange: [sweep.min[i], sweep.max[i]],
        obstacleRange: [grid[i], grid[i]],
        message: `扫掠盒在 ${'xyz'[i]} 轴越出场地边界（max=${sweep.max[i]} > ${grid[i]}），穿透${BOUNDARY_LABEL[c.face]}`,
      });
    }
  }
  return hits;
}

function obstacleRangeBox(o: LiftObstacle): RangeBox {
  return { min: [...o.min] as [number, number, number], max: [...o.max] as [number, number, number] };
}

/** 与单个障碍的穿透命中证据（含相交轴区间）。 */
export function obstacleCollision(sweep: RangeBox, o: LiftObstacle): CollisionHit | null {
  const ob = obstacleRangeBox(o);
  if (!interiorsIntersect(sweep, ob)) return null;
  // 找一个内部重叠轴作为证据轴（优先重叠长度最小的轴，信息最精确）
  let bestAxis: Axis = 0;
  let bestLen = Infinity;
  for (let i = 0 as Axis; i < 3; i = (i + 1) as Axis) {
    const lo = Math.max(sweep.min[i], ob.min[i]);
    const hi = Math.min(sweep.max[i], ob.max[i]);
    const len = hi - lo; // 内部相交时必 > 0
    if (len > 0 && len < bestLen) {
      bestLen = len;
      bestAxis = i;
    }
  }
  return {
    kind: 'obstacle',
    obstacleId: o.id,
    label: o.label,
    axis: bestAxis,
    overlapAxis: bestAxis,
    sweepRange: [sweep.min[bestAxis], sweep.max[bestAxis]],
    obstacleRange: [o.min[bestAxis], o.max[bestAxis]],
    message: `扫掠盒内部进入障碍「${o.label}」(${o.id})：${'xyz'[bestAxis]} 轴扫掠区间 [${sweep.min[bestAxis]},${sweep.max[bestAxis]}] 与障碍 [${o.min[bestAxis]},${o.max[bestAxis]}] 内部重叠`,
  };
}

/** 对一组评价隔挡计算间隙证据（同一组，逐动作全量评价）。 */
export function clearanceEvidence(sweep: RangeBox, site: LiftSite, ids: string[]): ClearanceEvidence[] {
  const out: ClearanceEvidence[] = [];
  for (const id of ids) {
    const o = site.obstacles.find((x) => x.id === id);
    if (!o) continue; // 请求校验已保证 id 存在；防御性跳过
    const ob = obstacleRangeBox(o);
    const perAxis: [number, number, number] = [
      axisSeparation(sweep.min[0], sweep.max[0], ob.min[0], ob.max[0]),
      axisSeparation(sweep.min[1], sweep.max[1], ob.min[1], ob.max[1]),
      axisSeparation(sweep.min[2], sweep.max[2], ob.min[2], ob.max[2]),
    ];
    out.push({ obstacleId: o.id, label: o.label, perAxis, linf: Math.max(...perAxis) });
  }
  return out;
}

/**
 * 评估一条候选动作：精确扫掠碰撞 + 全障碍检查 + 评价隔挡间隙。
 * 不依赖搜索状态，可被搜索、拒绝诊断、导出重放共用。
 */
export function evaluateAction(
  site: LiftSite,
  req: LiftRequest,
  from: [number, number, number],
  dir: MoveDir,
  actionNo = 0,
): ActionEvidence {
  const to = moveNode(from, dir);
  const sweep = sweepBox(from, dir, req.dims);
  const collisions: CollisionHit[] = [...boundaryCollisions(sweep, site.grid)];
  for (const o of site.obstacles) {
    const hit = obstacleCollision(sweep, o);
    if (hit) collisions.push(hit);
  }
  const clearances = clearanceEvidence(sweep, site, req.clearanceObstacleIds);
  const actionMargin = clearances.length ? Math.min(...clearances.map((c) => c.linf)) : Number.POSITIVE_INFINITY;
  return {
    actionNo,
    from: [...from] as [number, number, number],
    dir,
    to,
    sweep,
    legal: collisions.length === 0,
    collisions,
    clearances,
    actionMargin: Number.isFinite(actionMargin) ? actionMargin : -1,
  };
}

/** 路径余量：所有动作间隙的最小值。空路径返回 null。 */
export function pathMarginOf(steps: ActionEvidence[]): number | null {
  if (steps.length === 0) return null;
  return Math.min(...steps.map((s) => s.actionMargin));
}

// ---------- 门洞墙段生成：明确矩形开口 → 若干固定闭墙盒 ----------

/** 门开在某面时，面内两轴分别是哪两个世界轴。 */
export function faceAxes(face: DoorOpening['face']): { normal: Axis; u: Axis; v: Axis; low: boolean } {
  switch (face) {
    case 'x-':
      return { normal: 0, u: 1, v: 2, low: true };
    case 'x+':
      return { normal: 0, u: 1, v: 2, low: false };
    case 'y-':
      return { normal: 1, u: 0, v: 2, low: true };
    case 'y+':
      return { normal: 1, u: 0, v: 2, low: false };
    case 'z-':
      return { normal: 2, u: 0, v: 1, low: true };
    case 'z+':
      return { normal: 2, u: 0, v: 1, low: false };
  }
}

export interface WallBuildOptions {
  /** 墙沿法线方向的厚度（正整数），默认 1。 */
  thickness?: number;
  /** 墙盒 id 前缀。 */
  idPrefix?: string;
}

/**
 * 按「整面墙 + 明确矩形门洞开口」拆出不覆盖开口的轴对齐闭墙段。
 * 坐标语义：墙占据外廓面附近厚度 t 的闭区间；开口是面内 [a0,a1]×[b0,b1] 的闭矩形。
 * 拆分保证开口区域内无墙（箱体可从开口通过），开口四边以外为固定闭障碍。
 */
export function buildWallSegments(
  grid: [number, number, number],
  opening: DoorOpening,
  opts: WallBuildOptions = {},
): LiftObstacle[] {
  const t = opts.thickness ?? 1;
  const prefix = opts.idPrefix ?? `wall-${opening.id}`;
  const { normal, u, v, low } = faceAxes(opening.face);
  const G = grid;
  // 法线方向墙区间：low 面贴 0 外侧？这里让墙位于场地边界内侧厚度带：
  // low 面（如 x-）墙法向区间 [0, t]；high 面（如 x+）为 [Gn-t, Gn]。
  const nLo = low ? 0 : G[normal] - t;
  const nHi = low ? t : G[normal];
  const uLo = 0;
  const uHi = G[u];
  const vLo = 0;
  const vHi = G[v];
  const [a0, a1] = opening.a;
  const [b0, b1] = opening.b;
  const segments: LiftObstacle[] = [];
  let seq = 0;
  const add = (uRange: [number, number], vRange: [number, number], label: string) => {
    const min: [number, number, number] = [0, 0, 0];
    const max: [number, number, number] = [0, 0, 0];
    min[normal] = nLo;
    max[normal] = nHi;
    min[u] = uRange[0];
    max[u] = uRange[1];
    min[v] = vRange[0];
    max[v] = vRange[1];
    segments.push({ id: `${prefix}-${seq++}`, label: `车壁/墙段（${opening.face} 门洞 ${opening.id}）${label}`, min, max, kind: 'wall' });
  };
  // 开口在 u 方向左侧/右侧两条通高/通宽条
  if (a0 > uLo) add([uLo, a0], [vLo, vHi], '开口 u 负侧');
  if (a1 < uHi) add([a1, uHi], [vLo, vHi], '开口 u 正侧');
  // 开口在 u 区间内、v 方向下方/上方两条
  if (b0 > vLo) add([a0, a1], [vLo, b0], '开口 v 负侧');
  if (b1 < vHi) add([a0, a1], [b1, vHi], '开口 v 正侧');
  return segments;
}

// ---------- 目标完整支承规则（源箱取下后，对其余装载判定） ----------

export interface RemainingBox {
  id: string;
  label: string;
  box: RangeBox;
}

export interface LandingCheck {
  ok: boolean;
  violations: string[];
  /** 几何推导出的承载者 id（z=0 地板时为 null）。 */
  carrierId: string | null;
}

/**
 * 目标落位支承核对（与 validate.ts 的基础完整支承规则一致）：
 * - z=0：由地板支承，允许贴地接触；
 * - z>0：必须恰有一个其余箱顶面同高、且其顶面完整包含目标底面投影；
 *   同高与其他箱顶正面积接触视为多支点拒绝；
 * - 目标盒不得与任何其余障碍/箱内部相交（由路径末扫掠已保证，这里再核一次）。
 */
export function checkTargetLanding(
  targetNode: [number, number, number],
  dims: [number, number, number],
  remaining: RemainingBox[],
  extraObstacles: LiftObstacle[] = [],
): LandingCheck {
  const violations: string[] = [];
  const target = boxAtNode(targetNode, dims);
  // 与其余箱/障碍的内部相交
  for (const r of remaining) {
    if (interiorsIntersect(target, r.box)) violations.push(`目标位与其余箱「${r.label}」体积相交`);
  }
  for (const o of extraObstacles) {
    if (o.kind === 'partition' || o.kind === 'temporary' || o.kind === 'wall' || o.kind === 'cargo') {
      if (interiorsIntersect(target, obstacleRangeBox(o))) violations.push(`目标位与障碍「${o.label}」内部相交`);
    }
  }
  const bottom: Rect = { x: target.min[0], y: target.min[1], w: dims[0], h: dims[1] };
  let carrierId: string | null = null;
  if (targetNode[2] === 0) {
    carrierId = null; // 地板支承
  } else {
    const zBottom = targetNode[2];
    const contacts: { id: string; label: string; box: RangeBox }[] = [];
    for (const r of remaining) {
      const topZ = r.box.max[2];
      if (topZ !== zBottom) continue;
      const rb: Rect = { x: r.box.min[0], y: r.box.min[1], w: r.box.max[0] - r.box.min[0], h: r.box.max[1] - r.box.min[1] };
      if (rectOverlapArea(rb, bottom) > 0) contacts.push(r);
    }
    if (contacts.length === 0) {
      violations.push(`目标底面 z=${zBottom} 离开地板，且下方没有同高箱顶支承（目标失支/悬空）`);
    } else if (contacts.length > 1) {
      violations.push(
        `目标底面与多个箱顶正面积接触（多支点拒绝）：${contacts.map((c) => c.label).join('、')}`,
      );
    } else {
      const c = contacts[0];
      const rb: Rect = { x: c.box.min[0], y: c.box.min[1], w: c.box.max[0] - c.box.min[0], h: c.box.max[1] - c.box.min[1] };
      if (!rectContains(rb, bottom)) {
        violations.push(`承载者「${c.label}」顶面未完整包含目标箱底投影（搭桥/悬挑不允许）`);
      } else {
        carrierId = c.id;
      }
    }
  }
  return { ok: violations.length === 0, violations, carrierId };
}

/** 从主工程确认快照构造「其余箱」盒列表（被搬箱已排除）。 */
export function remainingBoxesFromSnapshot(
  placements: Placement[],
  cargoById: Map<string, CargoItem>,
  movedCargoId: string,
): RemainingBox[] {
  const out: RemainingBox[] = [];
  for (const pl of placements) {
    if (pl.cargoId === movedCargoId) continue;
    const item = cargoById.get(pl.cargoId);
    if (!item) continue;
    const d = worldDims(item.dims, pl.orientation);
    out.push({
      id: pl.cargoId,
      label: `${item.name}(${pl.cargoId})`,
      box: boxAtNode(pl.pos, d),
    });
  }
  return out;
}

/** 找出确认装载中「没有支承后代」的箱：没有任何其他摆放以其为 supportId。 */
export function findLeafCargoIds(placements: Placement[]): string[] {
  const supported = new Set<string>();
  for (const p of placements) if (p.supportId !== null) supported.add(p.supportId);
  return placements.filter((p) => !supported.has(p.cargoId)).map((p) => p.cargoId);
}
