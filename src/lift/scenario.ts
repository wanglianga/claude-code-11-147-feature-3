/**
 * 吊移场景工厂：题目标准样例（10×8×1 隔挡）与「从主工程确认装载生成」。
 * 场景数据是普通可序列化对象，不预设任何画好的路径——路径全部由有限图搜索得出。
 */
import { ConfirmedRecord, ProjectState, worldDims } from '../types';
import {
  boxAtNode,
  checkTargetLanding,
  findLeafCargoIds,
  interiorsIntersect,
  remainingBoxesFromSnapshot,
} from './geometry';
import {
  AxisLock,
  DEFAULT_DIRECTION_ORDER,
  LiftBaseRef,
  LiftObstacle,
  LiftRequest,
  LiftSite,
  MoveDir,
  fnv1aHex,
  stableStringify,
} from './types';

export const CANONICAL_SITE_ID = 'lift-canonical-site';
export const CANONICAL_REQUEST_ID = 'lift-canonical-request';
export const CANONICAL_PARTITION_ID = 'partition-P1';
export const CANONICAL_BOX_ID = 'LIFT-BOX';

/**
 * 题目标准样例场地：
 * - 网格 10(X)×8(Y)×1(Z)；
 * - 被搬箱 1³，源左下近角 (1,1,0)，目标 (8,1,0)，z 锁 0；
 * - 内部隔挡 P=[4,6]×[0,4]×[0,1]（闭边界），且仅它参与间隙评价；
 * - 地板与外壁只作不穿透核对（由网格外廓保证），不加入评价集；
 * - H=17，默认轴方向顺序。
 */
export function canonicalSite(now: string = new Date(2026, 0, 1).toISOString()): LiftSite {
  const partition: LiftObstacle = {
    id: CANONICAL_PARTITION_ID,
    label: '内部隔挡 P（[4,6]×[0,4]×[0,1]）',
    min: [4, 0, 0],
    max: [6, 4, 1],
    kind: 'partition',
    evaluateClearance: true,
    note: '题目指定：唯一操作间隙评价对象',
  };
  return {
    id: CANONICAL_SITE_ID,
    name: '标准样例：10×8×1 隔挡绕行',
    grid: [10, 8, 1],
    obstacles: [partition],
    openings: [],
    siteVersion: 1,
    updatedAt: now,
  };
}

export function canonicalBaseRef(): LiftBaseRef {
  const fingerprint = fnv1aHex(
    stableStringify({
      kind: 'scene',
      scene: 'canonical-10x8x1',
      box: { id: CANONICAL_BOX_ID, dims: [1, 1, 1], source: [1, 1, 0] },
      partition: { id: CANONICAL_PARTITION_ID, min: [4, 0, 0], max: [6, 4, 1] },
    }),
  );
  return {
    kind: 'scene',
    cargoVersion: 1,
    draftVersion: 1,
    fingerprint,
  };
}

export function canonicalRequest(now: string = new Date(2026, 0, 1).toISOString()): LiftRequest {
  const lock: AxisLock = { axis: 2, value: 0 };
  return {
    id: CANONICAL_REQUEST_ID,
    siteId: CANONICAL_SITE_ID,
    cargoId: CANONICAL_BOX_ID,
    cargoName: '被搬 1³ 箱（虚构顶吊）',
    orientation: 'XYZ',
    dims: [1, 1, 1],
    source: [1, 1, 0],
    target: [8, 1, 0],
    lock,
    maxSteps: 17,
    directionOrder: [...DEFAULT_DIRECTION_ORDER] as MoveDir[],
    clearanceObstacleIds: [CANONICAL_PARTITION_ID],
    base: canonicalBaseRef(),
    createdAt: now,
  };
}

/** 一次返回标准样例的场地+申请（测试与 UI 首启种子共用）。 */
export function createCanonicalScenario(now?: string): { site: LiftSite; request: LiftRequest } {
  const ts = now ?? new Date().toISOString();
  return { site: canonicalSite(ts), request: canonicalRequest(ts) };
}

// ---------- 从主工程「基础确认装载」生成吊移申请 ----------

export interface DeriveOptions {
  /** 有限网格外廓（必须包含车厢与外部操作区）；默认车厢各轴 + 外部余量。 */
  grid?: [number, number, number];
  /** H 最大允许步数，默认 64。 */
  maxSteps?: number;
  directionOrder?: MoveDir[];
  /** 用户标出的间隙评价隔挡 id（场地障碍 id）；为空时默认把其余箱标为评价隔挡。 */
  evaluateObstacleIds?: string[];
  /** 目标节点；默认取源位沿 x 正方向最近的合法地板空位（找不到则用源位附近）。 */
  target?: [number, number, number];
  lock?: AxisLock | null;
}

export interface DeriveResult {
  site: LiftSite;
  request: LiftRequest;
  /** 可搬运的无后代箱 id 列表（供 UI 选择）。 */
  movableIds: string[];
  error?: string;
}

/** 主工程确认装载的稳定指纹（执行前核对源装载仍同版）。 */
export function projectConfirmedFingerprint(confirmed: ConfirmedRecord, projectId?: string): string {
  return fnv1aHex(
    stableStringify({
      projectId,
      cargoVersion: confirmed.cargoVersion,
      draftVersion: confirmed.draftVersion,
      confirmedAt: confirmed.confirmedAt,
      snapshot: confirmed.snapshot,
    }),
  );
}

function hashBase(confirmed: ConfirmedRecord, projectId?: string): string {
  return projectConfirmedFingerprint(confirmed, projectId);
}

/**
 * 从主工程确认装载派生吊移场景：
 * - 被搬箱必须是确认快照中没有支承后代的一件箱；
 * - 场地障碍固化「其余箱」为固定闭障碍（kind=cargo），用户可另加墙/隔挡/临时障碍；
 * - 网格包含车厢并向外留出操作区；
 * - 目标位按基础完整支承规则预检（源箱取下后的其余装载）。
 */
export function deriveLiftFromConfirmed(
  project: ProjectState,
  projectId: string | null,
  cargoId: string,
  opts: DeriveOptions = {},
  now: string = new Date().toISOString(),
): DeriveResult {
  const confirmed = project.confirmed;
  if (!confirmed) return { site: canonicalSite(now), request: canonicalRequest(now), movableIds: [], error: '当前工程还没有确认装载，不能从基础确认装载派生吊移申请；可先用标准样例。' };
  const movableIds = findLeafCargoIds(confirmed.snapshot);
  if (!movableIds.includes(cargoId)) {
    return {
      site: canonicalSite(now),
      request: canonicalRequest(now),
      movableIds,
      error: `箱 ${cargoId} 在确认装载中存在支承后代（有箱压在它上面），题目只允许选择没有支承后代的箱。`,
    };
  }
  const sourcePl = confirmed.snapshot.find((p) => p.cargoId === cargoId);
  const item = project.cargo.find((c) => c.id === cargoId);
  if (!sourcePl || !item) {
    return { site: canonicalSite(now), request: canonicalRequest(now), movableIds, error: `确认快照中找不到箱 ${cargoId}。` };
  }
  // 保持姿态：世界三边
  const dims = worldDims(item.dims, sourcePl.orientation) as [number, number, number];
  const C = project.container;
  const grid: [number, number, number] = opts.grid ?? [C.L + 6, C.W + 4, C.H + 2];

  const cargoById = new Map(project.cargo.map((c) => [c.id, c]));
  const remaining = remainingBoxesFromSnapshot(confirmed.snapshot, cargoById, cargoId);
  const obstacles: LiftObstacle[] = remaining.map((r) => ({
    id: `cargo-${r.id}`,
    label: r.label,
    min: [r.box.min[0], r.box.min[1], r.box.min[2]] as [number, number, number],
    max: [r.box.max[0], r.box.max[1], r.box.max[2]] as [number, number, number],
    kind: 'cargo' as const,
    // 默认把其余箱也作为操作间隙评价对象候选；用户可在场地页取消勾选。
    evaluateClearance: true,
  }));

  const siteId = `lift-site-${projectId ?? 'local'}-${confirmed.cargoVersion}-${confirmed.draftVersion}`;
  const site: LiftSite = {
    id: siteId,
    name: `吊移场地：${project.name} / ${cargoId}`,
    grid,
    obstacles,
    openings: [],
    siteVersion: 1,
    updatedAt: now,
  };

  // 目标位：优先用户指定；否则在 z=0 地板上找一个不与其余箱相交、支承合法的空位。
  let target: [number, number, number] | null = opts.target ?? findDefaultFloorTarget(site, dims, remaining);
  if (!target) target = [...sourcePl.pos] as [number, number, number]; // 退回源位（零步），校验会提示

  const evalIds =
    opts.evaluateObstacleIds && opts.evaluateObstacleIds.length > 0
      ? opts.evaluateObstacleIds
      : obstacles.map((o) => o.id);
  // 只保留真实存在且可评价的 id
  const clearanceObstacleIds = evalIds.filter((id) => site.obstacles.some((o) => o.id === id));

  const base: LiftBaseRef = {
    kind: 'project-confirmed',
    projectId: projectId ?? undefined,
    cargoVersion: confirmed.cargoVersion,
    draftVersion: confirmed.draftVersion,
    confirmedAt: confirmed.confirmedAt,
    sourcePlacement: {
      cargoId,
      pos: [...sourcePl.pos] as [number, number, number],
      orientation: sourcePl.orientation,
      supportId: sourcePl.supportId,
    },
    otherBoxes: remaining.map((r) => ({
      id: r.id,
      label: r.label,
      min: [r.box.min[0], r.box.min[1], r.box.min[2]] as [number, number, number],
      max: [r.box.max[0], r.box.max[1], r.box.max[2]] as [number, number, number],
    })),
    fingerprint: hashBase(confirmed, projectId ?? undefined),
  };

  const reqId = `lift-req-${siteId}-${cargoId}`;
  const request: LiftRequest = {
    id: reqId,
    siteId,
    cargoId,
    cargoName: item.name,
    orientation: sourcePl.orientation,
    dims,
    source: [...sourcePl.pos] as [number, number, number],
    target,
    lock: opts.lock ?? null,
    maxSteps: opts.maxSteps ?? 64,
    directionOrder: [...(opts.directionOrder ?? DEFAULT_DIRECTION_ORDER)] as MoveDir[],
    clearanceObstacleIds: clearanceObstacleIds.length ? clearanceObstacleIds : obstacles.map((o) => o.id),
    base,
    createdAt: now,
  };

  // 目标支承预检（不阻断场景生成，但把问题写进 error 供 UI 显式提示）
  const landing = checkTargetLanding(target, dims, remaining, site.obstacles);
  return {
    site,
    request,
    movableIds,
    error: landing.ok ? undefined : `目标位暂不满足完整支承规则：${landing.violations.join('；')}`,
  };
}

/** 在网格地板上按 x→y 序找第一个可放下且支承合法的目标（用于派生默认目标）。 */
function findDefaultFloorTarget(
  site: LiftSite,
  dims: [number, number, number],
  remaining: ReturnType<typeof remainingBoxesFromSnapshot>,
): [number, number, number] | null {
  const [dx, dy, dz] = dims;
  if (dz <= 0) return null;
  const [Gx, Gy] = site.grid;
  for (let y = 0; y + dy <= Gy; y++) {
    for (let x = 0; x + dx <= Gx; x++) {
      const p: [number, number, number] = [x, y, 0];
      const landing = checkTargetLanding(p, dims, remaining, site.obstacles);
      if (landing.ok) return p;
    }
  }
  return null;
}

/** 校验申请结构与评价集非空等硬条件；返回错误列表（空数组 = 可搜索）。 */
export function validateLiftRequest(site: LiftSite, req: LiftRequest): string[] {
  const errors: string[] = [];
  if (req.maxSteps <= 0 || !Number.isInteger(req.maxSteps)) errors.push('最多允许总步数 H 必须是正整数');
  if (req.directionOrder.length !== 6 || new Set(req.directionOrder).size !== 6)
    errors.push('轴方向顺序必须是 6 个方向的完整排列');
  if (req.clearanceObstacleIds.length === 0) errors.push('必须至少标出一个内部隔挡作为操作间隙评价对象');
  for (const id of req.clearanceObstacleIds) {
    const o = site.obstacles.find((x) => x.id === id);
    if (!o) errors.push(`间隙评价隔挡 ${id} 不存在于场地中`);
    else if (!o.evaluateClearance) errors.push(`障碍「${o.label}」未标记为评价隔挡`);
  }
  const inDomain = (p: [number, number, number]) =>
    p[0] >= 0 && p[1] >= 0 && p[2] >= 0 && p[0] + req.dims[0] <= site.grid[0] && p[1] + req.dims[1] <= site.grid[1] && p[2] + req.dims[2] <= site.grid[2];
  if (!inDomain(req.source)) errors.push(`源节点 ${req.source.join(',')} 超出网格或箱体尺寸不兼容`);
  if (!inDomain(req.target)) errors.push(`目标节点 ${req.target.join(',')} 超出网格或箱体尺寸不兼容`);
  if (req.lock && req.source[req.lock.axis] !== req.lock.value)
    errors.push(`源节点不在锁定轴层 ${req.lock.axis}=${req.lock.value}`);
  if (req.lock && req.target[req.lock.axis] !== req.lock.value)
    errors.push(`目标节点不在锁定轴层 ${req.lock.axis}=${req.lock.value}`);
  // 源位自身不得与障碍内部相交（输入合法性）
  const srcBox = boxAtNode(req.source, req.dims);
  for (const o of site.obstacles) {
    if (interiorsIntersect(srcBox, { min: o.min, max: o.max }))
      errors.push(`源位与障碍「${o.label}」内部相交，输入不合法`);
  }
  return errors;
}
