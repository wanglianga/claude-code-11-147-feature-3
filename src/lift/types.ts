/**
 * 单箱吊移预演（虚构顶吊）领域模型。
 *
 * 语义约定（与题目逐条对应）：
 * - 节点是被搬箱「左下近角」的整数位置；箱体世界三边为正整数，姿态在搬运中保持不变。
 * - 动作只允许沿 X/Y/Z 正负方向移动 1 格；可声明某轴锁定在一个整数层。
 * - 障碍全部是固定轴对齐闭盒；碰撞按「扫掠盒内部 vs 障碍内部」严格相交判定，
 *   共面/共边接触允许（间隙为 0），不做逐帧采样。
 * - 间隙只对用户另外标出的一组非空「内部隔挡」计算；地板、支承面、场地边界不计入。
 * - 本模式为虚构顶吊预演：吊具/绳索不碰障碍、箱体沿途无需落地；
 *   明确不用于真实设备安全认证。
 */
import type { IVec3, OrientationKey } from '../types';

export type { IVec3 };

export type Axis = 0 | 1 | 2;

export type MoveDir = 'x+' | 'x-' | 'y+' | 'y-' | 'z+' | 'z-';

export const MOVE_DIRS: MoveDir[] = ['x+', 'x-', 'y+', 'y-', 'z+', 'z-'];

/** 默认平局裁决顺序：先 x 正、再 y 正、z 正，然后各轴负向。 */
export const DEFAULT_DIRECTION_ORDER: MoveDir[] = ['x+', 'y+', 'z+', 'x-', 'y-', 'z-'];

export function dirAxis(d: MoveDir): Axis {
  return d[0] === 'x' ? 0 : d[0] === 'y' ? 1 : 2;
}

export function dirSign(d: MoveDir): 1 | -1 {
  return d.endsWith('+') ? 1 : -1;
}

/** 方向对应的单位整数位移。 */
export function dirDelta(d: MoveDir): IVec3 {
  const v: IVec3 = [0, 0, 0];
  v[dirAxis(d)] = dirSign(d);
  return v;
}

export function moveNode(p: IVec3, d: MoveDir): IVec3 {
  const q: IVec3 = [...p] as IVec3;
  q[dirAxis(d)] += dirSign(d);
  return q;
}

export function dirRank(order: MoveDir[], d: MoveDir): number {
  const i = order.indexOf(d);
  return i < 0 ? order.length : i;
}

/** 闭轴对齐盒：min/max 为闭边界整数坐标（max 是远端边界，不是长度）。 */
export interface RangeBox {
  min: IVec3;
  max: IVec3;
}

export type ObstacleKind = 'cargo' | 'wall' | 'floor' | 'partition' | 'temporary' | 'boundary';

export interface LiftObstacle {
  id: string;
  label: string;
  /** 闭边界最小角（整数）。 */
  min: IVec3;
  /** 闭边界最大角（整数，满足 max[i] >= min[i]）。 */
  max: IVec3;
  kind: ObstacleKind;
  /**
   * 是否为用户标出的「操作间隙评价隔挡」。
   * 评价集合必须非空；地板/支承面/场地边界即使存在也不应标记此项。
   */
  evaluateClearance?: boolean;
  /** 标记为临时障碍（用户在预演中临时添加，可删除）。 */
  temporary?: boolean;
  note?: string;
}

/** 明确矩形门洞开口：开在网格外廓某个面上，沿面内两轴的闭整数区间。 */
export interface DoorOpening {
  id: string;
  label?: string;
  face: 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+';
  /** 面内第一轴区间 [a0,a1]（闭）。 */
  a: [number, number];
  /** 面内第二轴区间 [b0,b1]（闭）；面内轴顺序由 face 决定，见 geometry.faceAxes。 */
  b: [number, number];
}

export interface LiftSite {
  id: string;
  name: string;
  /**
   * 有限整数三维网格外廓 G：场地为 [0,G0]×[0,G1]×[0,G2] 的闭盒，
   * 包含车厢与外部操作区。节点 p 合法当且仅当 0<=p_i 且 p_i+dims_i<=G_i。
   * 外廓面即地板与外壁，只做不穿透核对，不计间隙评价。
   */
  grid: IVec3;
  obstacles: LiftObstacle[];
  openings: DoorOpening[];
  /** 场地修订版本：障碍/网格/开口任何修改都 +1，使旧路径与执行游标失效。 */
  siteVersion: number;
  updatedAt: string;
}

/** 轴锁定声明：把某轴节点层固定为整数 value（模拟水平转运）。 */
export interface AxisLock {
  axis: Axis;
  value: number;
}

/** 基础确认装载版本指纹引用：执行前核对源装载仍同版。 */
export interface LiftBaseRef {
  /** project-confirmed = 来自主工程确认装载；scene = 独立样例场景（自带固定基线）。 */
  kind: 'project-confirmed' | 'scene';
  projectId?: string;
  cargoVersion: number;
  draftVersion: number;
  confirmedAt?: string;
  /** 基础装载中被搬箱的原始摆放（核对源位/姿态）。 */
  sourcePlacement?: { cargoId: string; pos: IVec3; orientation: OrientationKey; supportId: string | null };
  /** 基础装载中其余箱的闭盒快照（生成场地障碍时固化）。 */
  otherBoxes?: { id: string; label: string; min: IVec3; max: IVec3 }[];
  /** 对基础装载关键内容的稳定指纹。 */
  fingerprint: string;
}

export interface LiftRequest {
  id: string;
  siteId: string;
  /** 被搬箱稳定编号（样例场景为 'LIFT-BOX'）。 */
  cargoId: string;
  cargoName: string;
  /** 搬运中保持的姿态标签（样例为 XYZ；项目派生时为确认摆放姿态）。 */
  orientation: OrientationKey | 'FIXED';
  /** 被搬箱世界三边（已按保持姿态置换后的正整数尺寸）。 */
  dims: IVec3;
  /** 源节点：左下近角整数位置。 */
  source: IVec3;
  /** 合法目标节点（必须通过基础完整支承规则）。 */
  target: IVec3;
  /** 轴锁定；null 表示三轴自由。 */
  lock: AxisLock | null;
  /** 用户给的最多允许总步数 H（正整数）；两条准则都不得超过。 */
  maxSteps: number;
  /** 平局裁决用的声明轴方向顺序（6 方向的排列）。 */
  directionOrder: MoveDir[];
  /** 间隙评价隔挡 id 列表（非空，且必须存在于场地障碍中并带 evaluateClearance）。 */
  clearanceObstacleIds: string[];
  base: LiftBaseRef;
  createdAt: string;
}

export type Criterion = 'shortest' | 'margin';

/** 单次动作对某个评价隔挡的间隙证据。 */
export interface ClearanceEvidence {
  obstacleId: string;
  label: string;
  /** 三轴各自的投影分离间距（相交/接触轴为 0）。 */
  perAxis: IVec3;
  /** L∞ 非负距离 = max(perAxis)。 */
  linf: number;
}

/** 一次被评估动作的完整证据（无论合法与否都可生成，供拒绝诊断）。 */
export interface ActionEvidence {
  actionNo: number; // 1-based；手工诊断时为 0
  from: IVec3;
  dir: MoveDir;
  to: IVec3;
  /** 整次动作的轴向扫掠闭盒（实际几何，非采样）。 */
  sweep: RangeBox;
  /** 是否无穿透（外廓 + 全部障碍）。 */
  legal: boolean;
  /** 穿透的障碍/边界列表。 */
  collisions: CollisionHit[];
  /** 对全部评价隔挡的间隙（同一组，全程不删减）。 */
  clearances: ClearanceEvidence[];
  /** 本动作间隙 = 到所有评价隔挡 L∞ 距离的最小值；非法动作也给出数值供诊断。 */
  actionMargin: number;
}

export interface CollisionHit {
  kind: 'boundary' | 'obstacle';
  obstacleId?: string;
  label: string;
  /** 穿透发生的轴（边界命中时）或主要相交轴。 */
  axis?: Axis;
  message: string;
  /** 相交区间证据：扫掠与障碍在某轴的闭区间。 */
  overlapAxis?: Axis;
  sweepRange?: [number, number];
  obstacleRange?: [number, number];
}

/** 一条完整路径方案（逐扫掠证据齐全，可独立重放）。 */
export interface LiftSolution {
  criterion: Criterion;
  requestId: string;
  siteFingerprint: string;
  requestFingerprint: string;
  /** 逐动作证据，长度 = 步数。 */
  steps: ActionEvidence[];
  stepCount: number;
  /** 整条路径余量 = 所有动作 actionMargin 的最小值；空路径为 null。 */
  pathMargin: number | null;
  /** 平局裁决键：每步方向在声明顺序中的秩。 */
  tieKey: number[];
  /** 搜索是否搜尽 H 层有限图（此时准则结果可证最优）。 */
  provenOptimal: boolean;
  generatedAt: string;
  solverVersion: number;
}

/** 被拒绝动作的诊断记录（搜索中评估过但不合法的边，去重保留）。 */
export interface RejectedEdgeRecord {
  from: IVec3;
  dir: MoveDir;
  to: IVec3;
  /** 首次在哪个动作层/节点被评估（用于展示覆盖）。 */
  evaluatedAtLayer: number;
  collisions: CollisionHit[];
  actionMargin: number;
}

export interface LiftSearchStats {
  domainNodes: number;
  visitedNodes: number;
  statesEvaluated: number;
  edgesEvaluated: number;
  rejectedEdges: number;
  maxLayerReached: number;
  exhausted: boolean;
  budgetStopped: boolean;
  aborted: boolean;
  budget: number;
}

/** 一次搜索产出：两种准则各一条已核完整路径（可能为 null）+ 拒绝样本 + 覆盖。 */
export interface LiftPathBundle {
  requestId: string;
  siteFingerprint: string;
  requestFingerprint: string;
  shortest: LiftSolution | null;
  margin: LiftSolution | null;
  rejections: RejectedEdgeRecord[];
  stats: LiftSearchStats;
  ranAt: string;
}

/** 执行游标运行态（与场地/申请/路径分别持久化）。 */
export interface LiftRun {
  requestId: string;
  /** 采用的方案准则与方案指纹标识。 */
  criterion: Criterion;
  solutionKey: string;
  /** 已完成动作数：0 = 仍在源位；k = 箱在第 k 步终点。 */
  cursor: number;
  /**
   * ready=未开始；playing=逐步执行中；paused=手动定位/单步间隔；
   * cancelled=中途取消（保实际悬停位、待归位）；returning=显式逐格归位中；
   * arrived=已走完全部动作到目标（待确认落位）；confirmed=已确认落位并更新装载。
   */
  phase: 'ready' | 'playing' | 'paused' | 'cancelled' | 'returning' | 'arrived' | 'confirmed';
  /** 取消/停止/当前实际悬停节点（= cursor 对应位置），不自动回源。 */
  hoverNode: IVec3;
  /** 是否处于「待归位」：中途取消后为 true，需用户显式归位或继续。 */
  pendingReturn: boolean;
  /** 当前游标前缀已执行的动作号列表（恒为 1..cursor；重放同一动作不多走）。 */
  executedActionNos: number[];
  lastError?: string | null;
  updatedAt: string;
}

export const LIFT_SOLVER_VERSION = 1;

/** 稳定字符串化（对象键排序），用于指纹。 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) out[key] = (v as Record<string, unknown>)[key];
      return out;
    }
    return v;
  });
}

/** FNV-1a 32 位哈希的十六进制（确定性、无依赖）。 */
export function fnv1aHex(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function siteFingerprint(site: LiftSite): string {
  return fnv1aHex(stableStringify({ grid: site.grid, obstacles: site.obstacles, openings: site.openings, siteVersion: site.siteVersion }));
}

export function requestFingerprint(req: LiftRequest): string {
  return fnv1aHex(
    stableStringify({
      siteId: req.siteId,
      cargoId: req.cargoId,
      dims: req.dims,
      source: req.source,
      target: req.target,
      lock: req.lock,
      maxSteps: req.maxSteps,
      directionOrder: req.directionOrder,
      clearanceObstacleIds: req.clearanceObstacleIds,
      base: req.base,
    }),
  );
}

export function solutionKeyOf(sol: LiftSolution): string {
  return `${sol.criterion}:${sol.siteFingerprint}:${sol.requestFingerprint}:${sol.stepCount}:${sol.pathMargin}`;
}

/** 路径在 cursor 个动作后的节点位置。 */
export function nodeAtCursor(req: LiftRequest, sol: LiftSolution, cursor: number): IVec3 {
  if (cursor <= 0) return [...req.source] as IVec3;
  const step = sol.steps[Math.min(cursor, sol.steps.length) - 1];
  return step ? ([...step.to] as IVec3) : ([...req.source] as IVec3);
}
