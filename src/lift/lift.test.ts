import { describe, expect, it } from 'vitest';
import {
  checkTargetLanding,
  evaluateAction,
  findLeafCargoIds,
  linfDistance,
  sweepBox,
} from './geometry';
import { solveLift, cmpSolution } from './search';
import { referenceSolve, referenceTieKey } from './reference';
import { createCanonicalScenario, deriveLiftFromConfirmed, validateLiftRequest } from './scenario';
import { buildEvidenceDocument, exportLiftEvidenceJSON, replayEvidenceText } from './evidence';
import { MemoryLiftStorage } from './storage';
import { advanceRun, bottleneckIndex, cancelRun, makeRun, retreatRun } from './liftStore';
import { LiftPathBundle, LiftSolution, MoveDir, RangeBox } from './types';
import { ProjectState } from '../types';
import { seedProject } from '../project';

const CANON = createCanonicalScenario();
const SITE = CANON.site;
const REQ = CANON.request;

async function solveCanonical() {
  const bundle = await solveLift({ site: SITE, request: REQ, maxEdgeChecks: 2_000_000 });
  const ref = referenceSolve(SITE, REQ);
  return { bundle, ref };
}

describe('题目标准样例：10×8×1 / 1³ / (1,1,0)→(8,1,0) / z锁0 / 隔挡 P / H=17', () => {
  it('输入校验通过且评价集非空', () => {
    expect(validateLiftRequest(SITE, REQ)).toEqual([]);
    expect(REQ.clearanceObstacleIds).toEqual(['partition-P1']);
  });

  it('几何事实：接触允许（间隙0），穿过内部判穿透，L∞=各轴分离最大', () => {
    const sweepAtY4 = sweepBox([4, 4, 0], 'x+', [1, 1, 1]);
    // 扫掠 [4,6]×[4,5]×[0,1] 与 P=[4,6]×[0,4]×[0,1] 在 y=4 共面接触
    const p: RangeBox = { min: [4, 0, 0], max: [6, 4, 1] };
    expect(linfDistance(sweepAtY4, p)).toBe(0);
    const evContact = evaluateAction(SITE, REQ, [4, 4, 0], 'x+');
    expect(evContact.legal).toBe(true);
    expect(evContact.actionMargin).toBe(0);

    // y=6 绕过：扫掠 y∈[6,7]，与 P 的 y 分离 2
    const sweepAtY6 = sweepBox([4, 6, 0], 'x+', [1, 1, 1]);
    expect(linfDistance(sweepAtY6, p)).toBe(2);
    const evClear = evaluateAction(SITE, REQ, [4, 6, 0], 'x+');
    expect(evClear.legal).toBe(true);
    expect(evClear.actionMargin).toBe(2);

    // y=3 横穿：扫掠内部进入 P → 拒绝
    const evHit = evaluateAction(SITE, REQ, [3, 3, 0], 'x+');
    expect(evHit.legal).toBe(false);
    expect(evHit.collisions.some((c) => c.obstacleId === 'partition-P1')).toBe(true);
  });

  it('主搜索：最短路 13 步、余量 0，路径经 y=4 绕过且全程逐扫掠合法', async () => {
    const { bundle } = await solveCanonical();
    expect(bundle.stats.exhausted).toBe(true);
    const short = bundle.shortest!;
    expect(short).not.toBeNull();
    expect(short.stepCount).toBe(13);
    expect(short.pathMargin).toBe(0);
    expect(short.provenOptimal).toBe(true);
    expect(short.steps.every((s) => s.legal)).toBe(true);
    // 路径最高 y 节点为 4（从 y=4 绕过）
    const maxY = Math.max(REQ.source[1], ...short.steps.map((s) => s.to[1]));
    expect(maxY).toBe(4);
    // 含 y=4 层横穿动作（间隙 0 的瓶颈）
    expect(short.steps.some((s) => s.to[1] === 4 && s.dir === 'x+' && s.actionMargin === 0)).toBe(true);
    // 首尾
    expect(short.steps[0].from).toEqual([1, 1, 0]);
    expect(short.steps[12].to).toEqual([8, 1, 0]);
  });

  it('主搜索：H=17 内余量优先得 17 步、余量 2，从 y=6 绕过', async () => {
    const { bundle } = await solveCanonical();
    const marginSol = bundle.margin!;
    expect(marginSol.stepCount).toBe(17);
    expect(marginSol.pathMargin).toBe(2);
    expect(marginSol.stepCount).toBeLessThanOrEqual(REQ.maxSteps);
    expect(marginSol.steps.every((s) => s.legal && s.actionMargin >= 2)).toBe(true);
    const maxY = Math.max(REQ.source[1], ...marginSol.steps.map((s) => s.to[1]));
    expect(maxY).toBe(6);
    // 形状：先在 x=1 升到 y=6，再横穿，再在 x=8 降回
    expect(marginSol.steps.slice(0, 5).every((s) => s.dir === 'y+'));
    expect(marginSol.steps[5]).toMatchObject({ from: [1, 6, 0], dir: 'x+', to: [2, 6, 0] });
    expect(marginSol.steps.slice(12, 17).every((s) => s.dir === 'y-'));
    expect(marginSol.steps[12]).toMatchObject({ from: [8, 6, 0], dir: 'y-', to: [8, 5, 0] });
  });

  it('独立全图参考器分别证明两种准则结果一致（不预设画线）', async () => {
    const { bundle, ref } = await solveCanonical();
    expect(ref.shortest).not.toBeNull();
    expect(ref.shortest!.steps).toBe(13);
    expect(ref.shortest!.margin).toBe(0);
    expect(ref.marginWithinH).not.toBeNull();
    expect(ref.marginWithinH!.margin).toBe(2);
    expect(ref.marginWithinH!.path.steps).toBe(17);

    // 与主搜索在「步数/余量」两个准则值上完全一致
    expect(bundle.shortest!.stepCount).toBe(ref.shortest!.steps);
    expect(bundle.shortest!.pathMargin).toBe(ref.shortest!.margin);
    expect(bundle.margin!.pathMargin).toBe(ref.marginWithinH!.margin);
    expect(bundle.margin!.stepCount).toBe(ref.marginWithinH!.path.steps);

    // 参考路径同样逐扫掠合法且证据自洽
    for (const ep of [ref.shortest!, ref.marginWithinH!.path]) {
      expect(ep.edgeMargins.length).toBe(ep.steps);
      expect(Math.min(...ep.edgeMargins)).toBe(ep.margin);
    }
    // 阈值扫描：m=2 首个在 H 内可行（17 步）；m=3 在全图阈值子图中都不可达
    // （源端 x=1 的竖直动作扫掠 x∈[1,2]，到 P 的 x 分离只有 2，构成上界）
    const scan2 = ref.thresholdScan.find((t) => t.margin === 2)!;
    const scan3 = ref.thresholdScan.find((t) => t.margin === 3)!;
    expect(scan2.shortestSteps).toBe(17);
    expect(scan3.shortestSteps).toBeNull();
    // 平局键都是声明方向顺序下的确定性序列
    expect(referenceTieKey(REQ, ref.shortest!)).toEqual(bundle.shortest!.tieKey);
  });

  it('两次搜索结果完全确定（同输入同路径同证据）', async () => {
    const a = await solveLift({ site: SITE, request: REQ });
    const b = await solveLift({ site: SITE, request: REQ });
    expect(a.shortest!.tieKey).toEqual(b.shortest!.tieKey);
    expect(a.margin!.tieKey).toEqual(b.margin!.tieKey);
    expect(JSON.stringify(a.shortest!.steps)).toBe(JSON.stringify(b.shortest!.steps));
  });

  it('拒绝诊断能指出撞的是隔挡 P 及具体轴区间', async () => {
    const { bundle } = await solveCanonical();
    const hit = bundle.rejections.find((r) => r.from.join(',') === '3,1,0' && r.dir === 'x+');
    expect(hit).toBeTruthy();
    expect(hit!.collisions[0].obstacleId).toBe('partition-P1');
    expect(hit!.collisions[0].message).toContain('partition-P1');
  });

  it('H=13 时余量优先退化为 13 步间隙 0；H=16 最优余量 1（y=5，15 步）；H=12 无解且空间穷尽', async () => {
    const r13 = await solveLift({ site: SITE, request: { ...REQ, maxSteps: 13 } });
    expect(r13.margin!.stepCount).toBe(13);
    expect(r13.margin!.pathMargin).toBe(0);

    const r16 = await solveLift({ site: SITE, request: { ...REQ, maxSteps: 16 } });
    expect(r16.margin!.pathMargin).toBe(1);
    expect(r16.margin!.stepCount).toBe(15);
    expect(Math.max(...r16.margin!.steps.map((s) => s.to[1]))).toBe(5);

    const r12 = await solveLift({ site: SITE, request: { ...REQ, maxSteps: 12 } });
    expect(r12.shortest).toBeNull();
    expect(r12.margin).toBeNull();
    expect(r12.stats.exhausted).toBe(true); // H 层已搜尽：H 内确无路径，而非没找到
  });

  it('计算预算耗尽：保留已找到的完整路径并报告覆盖，不把未找到当不可达', async () => {
    // 直达小场景：预算恰好够建出第 3 层目标，随后在第 4 层开始处停
    const tiny = createTinyCorridor();
    const ok = await solveLift({ site: tiny.site, request: tiny.req, maxEdgeChecks: 12 });
    expect(ok.stats.budgetStopped).toBe(true);
    expect(ok.stats.exhausted).toBe(false);
    expect(ok.shortest).not.toBeNull(); // 已核路径保留
    expect(ok.shortest!.stepCount).toBe(3);
    expect(ok.shortest!.provenOptimal).toBe(false);

    const none = await solveLift({ site: tiny.site, request: tiny.req, maxEdgeChecks: 8 });
    expect(none.stats.budgetStopped).toBe(true);
    expect(none.shortest).toBeNull();
    expect(none.stats.exhausted).toBe(false); // 预算停 ≠ 空间穷尽 ≠ 不可达
  });

  it('用户取消搜索：aborted 且不产出未证实结论', async () => {
    const signal = { aborted: false };
    const p = solveLift({
      site: SITE,
      request: { ...REQ, maxSteps: 200 },
      maxEdgeChecks: 10_000_000,
      signal,
      onProgress: () => {
        signal.aborted = true;
      },
    });
    const bundle = await p;
    expect(bundle.stats.aborted).toBe(true);
    expect(bundle.stats.exhausted).toBe(false);
  });
});

describe('窄门与贴面场景', () => {
  it('明确矩形门洞：开门后直线穿过；实心墙时同动作撞墙', async () => {
    const grid: [number, number, number] = [10, 8, 2];
    // 一道内部厚墙 x∈[4,5]，带明确矩形门洞 y∈[3,5]、z∈[0,2]，拆成闭墙段
    const wallSegments = buildInternalWallWithDoor();
    const site = {
      id: 'door-site',
      name: '窄门',
      grid,
      obstacles: wallSegments,
      openings: [{ id: 'door1', face: 'x+' as const, a: [3, 5] as [number, number], b: [0, 2] as [number, number] }],
      siteVersion: 1,
      updatedAt: 't',
    };
    const req = {
      ...REQ,
      id: 'door-req',
      siteId: 'door-site',
      source: [1, 3, 0] as [number, number, number],
      target: [8, 3, 0] as [number, number, number],
      lock: { axis: 2 as const, value: 0 },
      maxSteps: 40,
      clearanceObstacleIds: [wallSegments[0].id],
      base: { ...REQ.base, kind: 'scene' as const, fingerprint: 'door' },
    };
    const through = evaluateAction(site, req, [3, 3, 0], 'x+');
    expect(through.legal).toBe(true); // 扫掠经过门洞
    const solid = { ...site, obstacles: [{ id: 'solid', label: '实心墙', min: [4, 0, 0] as [number, number, number], max: [5, 8, 2] as [number, number, number], kind: 'wall' as const }] };
    const hit = evaluateAction(solid, req, [3, 3, 0], 'x+');
    expect(hit.legal).toBe(false);
    expect(hit.collisions.some((c) => c.obstacleId === 'solid')).toBe(true);

    // 端到端搜索穿门：最短 7 步直线
    const bundle = await solveLift({ site, request: req });
    expect(bundle.shortest).not.toBeNull();
    expect(bundle.shortest!.steps.every((s) => s.legal)).toBe(true);
    expect(bundle.shortest!.stepCount).toBe(7);
    expect(bundle.shortest!.steps.every((s) => s.dir === 'x+')).toBe(true);
  });

  it('贴面接触：两盒共面动作合法且间隙为 0（不被当成穿透）', () => {
    const site = {
      ...SITE,
      obstacles: [
        ...SITE.obstacles,
        { id: 'face-box', label: '贴面箱', min: [2, 2, 0] as [number, number, number], max: [3, 3, 1] as [number, number, number], kind: 'cargo' as const },
      ],
    };
    // 被搬箱在 (1,2,0) 向 +x：终点盒 [2,3]×[2,3] 与贴面箱 [2,3]×[2,3] 完全共面？
    // 终点与障碍盒在 x=2 共面接触（起点盒 [1,2] 与障碍 x[2,3] 也共面）→ 扫掠 [1,3] 内部与障碍 [2,3] 内部重叠！
    // 因此该动作实际穿透；改用仅终点贴面的方向核验接触语义：
    const touch = evaluateAction(site, REQ, [1, 1, 0], 'y+');
    // y+ 扫掠 [1,2]×[1,3]；face-box 在 [2,3]×[2,3]：x 投影扫掠 max=2 == 障碍 min=2 → 接触，合法
    expect(touch.legal).toBe(true);
  });
});

describe('目标完整支承规则', () => {
  it('目标悬空（z>0 无承载）拒绝；有完整包含承载则通过；多支点拒绝', () => {
    const carrier = { id: 'C1', label: '承载箱C1', box: { min: [0, 0, 0] as [number, number, number], max: [2, 2, 2] as [number, number, number] } };
    const unsupported = checkTargetLanding([0, 0, 2], [1, 1, 1], []);
    expect(unsupported.ok).toBe(false);
    expect(unsupported.violations.join()).toContain('悬空');

    const supported = checkTargetLanding([0, 0, 2], [1, 1, 1], [carrier]);
    expect(supported.ok).toBe(true);
    expect(supported.carrierId).toBe('C1');

    // 悬挑：承载顶面 2×2，目标底面 2×2 但放在 x=1 → [1,3] 未被 [0,2] 完整包含
    const overhang = checkTargetLanding([1, 0, 2], [2, 2, 1], [carrier]);
    expect(overhang.ok).toBe(false);
    expect(overhang.violations.join()).toContain('完整包含');

    // 多支点：两个同高箱顶都与底面正面积接触
    const c2 = { id: 'C2', label: '承载箱C2', box: { min: [2, 0, 0] as [number, number, number], max: [4, 2, 2] as [number, number, number] } };
    const multi = checkTargetLanding([0, 0, 2], [4, 2, 1], [carrier, c2]);
    expect(multi.ok).toBe(false);
    expect(multi.violations.join()).toContain('多支点');

    // 贴地 z=0 由地板支承
    const floor = checkTargetLanding([8, 1, 0], [1, 1, 1], []);
    expect(floor.ok).toBe(true);
  });
});

describe('平局裁决：声明轴方向顺序改变首选路径', () => {
  it('对称两通道场景下，x+ 优先 vs y+ 优先给出不同首步但同长同余量', async () => {
    const base = createTieScenario();
    const orderXFirst: MoveDir[] = ['x+', 'y+', 'z+', 'x-', 'y-', 'z-'];
    const orderYFirst: MoveDir[] = ['y+', 'x+', 'z+', 'y-', 'x-', 'z-'];
    const bx = await solveLift({ site: base.site, request: { ...base.req, directionOrder: orderXFirst } });
    const by = await solveLift({ site: base.site, request: { ...base.req, directionOrder: orderYFirst } });
    expect(bx.shortest!.stepCount).toBe(9);
    expect(by.shortest!.stepCount).toBe(9);
    expect(bx.shortest!.steps[0].dir).toBe('x+');
    expect(by.shortest!.steps[0].dir).toBe('y+');
    // 参考器在同一顺序下与主搜索平局键一致
    const reqX = { ...base.req, directionOrder: orderXFirst };
    const refX = referenceSolve(base.site, reqX);
    expect(referenceTieKey(reqX, refX.shortest!)).toEqual(bx.shortest!.tieKey);
  });

  it('cmpSolution 准则排序正确', () => {
    const mk = (criterion: 'shortest' | 'margin', stepCount: number, pathMargin: number, tieKey: number[]): LiftSolution =>
      ({ criterion, requestId: 'r', siteFingerprint: 's', requestFingerprint: 'q', steps: [], stepCount, pathMargin, tieKey, provenOptimal: true, generatedAt: '', solverVersion: 1 });
    expect(cmpSolution(mk('shortest', 10, 5, [0]), mk('shortest', 12, 9, [0]), 'shortest')).toBeLessThan(0);
    expect(cmpSolution(mk('margin', 20, 3, [0]), mk('margin', 10, 2, [0]), 'margin')).toBeLessThan(0);
  });
});

describe('证据导出与重放', () => {
  it('导出 JSON → 从原场地重放每个扫掠全部一致；篡改被检出', async () => {
    const { bundle } = await solveCanonical();
    const doc = buildEvidenceDocument(SITE, REQ, bundle, null, '2026-01-01T00:00:00.000Z');
    const text = exportLiftEvidenceJSON(doc);
    const report = replayEvidenceText(text);
    expect(report.ok).toBe(true);
    expect(report.checkedActions).toBe(13 + 17);
    expect(report.criteria.every((c) => c.ok)).toBe(true);

    // 篡改一条记录的间隙 → 重放失败并指出动作/字段
    const tampered = JSON.parse(text) as typeof doc;
    tampered.bundle.margin!.steps[10].actionMargin = 99;
    tampered.bundle.margin!.steps[10].clearances[0].linf = 99;
    const bad = replayEvidenceText(JSON.stringify(tampered));
    expect(bad.ok).toBe(false);
    expect(bad.criteria.find((c) => c.criterion === 'margin')!.mismatches.length).toBeGreaterThan(0);

    // 非证据文件
    expect(replayEvidenceText('{"format":"nope"}').ok).toBe(false);
  });

  it('执行游标写入证据后重放核对游标/悬停/动作号', async () => {
    const { bundle } = await solveCanonical();
    const sol = bundle.shortest!;
    let run = makeRun(REQ, sol);
    run = advanceRun(run, REQ, sol);
    run = advanceRun(run, REQ, sol);
    expect(run.cursor).toBe(2);
    expect(run.hoverNode).toEqual(sol.steps[1].to);
    const doc = buildEvidenceDocument(SITE, REQ, bundle, run);
    const report = replayEvidenceText(exportLiftEvidenceJSON(doc));
    expect(report.ok).toBe(true);
    expect(report.executionOk).toBe(true);
  });
});

describe('执行游标状态机', () => {
  it('单步每次 +1；取消保实际悬停位并置待归位，不自动回源；归位逐格退回', async () => {
    const { bundle } = await solveCanonical();
    const sol = bundle.shortest!;
    let run = makeRun(REQ, sol);
    run = advanceRun(run, REQ, sol);
    run = advanceRun(run, REQ, sol);
    run = advanceRun(run, REQ, sol);
    const hoverAtCancel = [...run.hoverNode];
    run = cancelRun(run);
    expect(run.phase).toBe('cancelled');
    expect(run.pendingReturn).toBe(true);
    expect(run.cursor).toBe(3);
    expect(run.hoverNode).toEqual(hoverAtCancel); // 保位
    expect(run.hoverNode).not.toEqual(REQ.source);

    // 继续前进到终点 → arrived
    while (run.cursor < sol.steps.length) run = advanceRun(run, REQ, sol);
    expect(run.phase).toBe('arrived');
    expect(run.cursor).toBe(13);
    expect(bottleneckIndex(sol)).toBe(sol.steps.filter((s) => s.actionMargin === 0).map((s) => s.actionNo - 1)[0]);

    // 重新制造中途取消并显式归位
    let r2 = makeRun(REQ, sol);
    for (let i = 0; i < 5; i++) r2 = advanceRun(r2, REQ, sol);
    r2 = cancelRun(r2);
    expect(r2.pendingReturn).toBe(true);
    while (r2.cursor > 0) r2 = retreatRun(r2, REQ, sol);
    expect(r2.cursor).toBe(0);
    expect(r2.hoverNode).toEqual(REQ.source);
    expect(r2.pendingReturn).toBe(false);
    expect(r2.phase).toBe('ready');
  });

  it('确认落位后不再推进', async () => {
    const { bundle } = await solveCanonical();
    const sol = bundle.margin!;
    let run = makeRun(REQ, sol);
    while (run.cursor < sol.steps.length) run = advanceRun(run, REQ, sol);
    run = { ...run, phase: 'confirmed' };
    const before = run.cursor;
    const after = advanceRun(run, REQ, sol);
    expect(after.cursor).toBe(before);
  });
});

describe('分离持久化（内存后端）', () => {
  it('场地/申请/路径/游标分别存取互不覆盖', async () => {
    const storage = new MemoryLiftStorage();
    const { bundle } = await solveCanonical();
    const run = makeRun(REQ, bundle.shortest!);
    await storage.putSite(SITE);
    await storage.putRequest(REQ);
    await storage.putBundle(bundle);
    await storage.putRun(run);
    await storage.putMeta({ id: 'active', activeSiteId: SITE.id, activeRequestId: REQ.id });
    expect((await storage.listSites()).map((s) => s.id)).toEqual([SITE.id]);
    expect((await storage.listRequests()).map((r) => r.id)).toEqual([REQ.id]);
    expect((await storage.listBundles()).map((b) => b.requestId)).toEqual([REQ.id]);
    expect((await storage.listRuns()).map((r) => r.requestId)).toEqual([REQ.id]);
    expect(await storage.getMeta()).toMatchObject({ activeSiteId: SITE.id, activeRequestId: REQ.id });
  });
});

describe('从主工程确认装载派生', () => {
  it('只选无支承后代的叶箱；派生场景可搜索且目标支承合法', async () => {
    const project: ProjectState = {
      ...seedProject(),
      confirmed: {
        cargoVersion: 1,
        draftVersion: 1,
        confirmedAt: '2026-01-01T00:00:00.000Z',
        maxXEnd: 4,
        maxZEnd: 4,
        boxCount: 2,
        snapshot: [
          { cargoId: 'BX-01', pos: [0, 0, 0], orientation: 'XYZ', supportId: null },
          { cargoId: 'BX-02', pos: [0, 0, 2], orientation: 'XYZ', supportId: 'BX-01' },
        ],
      },
    };
    const leaves = findLeafCargoIds(project.confirmed!.snapshot);
    expect(leaves).toEqual(['BX-02']);
    const derived = deriveLiftFromConfirmed(project, 'p-test', 'BX-02');
    expect(derived.error).toBeUndefined();
    expect(derived.movableIds).toEqual(['BX-02']);
    expect(derived.request.source).toEqual([0, 0, 2]);
    expect(derived.request.dims).toEqual([2, 2, 2]);
    expect(derived.site.obstacles.some((o) => o.id === 'cargo-BX-01')).toBe(true);
    // 默认目标 [2,0,0] 贴 BX-01 侧面、地板支承
    expect(derived.request.target).toEqual([2, 0, 0]);
    const landing = checkTargetLanding(
      derived.request.target,
      derived.request.dims,
      derived.site.obstacles.map((o) => ({ id: o.id, label: o.label, box: { min: o.min, max: o.max } })),
      [],
    );
    expect(landing.ok).toBe(true);
    const bundle = await solveLift({ site: derived.site, request: derived.request });
    expect(bundle.shortest).not.toBeNull();
    expect(bundle.shortest!.steps.every((s) => s.legal)).toBe(true);
    // 拒绝选有后代的箱
    const bad = deriveLiftFromConfirmed(project, 'p-test', 'BX-01');
    expect(bad.error).toContain('支承后代');
  });

  it('无确认装载时给出明确错误', () => {
    const d = deriveLiftFromConfirmed(seedProject(), null, 'BX-01');
    expect(d.error).toContain('确认装载');
  });
});

// ---------- 测试夹具 ----------

function createTinyCorridor() {
  const site = {
    id: 'tiny-site',
    name: 'tiny',
    grid: [5, 1, 1] as [number, number, number],
    obstacles: [
      { id: 'far-p', label: '远端隔挡', min: [4, 0, 0] as [number, number, number], max: [5, 1, 1] as [number, number, number], kind: 'partition' as const, evaluateClearance: true },
    ],
    openings: [],
    siteVersion: 1,
    updatedAt: 't',
  };
  const req = {
    ...REQ,
    id: 'tiny-req',
    siteId: 'tiny-site',
    source: [0, 0, 0] as [number, number, number],
    target: [3, 0, 0] as [number, number, number],
    lock: { axis: 2 as const, value: 0 },
    maxSteps: 10,
    clearanceObstacleIds: ['far-p'],
    base: { ...REQ.base, kind: 'scene' as const, fingerprint: 'tiny' },
  };
  return { site, req };
}

function createTieScenario() {
  // 6×6 场地，中央隔挡 P=[2,4]×[1,4]×[0,1]（x 长2、y 长3）。
  // 源 (0,2,0)、目标 (5,2,0) 关于 P 的上下绕行通道对称：
  // 下通道节点 y=0（与 P 下边 y=1 接触）需 2 次 y-；上通道节点 y=4（与 P 上边 y=4 接触）需 2 次 y+；
  // 两条绕行均为 5 次 x + 4 次 y = 9 步，方向顺序决定词典序首选。
  const site = {
    id: 'tie-site',
    name: 'tie',
    grid: [6, 6, 1] as [number, number, number],
    obstacles: [
      { id: 'tie-p', label: '中央隔挡', min: [2, 1, 0] as [number, number, number], max: [4, 4, 1] as [number, number, number], kind: 'partition' as const, evaluateClearance: true },
    ],
    openings: [],
    siteVersion: 1,
    updatedAt: 't',
  };
  const req = {
    ...REQ,
    id: 'tie-req',
    siteId: 'tie-site',
    source: [0, 2, 0] as [number, number, number],
    target: [5, 2, 0] as [number, number, number],
    lock: { axis: 2 as const, value: 0 },
    maxSteps: 20,
    clearanceObstacleIds: ['tie-p'],
    base: { ...REQ.base, kind: 'scene' as const, fingerprint: 'tie' },
  };
  return { site, req };
}

/** 构造一道 x∈[4,5]、y∈[0,8]、z∈[0,2] 的内部墙，带 y∈[3,5]、z∈[0,2] 门洞，拆成墙段。 */
function buildInternalWallWithDoor() {
  const segments = buildSlabSegments(
    { normal: 0, nLo: 4, nHi: 5, u: 1, v: 2, uLo: 0, uHi: 8, vLo: 0, vHi: 2 },
    { a: [3, 5], b: [0, 2] },
    'doorwall',
  );
  return segments;
}

function buildSlabSegments(
  slab: { normal: 0 | 1 | 2; nLo: number; nHi: number; u: 0 | 1 | 2; v: 0 | 1 | 2; uLo: number; uHi: number; vLo: number; vHi: number },
  opening: { a: [number, number]; b: [number, number] },
  prefix: string,
) {
  const segs: import('./types').LiftObstacle[] = [];
  let seq = 0;
  const add = (uRange: [number, number], vRange: [number, number], label: string) => {
    const min: [number, number, number] = [0, 0, 0];
    const max: [number, number, number] = [0, 0, 0];
    min[slab.normal] = slab.nLo;
    max[slab.normal] = slab.nHi;
    min[slab.u] = uRange[0];
    max[slab.u] = uRange[1];
    min[slab.v] = vRange[0];
    max[slab.v] = vRange[1];
    segs.push({ id: `${prefix}-${seq++}`, label: `门洞墙段${label}`, min, max, kind: 'wall' });
  };
  const [a0, a1] = opening.a;
  const [b0, b1] = opening.b;
  if (a0 > slab.uLo) add([slab.uLo, a0], [slab.vLo, slab.vHi], 'u负侧');
  if (a1 < slab.uHi) add([a1, slab.uHi], [slab.vLo, slab.vHi], 'u正侧');
  if (b0 > slab.vLo) add([a0, a1], [slab.vLo, b0], 'v负侧');
  if (b1 < slab.vHi) add([a0, a1], [b1, slab.vHi], 'v正侧');
  return segs;
}

// 保持类型引用（便于阅读 bundle 形状）
export type { LiftPathBundle };
