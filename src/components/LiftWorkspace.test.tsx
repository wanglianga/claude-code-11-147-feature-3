// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LiftWorkspace, { LiftLandingPayload } from './LiftWorkspace';
import { MemoryLiftStorage, setLiftStorageForTest } from '../lift/storage';
import { seedProject } from '../project';
import { ProjectState } from '../types';

afterEach(cleanup);

function confirmedStackProject(): ProjectState {
  const p = seedProject();
  p.draft = [
    { cargoId: 'BX-01', pos: [0, 0, 0], orientation: 'XYZ', supportId: null },
    { cargoId: 'BX-02', pos: [0, 0, 2], orientation: 'XYZ', supportId: 'BX-01' },
  ];
  p.confirmed = {
    cargoVersion: p.cargoVersion,
    draftVersion: p.draftVersion,
    confirmedAt: '2026-01-01T00:00:00.000Z',
    maxXEnd: 4,
    maxZEnd: 4,
    boxCount: 2,
    snapshot: p.draft.map((x) => ({ ...x, pos: [...x.pos] as [number, number, number] })),
  };
  return p;
}

async function waitCanonicalResults() {
  await waitFor(() => expect(screen.getByTestId('summary-shortest').textContent).toContain('13 步'), { timeout: 15000 });
  await waitFor(() => expect(screen.getByTestId('summary-shortest').textContent).toContain('余量 0'));
  expect(screen.getByTestId('summary-margin').textContent).toContain('17 步');
  expect(screen.getByTestId('summary-margin').textContent).toContain('余量 2');
  expect(screen.getByTestId('cursor-text').textContent).toContain('动作 0 / 13');
}

describe('LiftWorkspace 吊移预演界面（jsdom + WebGL 兜底）', () => {
  beforeEach(() => {
    setLiftStorageForTest(new MemoryLiftStorage());
  });

  it('标准样例自动搜索：显示 13步/间隙0 与 17步/间隙2；单步推进有动作号；跳瓶颈高亮', async () => {
    const onLand = vi.fn(() => ({ ok: true }));
    render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={onLand} />);
    await waitCanonicalResults();

    const stepBtn = screen.getByRole('button', { name: '单步执行' });
    fireEvent.click(stepBtn);
    fireEvent.click(stepBtn);
    await waitFor(() => expect(screen.getByTestId('cursor-text').textContent).toContain('动作 2 / 13'));
    // 实际悬停节点 = 第 2 步终点 (3,1,0)
    expect(document.body.textContent).toContain('(3,1,0)');

    fireEvent.click(screen.getByRole('button', { name: '跳到瓶颈' }));
    await waitFor(() => expect(screen.getByTestId('bottleneck-text').textContent).toContain('#2'));
    expect(screen.getByTestId('bottleneck-text').textContent).toContain('间隙 0');
  }, 30000);

  it('点击拒绝边可查看撞何物（隔挡 P 与轴区间证据）', async () => {
    render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={() => ({ ok: true })} />);
    await waitCanonicalResults();
    const rej = await waitFor(() => {
      const btn = [...document.querySelectorAll('button')].find(
        (b) => b.textContent?.includes('拒绝边 (3,1,0)') && b.textContent.includes('X+'),
      );
      expect(btn).toBeTruthy();
      return btn!;
    });
    fireEvent.click(rej);
    await waitFor(() => expect(document.body.textContent).toContain('进入障碍「内部隔挡 P'));
    expect(document.body.textContent).toContain('partition-P1');
  }, 30000);

  it('修改 H=12 后旧路径过期不可执行；重新搜索给出 H 内无路径结论而非误称不可达', async () => {
    render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={() => ({ ok: true })} />);
    await waitCanonicalResults();

    const hInput = screen.getByLabelText('最大步数 H');
    fireEvent.change(hInput, { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: '应用 H' }));
    await waitFor(() => expect(document.body.textContent).toContain('已标记过期'));
    expect(screen.getByRole('button', { name: '单步执行' }).hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /开始搜索/ }));
    await waitFor(() => expect(screen.getByTestId('summary-shortest').textContent).toContain('H=12'));
    expect(screen.getByTestId('summary-margin').textContent).toContain('H=12');
    // 覆盖统计仍在
    expect(document.body.textContent).toContain('H 层搜尽');
  }, 30000);

  it('添加临时障碍使场地版本变化、路径过期', async () => {
    render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={() => ({ ok: true })} />);
    await waitCanonicalResults();
    fireEvent.click(screen.getByRole('button', { name: '场地与申请' }));
    fireEvent.click(screen.getByRole('button', { name: '添加临时障碍' }));
    await waitFor(() => expect(document.body.textContent).toContain('已添加临时障碍'));
    expect(document.body.textContent).toContain('旧路径过期');
    // 回到执行页，确认过期横幅
    fireEvent.click(screen.getByRole('button', { name: '预演执行' }));
    expect(document.body.textContent).toContain('路径与当前场地/申请版本不一致');
  }, 30000);

  it('中途取消保实际悬停位并给待归位，不自动回源；显式全部归位后回源', async () => {
    const onLand = vi.fn(() => ({ ok: true }));
    render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={onLand} />);
    await waitCanonicalResults();
    const stepBtn = screen.getByRole('button', { name: '单步执行' });
    for (let i = 0; i < 3; i++) fireEvent.click(stepBtn);
    await waitFor(() => expect(screen.getByTestId('cursor-text').textContent).toContain('动作 3 / 13'));

    fireEvent.click(screen.getByRole('button', { name: '取消执行（保位）' }));
    expect(screen.getByTestId('cursor-text').textContent).toContain('动作 3 / 13'); // 游标不动
    expect(document.body.textContent).toContain('待归位');
    expect(document.body.textContent).toContain('(3,2,0)'); // 第 3 步终点实际悬停
    expect(onLand).not.toHaveBeenCalled(); // 未确认落位

    fireEvent.click(screen.getByRole('button', { name: '全部归位到源' }));
    await waitFor(() => expect(screen.getByTestId('cursor-text').textContent).toContain('动作 0 / 13'));
    expect(document.body.textContent).toContain('(1,1,0)');
  }, 30000);

  it('刷新恢复：同一存储重新挂载后恢复路径包与执行游标（动作号不丢、不多走）', async () => {
    const mem = new MemoryLiftStorage();
    setLiftStorageForTest(mem);
    const { unmount } = render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={() => ({ ok: true })} />);
    await waitCanonicalResults();
    const stepBtn = screen.getByRole('button', { name: '单步执行' });
    fireEvent.click(stepBtn);
    fireEvent.click(stepBtn);
    await waitFor(() => expect(mem.runs.size).toBe(1));
    expect([...mem.runs.values()][0].cursor).toBe(2);
    await waitFor(() => expect(mem.bundles.size).toBe(1)); // 防抖持久化路径包
    unmount();
    cleanup();

    render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={() => ({ ok: true })} />);
    await waitFor(() => expect(screen.getByTestId('cursor-text').textContent).toContain('动作 2 / 13'), { timeout: 15000 });
    // 路径结果也从存储恢复，无需重搜
    expect(screen.getByTestId('summary-shortest').textContent).toContain('13 步');
  }, 30000);

  it('从确认装载派生叶箱 → 搜索 → 走完全程 → 确认落位回调携带目标与支承', async () => {
    const project = confirmedStackProject();
    const onLand = vi.fn((_p: LiftLandingPayload) => ({ ok: true }));
    render(<LiftWorkspace project={project} projectId="p-conf" onLandLift={onLand} />);
    await waitCanonicalResults(); // 首启仍是标准样例
    // 切到场地页，从确认装载派生 BX-02
    fireEvent.click(screen.getByRole('button', { name: '场地与申请' }));
    const select = await screen.findByLabelText('选择可搬运箱');
    await waitFor(() => expect(within(select).getByRole('option', { name: 'BX-02' })).toBeTruthy());
    fireEvent.change(select, { target: { value: 'BX-02' } });
    fireEvent.click(screen.getByRole('button', { name: '从确认装载生成吊移场景' }));

    // 切回预演执行页（游标/步骤只在该页签渲染），派生场景最短 4 步（x+,x+,z-,z-）
    fireEvent.click(screen.getByRole('button', { name: '预演执行' }));
    await waitFor(() => expect(screen.getByTestId('cursor-text').textContent).toContain('动作 0 / 4'), { timeout: 15000 });
    const stepBtn = screen.getByRole('button', { name: '单步执行' });
    for (let i = 0; i < 4; i++) {
      fireEvent.click(stepBtn);
      await new Promise((r) => setTimeout(r, 10));
    }
    await waitFor(() => expect(screen.getByTestId('cursor-text').textContent).toContain('动作 4 / 4'));
    const confirmBtn = screen.getByTestId('confirm-landing');
    await waitFor(() => expect(confirmBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(onLand).toHaveBeenCalledTimes(1));
    expect(onLand.mock.calls[0][0]).toMatchObject({ cargoId: 'BX-02', pos: [2, 0, 0], orientation: 'XYZ', supportId: null });
  }, 40000);

  it('证据页可重放当前证据并给出通过报告', async () => {
    render(<LiftWorkspace project={seedProject()} projectId="p-seed" onLandLift={() => ({ ok: true })} />);
    await waitCanonicalResults();
    fireEvent.click(screen.getByRole('button', { name: '证据重放' }));
    fireEvent.click(screen.getByRole('button', { name: '重放当前证据' }));
    await waitFor(() => expect(document.body.textContent).toContain('重放通过'));
    expect(document.body.textContent).toContain('30 个动作');
  }, 30000);
});
