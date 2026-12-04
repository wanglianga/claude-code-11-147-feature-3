import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { cargoColorHex } from '../colors';
import { ActionEvidence, LiftSite, LiftSolution, MoveDir, RangeBox, IVec3 } from '../lift/types';

interface RejectView {
  sweep: RangeBox;
  hitIds: string[];
  label?: string;
}

interface Props {
  site: LiftSite;
  dims: IVec3;
  source: IVec3;
  target: IVec3;
  solution: LiftSolution | null;
  /** 执行游标（已完成动作数），决定被搬箱实际悬停位置。 */
  cursor: number;
  /** 当前检视的动作下标（0-based，对应 steps[i]）。 */
  focusStep: number | null;
  /** 手动/拒绝动作诊断的扫掠高亮。 */
  rejectView: RejectView | null;
  /** 是否绘制全部动作扫掠线框。 */
  showAllSweeps?: boolean;
}

interface SceneCtx {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  controls: OrbitControls;
  worldGroup: THREE.Group;
  pathGroup: THREE.Group;
  boxGroup: THREE.Group;
  fxGroup: THREE.Group;
}

const COLOR_GRID = 0x445566;
const COLOR_EVAL = 0xe8a33d;
const COLOR_TEMP = 0x9b59b6;
const COLOR_WALL = 0x8a94a0;
const COLOR_SRC = 0x2e9e4f;
const COLOR_TGT = 0x1f6feb;
const COLOR_MOVED = 0x2563eb;
const COLOR_REJECT = 0xd23c3c;
const COLOR_FOCUS_OK = 0x0ea5e9;

function boxMesh(min: IVec3, max: IVec3, color: number, opacity: number, edgeColor?: number): THREE.Group {
  const g = new THREE.Group();
  const size: IVec3 = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshLambertMaterial({ color, transparent: opacity < 1, opacity }),
  );
  mesh.scale.set(size[0], size[1], size[2]);
  const edges = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
    new THREE.LineBasicMaterial({ color: edgeColor ?? color }),
  );
  edges.scale.set(size[0], size[1], size[2]);
  g.add(mesh, edges);
  g.position.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  return g;
}

function rectLoopPoints(points: THREE.Vector3[], color: number): THREE.Line {
  const geo = new THREE.BufferGeometry().setFromPoints(points);
  return new THREE.Line(geo, new THREE.LineBasicMaterial({ color }));
}

/**
 * 吊移预演 3D 视图：
 * 场地外廓/地板网格、固定障碍（评价隔挡琥珀色、临时障碍紫色、车壁灰色、其余箱按货号配色）、
 * 门洞矩形、源/目标标记、已核路径（已执行段蓝、未执行段灰）、当前检视扫掠、
 * 被搬箱实际游标位置与虚构顶吊索（装饰，不参与碰撞）。
 */
export default function LiftViewport(props: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const sceneRef = useRef<SceneCtx | null>(null);

  // 场景初始化一次
  useEffect(() => {
    const mount = mountRef.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch (e) {
      mount.innerHTML = '<div style="padding:20px;color:#a33">当前环境不支持 WebGL，吊移 3D 预览不可用；搜索、证据与执行功能不受影响。</div>';
      console.error('WebGL 初始化失败', e);
      return;
    }
    renderer.setPixelRatio(window.devicePixelRatio);
    mount.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf4f6f8);
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 2000);
    camera.up.set(0, 0, 1);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    scene.add(new THREE.AmbientLight(0xffffff, 0.8));
    const dir = new THREE.DirectionalLight(0xffffff, 0.9);
    dir.position.set(3, -4, 8);
    scene.add(dir);

    const worldGroup = new THREE.Group();
    const pathGroup = new THREE.Group();
    const boxGroup = new THREE.Group();
    const fxGroup = new THREE.Group();
    scene.add(worldGroup, pathGroup, boxGroup, fxGroup);
    const axes = new THREE.AxesHelper(1.5);
    axes.position.set(0, 0, 0.01);
    scene.add(axes);

    const ctx: SceneCtx = { scene, camera, renderer, controls, worldGroup, pathGroup, boxGroup, fxGroup };
    sceneRef.current = ctx;

    const resize = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      renderer.setSize(w, h);
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(mount);

    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      controls.update();
      renderer.render(scene, camera);
    };
    loop();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === mount) mount.removeChild(renderer.domElement);
      sceneRef.current = null;
    };
  }, []);

  // 场地静态层：外廓、地板、障碍、门洞、源/目标
  useEffect(() => {
    const ctx = sceneRef.current;
    if (!ctx) return;
    const { site, dims, source, target } = props;
    const g = ctx.worldGroup;
    g.clear();
    const [Gx, Gy, Gz] = site.grid;

    const frame = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(Gx, Gy, Gz)),
      new THREE.LineBasicMaterial({ color: COLOR_GRID }),
    );
    frame.position.set(Gx / 2, Gy / 2, Gz / 2);
    g.add(frame);

    const gridSize = Math.max(Gx, Gy) + 2;
    const grid = new THREE.GridHelper(gridSize, gridSize, 0x9aa4ad, 0xd7dde3);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(Gx / 2, Gy / 2, 0);
    g.add(grid);

    // 障碍
    const highlight = new Set(props.rejectView?.hitIds ?? []);
    for (const o of site.obstacles) {
      let color = COLOR_WALL;
      let opacity = 0.82;
      let edge = 0x3d4753;
      if (o.kind === 'partition' || o.evaluateClearance) {
        color = COLOR_EVAL;
        opacity = 0.5;
        edge = 0xb26a00;
      } else if (o.kind === 'temporary') {
        color = COLOR_TEMP;
        opacity = 0.6;
        edge = 0x6a2d91;
      } else if (o.kind === 'cargo') {
        color = cargoColorHex(o.id.replace(/^cargo-/, ''));
        opacity = 0.92;
        edge = 0x222222;
      } else if (o.kind === 'floor') {
        color = 0xb0b7bf;
        opacity = 0.9;
      }
      const hit = highlight.has(o.id);
      const grp = boxMesh(o.min, o.max, hit ? COLOR_REJECT : color, hit ? 0.55 : opacity, hit ? COLOR_REJECT : edge);
      g.add(grp);
    }

    // 门洞矩形开口
    for (const op of site.openings) {
      const { normal, u, v, low } = faceAxesLocal(op.face);
      const nVal = low ? 0 : site.grid[normal];
      const [a0, a1] = op.a;
      const [b0, b1] = op.b;
      const corner = (av: number, bv: number): THREE.Vector3 => {
        const p: IVec3 = [0, 0, 0];
        p[normal] = nVal;
        p[u] = av;
        p[v] = bv;
        return new THREE.Vector3(p[0], p[1], p[2]);
      };
      const pts = [corner(a0, b0), corner(a1, b0), corner(a1, b1), corner(a0, b1), corner(a0, b0)];
      g.add(rectLoopPoints(pts, COLOR_SRC));
    }

    // 源/目标标记（按被搬箱尺寸的线框盒）
    g.add(boxMesh(source, [source[0] + dims[0], source[1] + dims[1], source[2] + dims[2]], COLOR_SRC, 0.12, COLOR_SRC));
    g.add(boxMesh(target, [target[0] + dims[0], target[1] + dims[1], target[2] + dims[2]], COLOR_TGT, 0.12, COLOR_TGT));

    // 相机取景
    const cam = ctx.camera;
    const tgt = new THREE.Vector3(Gx / 2, Gy / 2, Math.max(0.5, Gz / 2));
    ctx.controls.target.copy(tgt);
    const dist = Math.max(Gx, Gy, Gz) * 1.9 + 3;
    cam.position.set(tgt.x + dist * 0.55, tgt.y - dist * 0.85, tgt.z + dist * 0.62);
    cam.updateProjectionMatrix();
  }, [props.site, props.dims, props.source, props.target, props.rejectView]);

  // 路径、扫掠高亮、被搬箱与虚构吊索
  useEffect(() => {
    const ctx = sceneRef.current;
    if (!ctx) return;
    const { solution, cursor, focusStep, rejectView, dims, source } = props;
    ctx.pathGroup.clear();
    ctx.boxGroup.clear();
    ctx.fxGroup.clear();

    const centerOf = (p: IVec3): THREE.Vector3 =>
      new THREE.Vector3(p[0] + dims[0] / 2, p[1] + dims[1] / 2, p[2] + dims[2] / 2);

    if (solution && solution.steps.length > 0) {
      const nodes: IVec3[] = [source, ...solution.steps.map((s: ActionEvidence) => s.to)];
      const centers = nodes.map(centerOf);
      // 已执行段 / 未执行段
      const executed = centers.slice(0, Math.min(cursor + 1, centers.length));
      const remaining = centers.slice(Math.max(cursor, 0));
      if (executed.length >= 2) {
        ctx.pathGroup.add(new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(executed),
          new THREE.LineBasicMaterial({ color: COLOR_MOVED }),
        ));
      }
      if (remaining.length >= 2) {
        ctx.pathGroup.add(new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(remaining),
          new THREE.LineBasicMaterial({ color: 0x9aa4ad }),
        ));
      }
      // 节点小点
      const dotGeo = new THREE.SphereGeometry(0.12, 10, 10);
      const dotMat = new THREE.MeshBasicMaterial({ color: 0x5b6b7c });
      for (const c of centers) {
        const dot = new THREE.Mesh(dotGeo, dotMat);
        dot.position.copy(c);
        ctx.pathGroup.add(dot);
      }
      // 全部扫掠线框（可选）
      if (props.showAllSweeps) {
        for (const s of solution.steps) {
          const w = boxMesh(s.sweep.min, s.sweep.max, 0x7fb3e8, 0.05, 0xb9d6f5);
          ctx.pathGroup.add(w);
        }
      }
      // 聚焦动作扫掠
      if (focusStep !== null && solution.steps[focusStep]) {
        const s = solution.steps[focusStep];
        const bad = s.actionMargin === 0;
        ctx.pathGroup.add(boxMesh(s.sweep.min, s.sweep.max, bad ? COLOR_REJECT : COLOR_FOCUS_OK, 0.16, bad ? COLOR_REJECT : COLOR_FOCUS_OK));
      }
    }

    // 拒绝动作扫掠
    if (rejectView) {
      ctx.fxGroup.add(boxMesh(rejectView.sweep.min, rejectView.sweep.max, COLOR_REJECT, 0.2, COLOR_REJECT));
    }

    // 被搬箱当前实际位置（游标决定；无方案时在源位）
    let curNode: IVec3 = source;
    if (solution && cursor > 0) curNode = solution.steps[Math.min(cursor, solution.steps.length) - 1].to;
    const moved = boxMesh(curNode, [curNode[0] + dims[0], curNode[1] + dims[1], curNode[2] + dims[2]], COLOR_MOVED, 0.95, 0xffc400);
    ctx.boxGroup.add(moved);

    // 虚构顶吊：箱顶中心 → 上方吊点的装饰索线 + 吊点（不参与任何碰撞）
    const top = new THREE.Vector3(curNode[0] + dims[0] / 2, curNode[1] + dims[1] / 2, curNode[2] + dims[2]);
    const hookZ = Math.max(props.site.grid[2] + 0.8, top.z + 0.8);
    const hook = new THREE.Vector3(top.x, top.y, hookZ);
    const ropeGeo = new THREE.BufferGeometry().setFromPoints([top, hook]);
    ctx.fxGroup.add(new THREE.Line(ropeGeo, new THREE.LineBasicMaterial({ color: 0x7a5cff })));
    const trolley = new THREE.Mesh(
      new THREE.BoxGeometry(0.35, 0.35, 0.25),
      new THREE.MeshBasicMaterial({ color: 0x7a5cff }),
    );
    trolley.position.copy(hook);
    ctx.fxGroup.add(trolley);
  }, [props.solution, props.cursor, props.focusStep, props.rejectView, props.showAllSweeps, props.dims, props.source, props.site.grid]);

  return (
    <div className="viewport lift-viewport" ref={mountRef}>
      <div className="hint">
        吊移预演（虚构顶吊，吊具/绳索不碰障碍，不用于真实安全认证）· 拖动旋转 · 滚轮缩放 · 蓝线=已执行路径，灰线=待执行
      </div>
    </div>
  );
}

function faceAxesLocal(face: string): { normal: 0 | 1 | 2; u: 0 | 1 | 2; v: 0 | 1 | 2; low: boolean } {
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
    default:
      return { normal: 2, u: 0, v: 1, low: false };
  }
}

// 保持 MoveDir 类型引用（诊断视图未来按方向着色用）
export type { MoveDir };
