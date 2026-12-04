import { describe, expect, it } from 'vitest';
import { initAppState, reducer } from '../store';
import { seedProject } from '../project';
import { bundleIsCurrent } from './liftStore';
import { createCanonicalScenario } from './scenario';
import { solveLift } from './search';

/**
 * 吊移最终落位 → 主工程装载确认更新：
 * 只在完整路径确认后由 lift/confirm-landing 原子改写草稿与确认记录，
 * 且 reducer 内独立全量校验不过时拒绝更新。
 */
describe('吊移落位接入主工程 store', () => {
  function stackedProject() {
    const p = seedProject();
    p.draft = [
      { cargoId: 'BX-01', pos: [0, 0, 0] as [number, number, number], orientation: 'XYZ' as const, supportId: null },
      { cargoId: 'BX-02', pos: [0, 0, 2] as [number, number, number], orientation: 'XYZ' as const, supportId: 'BX-01' },
    ];
    p.draftVersion = 1;
    return p;
  }

  it('合法落位（BX-02 移到 [2,0,0] 贴 BX-01 侧面、地板支承）：草稿与确认记录同版更新', () => {
    const app = initAppState(stackedProject());
    const next = reducer(app, {
      type: 'lift/confirm-landing',
      cargoId: 'BX-02',
      pos: [2, 0, 0],
      orientation: 'XYZ',
      supportId: null,
    });
    const moved = next.project.draft.find((p) => p.cargoId === 'BX-02')!;
    expect(moved.pos).toEqual([2, 0, 0]);
    expect(moved.supportId).toBeNull();
    expect(next.project.draftVersion).toBe(2);
    expect(next.project.confirmed).not.toBeNull();
    expect(next.project.confirmed!.draftVersion).toBe(2);
    expect(next.project.confirmed!.snapshot.find((p) => p.cargoId === 'BX-02')!.pos).toEqual([2, 0, 0]);
    expect(next.project.validation?.ok).toBe(true);
    // 整笔可撤销：回到旧堆叠
    const undone = reducer(next, { type: 'undo' });
    expect(undone.project.draft.find((p) => p.cargoId === 'BX-02')!.pos).toEqual([0, 0, 2]);
    expect(undone.project.confirmed).toBeNull(); // 旧工程 confirmed 原本为 null
  });

  it('非法落位（目标悬空且无支承）被 reducer 闸门拒绝，状态引用不变', () => {
    const app = initAppState(stackedProject());
    const next = reducer(app, {
      type: 'lift/confirm-landing',
      cargoId: 'BX-02',
      pos: [5, 0, 3], // 2³ 箱底 z=3，车厢 H=4 内但下方无承载
      orientation: 'XYZ',
      supportId: null,
    });
    expect(next).toBe(app); // 拒绝：不产生新版本/确认
    expect(next.project.draft.find((p) => p.cargoId === 'BX-02')!.pos).toEqual([0, 0, 2]);
    expect(next.project.confirmed).toBeNull();
  });

  it('bundleIsCurrent：H 或障碍改动后旧路径包判定过期', async () => {
    const { site, request } = createCanonicalScenario();
    const bundle = await solveLift({ site, request });
    expect(bundleIsCurrent(bundle, request, site)).toBe(true);
    const changedH = { ...request, maxSteps: 12 };
    expect(bundleIsCurrent(bundle, changedH, site)).toBe(false);
    const changedSite = { ...site, siteVersion: site.siteVersion + 1, obstacles: [...site.obstacles, {
      id: 't1', label: '临时', min: [9, 7, 0] as [number, number, number], max: [10, 8, 1] as [number, number, number], kind: 'temporary' as const,
    }] };
    expect(bundleIsCurrent(bundle, request, changedSite)).toBe(false);
    expect(bundleIsCurrent(null, request, site)).toBe(false);
  });
});
