/**
 * 吊移证据 JSON 导出与独立重放核对。
 * 导出文件自包含原场地与申请快照；重放时不信任文件内的任何结论，
 * 用同一套精确扫掠几何从原场地把每条动作重新算一遍并逐项比对。
 */
import { LiftPathBundle, LiftRequest, LiftRun, LiftSite, stableStringify } from './types';
import { evaluateAction } from './geometry';

export const LIFT_EVIDENCE_FORMAT = 'load3d-lift-evidence';
export const LIFT_EVIDENCE_VERSION = 1;
export const LIFT_DISCLAIMER =
  '单箱吊移预演采用虚构顶吊：吊具与绳索视为不碰障碍，箱体沿途无需落地；仅用于几何/搜索逻辑演示，明确不用于真实设备安全认证。';

export interface EvidenceExecutionSlice {
  criterion: LiftRun['criterion'];
  solutionKey: string;
  cursor: number;
  phase: LiftRun['phase'];
  hoverNode: [number, number, number];
  pendingReturn: boolean;
  executedActionNos: number[];
}

export interface LiftEvidenceDocument {
  format: typeof LIFT_EVIDENCE_FORMAT;
  formatVersion: number;
  exportedAt: string;
  disclaimer: string;
  site: LiftSite;
  request: LiftRequest;
  bundle: LiftPathBundle;
  execution: EvidenceExecutionSlice | null;
}

export function buildEvidenceDocument(
  site: LiftSite,
  request: LiftRequest,
  bundle: LiftPathBundle,
  run?: LiftRun | null,
  exportedAt: string = new Date().toISOString(),
): LiftEvidenceDocument {
  return {
    format: LIFT_EVIDENCE_FORMAT,
    formatVersion: LIFT_EVIDENCE_VERSION,
    exportedAt,
    disclaimer: LIFT_DISCLAIMER,
    site,
    request,
    bundle,
    execution: run
      ? {
          criterion: run.criterion,
          solutionKey: run.solutionKey,
          cursor: run.cursor,
          phase: run.phase,
          hoverNode: [...run.hoverNode] as [number, number, number],
          pendingReturn: run.pendingReturn,
          executedActionNos: [...run.executedActionNos],
        }
      : null,
  };
}

export function exportLiftEvidenceJSON(doc: LiftEvidenceDocument): string {
  return JSON.stringify(doc, null, 2);
}

export interface StepMismatch {
  actionNo: number;
  field: string;
  expected: unknown;
  recorded: unknown;
}

export interface CriterionReplayReport {
  criterion: 'shortest' | 'margin';
  present: boolean;
  stepCount: number;
  checkedActions: number;
  ok: boolean;
  mismatches: StepMismatch[];
  chainOk: boolean;
}

export interface ReplayReport {
  ok: boolean;
  formatOk: boolean;
  checkedActions: number;
  criteria: CriterionReplayReport[];
  executionOk: boolean | null;
  errors: string[];
}

function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/** 对文档中的一条方案逐动作重算并比对记录证据。 */
function replayCriterion(doc: LiftEvidenceDocument, criterion: 'shortest' | 'margin'): CriterionReplayReport {
  const sol = doc.bundle[criterion];
  if (!sol) return { criterion, present: false, stepCount: 0, checkedActions: 0, ok: true, mismatches: [], chainOk: true };
  const mismatches: StepMismatch[] = [];
  let chainOk = true;
  let checked = 0;
  let prevTo: [number, number, number] | null = null;

  sol.steps.forEach((rec, i) => {
    const actionNo = i + 1;
    // 链连续性
    const expectedFrom: [number, number, number] = prevTo ?? ([...doc.request.source] as [number, number, number]);
    if (!deepEqual(rec.from, expectedFrom)) {
      chainOk = false;
      mismatches.push({ actionNo, field: 'from(链连续性)', expected: expectedFrom, recorded: rec.from });
    }
    const recomputed = evaluateAction(doc.site, doc.request, rec.from, rec.dir, actionNo);
    checked++;
    const compare = (field: string, expected: unknown, recorded: unknown) => {
      if (!deepEqual(expected, recorded)) mismatches.push({ actionNo, field, expected, recorded });
    };
    compare('to', recomputed.to, rec.to);
    compare('sweep', recomputed.sweep, rec.sweep);
    compare('legal', recomputed.legal, rec.legal);
    compare('actionMargin', recomputed.actionMargin, rec.actionMargin);
    compare('collisions', recomputed.collisions.map((c) => ({ kind: c.kind, obstacleId: c.obstacleId ?? null, label: c.label })), rec.collisions.map((c) => ({ kind: c.kind, obstacleId: c.obstacleId ?? null, label: c.label })));
    // 间隙逐隔挡比对
    const recClear = new Map(rec.clearances.map((c) => [c.obstacleId, c]));
    for (const c of recomputed.clearances) {
      const rc = recClear.get(c.obstacleId);
      if (!rc) {
        mismatches.push({ actionNo, field: `clearance:${c.obstacleId}`, expected: c, recorded: null });
      } else {
        compare(`clearance:${c.obstacleId}.linf`, c.linf, rc.linf);
        compare(`clearance:${c.obstacleId}.perAxis`, c.perAxis, rc.perAxis);
      }
    }
    prevTo = recomputed.to;
  });

  // 终点必须是目标
  const lastTo = sol.steps.length ? sol.steps[sol.steps.length - 1].to : doc.request.source;
  if (!deepEqual(lastTo, doc.request.target)) {
    chainOk = false;
    mismatches.push({ actionNo: sol.stepCount, field: 'endpoint', expected: doc.request.target, recorded: lastTo });
  }
  if (sol.stepCount !== sol.steps.length) {
    mismatches.push({ actionNo: 0, field: 'stepCount', expected: sol.steps.length, recorded: sol.stepCount });
  }
  // 路径余量与逐动作最小值一致
  const minMargin = sol.steps.length ? Math.min(...sol.steps.map((s) => s.actionMargin)) : null;
  if (sol.pathMargin !== minMargin) {
    mismatches.push({ actionNo: 0, field: 'pathMargin', expected: minMargin, recorded: sol.pathMargin });
  }

  return {
    criterion,
    present: true,
    stepCount: sol.stepCount,
    checkedActions: checked,
    ok: mismatches.length === 0 && chainOk,
    mismatches,
    chainOk,
  };
}

/** 解析导出 JSON 字符串并重放全部扫掠；任何结构问题都返回报告而非抛异常。 */
export function replayEvidenceText(text: string): ReplayReport {
  const errors: string[] = [];
  let doc: LiftEvidenceDocument | null = null;
  try {
    doc = JSON.parse(text) as LiftEvidenceDocument;
  } catch (e) {
    return { ok: false, formatOk: false, checkedActions: 0, criteria: [], executionOk: null, errors: [`JSON 解析失败：${(e as Error).message}`] };
  }
  if (!doc || doc.format !== LIFT_EVIDENCE_FORMAT || doc.formatVersion !== LIFT_EVIDENCE_VERSION) {
    return { ok: false, formatOk: false, checkedActions: 0, criteria: [], executionOk: null, errors: ['不是 load3d-lift-evidence v1 证据文件'] };
  }
  if (!doc.site || !doc.request || !doc.bundle) {
    return { ok: false, formatOk: true, checkedActions: 0, criteria: [], executionOk: null, errors: ['证据文件缺少 site/request/bundle'] };
  }

  const criteria = [replayCriterion(doc, 'shortest'), replayCriterion(doc, 'margin')];
  const checkedActions = criteria.reduce((n, c) => n + c.checkedActions, 0);

  let executionOk: boolean | null = null;
  if (doc.execution) {
    const sol = doc.bundle[doc.execution.criterion];
    if (!sol) {
      executionOk = false;
      errors.push(`执行游标引用的准则 ${doc.execution.criterion} 在证据中不存在`);
    } else {
      const cur = doc.execution.cursor;
      const expectHover = cur <= 0 ? doc.request.source : sol.steps[cur - 1]?.to;
      executionOk =
        cur >= 0 &&
        cur <= sol.steps.length &&
        deepEqual(doc.execution.hoverNode, expectHover ?? null) &&
        (doc.execution.executedActionNos.length === cur || doc.execution.executedActionNos.every((n, i) => n === i + 1));
      if (!executionOk) errors.push('执行游标/悬停位置/动作号与路径不一致');
    }
  }

  const ok = criteria.every((c) => c.ok) && (executionOk ?? true) && errors.length === 0;
  return { ok, formatOk: true, checkedActions, criteria, executionOk, errors };
}

/** 把重放报告格式化为中文文本（面板/测试输出用）。 */
export function formatReplayReport(r: ReplayReport): string {
  const lines: string[] = [];
  lines.push(r.ok ? `✓ 重放通过：从原场地逐扫掠复核 ${r.checkedActions} 个动作，证据全部一致。` : `✗ 重放发现问题（复核 ${r.checkedActions} 个动作）：`);
  for (const c of r.criteria) {
    if (!c.present) continue;
    lines.push(`  · ${c.criterion === 'shortest' ? '最短路准则' : '余量优先准则'}：${c.stepCount} 步，${c.ok ? '逐扫掠证据一致' : `${c.mismatches.length} 处不一致`}，链连续=${c.chainOk}`);
    for (const m of c.mismatches.slice(0, 10)) {
      lines.push(`    - 动作 ${m.actionNo} ${m.field}：记录=${JSON.stringify(m.recorded)} 重算=${JSON.stringify(m.expected)}`);
    }
  }
  if (r.executionOk !== null) lines.push(`  · 执行游标核对：${r.executionOk ? '一致' : '不一致'}`);
  for (const e of r.errors) lines.push(`  · ${e}`);
  return lines.join('\n');
}
