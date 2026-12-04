import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { cargoColorHex } from '../colors';
import { CargoItem, Container, IVec3, Placement, worldDims } from '../types';
import { Violation } from '../validate';

interface Props {
  container: Container;
  cargo: CargoItem[];
  placements: Placement[];
  violations: Violation[];
  selectedId: string | null;
  showSupportLines: boolean;
  onSelect: (id: string | null) => void;
  onDragCheckpoint: () => void;
  onPreviewMove: (cargoId: string, pos: IVec3) => void;
}

const COLOR_OK_EDGE = 0x222222;
const COLOR_SELECTED_EDGE = 0xffc400;
const COLOR_VIOLATION = 0xd23c3c;

interface DragState {
  cargoId: string;
  plane: THREE.Plane;
  grabOffset: THREE.Vector3;
  fixedAxis: 'z' | 'y';
  fixedValue: number;
  moved: boolean;
}

interface SceneCtx {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  controls: OrbitControls;
  boxGroups: Map<string, THREE.Group>;
  supportGroup: THREE.Group;
  containerGroup: THREE.Group;
  dragState: DragState | null;
}

/**
 * WebGL 箱位预览与整数格拖拽：
 * - 左键拖箱：在箱底所在水平面内按整数格移动（x/y）；
 * - Shift+拖：在竖直面内移动（x/z）；
 * - 空白处拖动为轨道旋转，滚轮缩放；
 * - 只移动被选箱本身，绝不暗中带动承载者或上方箱。
 */
export default function Viewport3D(props: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  const sceneRef = useRef<SceneCtx | null>(null);

  // 初始化场景（一次）
  useEffect(() => {
    const mount = mountRef.current!;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true });
    } catch (e) {
      // WebGL 不可用时给出兜底提示而非整页崩溃
      mount.innerHTML = '<div style="padding:20px;color:#a33">当前环境不支持 WebGL，3D 预览不可用；清单与校验功能不受影响。</div>';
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

    scene.add(new THREE.AmbientLight(0xffffff, 0.75));
    const dir = new THREE.DirectionalLight(0xffffff, 0.9);
    dir.position.set(3, -4, 8);
    scene.add(dir);

    const containerGroup = new THREE.Group();
    scene.add(containerGroup);
    const supportGroup = new THREE.Group();
    scene.add(supportGroup);
    const axes = new THREE.AxesHelper(1.6);
    axes.position.set(0, 0, 0.01);
    scene.add(axes);

    const ctx: SceneCtx = {
      scene,
      camera,
      renderer,
      controls,
      boxGroups: new Map<string, THREE.Group>(),
      supportGroup,
      containerGroup,
      dragState: null,
    };
    sceneRef.current = ctx;

    const resize = () => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(mount);

    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const setNdc = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    };

    const pickBox = (e: PointerEvent): string | null => {
      setNdc(e);
      raycaster.setFromCamera(ndc, camera);
      const meshes: THREE.Object3D[] = [];
      for (const g of ctx.boxGroups.values()) meshes.push(...g.children.filter((c) => c.userData.isBoxMesh));
      const hits = raycaster.intersectObjects(meshes, false);
      return hits.length ? (hits[0].object.userData.cargoId as string) : null;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const id = pickBox(e);
      if (!id) {
        propsRef.current.onSelect(null);
        return; // 交给 OrbitControls 旋转
      }
      // 命中箱体：阻止轨道控制，开始拖箱
      e.stopImmediatePropagation();
      e.preventDefault();
      controls.enabled = false;
      propsRef.current.onSelect(id);
      propsRef.current.onDragCheckpoint();

      const p = propsRef.current;
      const pl = p.placements.find((x) => x.cargoId === id);
      if (!pl) return;
      const vertical = e.shiftKey;
      const normal = vertical ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
      const planePoint = vertical
        ? new THREE.Vector3(0, pl.pos[1], 0)
        : new THREE.Vector3(0, 0, pl.pos[2]);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, planePoint);
      setNdc(e);
      raycaster.setFromCamera(ndc, camera);
      const hit = new THREE.Vector3();
      raycaster.ray.intersectPlane(plane, hit);
      const grabOffset = hit
        ? new THREE.Vector3(pl.pos[0] - hit.x, pl.pos[1] - hit.y, pl.pos[2] - hit.z)
        : new THREE.Vector3();
      ctx.dragState = {
        cargoId: id,
        plane,
        grabOffset,
        fixedAxis: vertical ? 'y' : 'z',
        fixedValue: vertical ? pl.pos[1] : pl.pos[2],
        moved: false,
      };
      renderer.domElement.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      const drag = ctx.dragState;
      if (!drag) return;
      setNdc(e);
      raycaster.setFromCamera(ndc, camera);
      const hit = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(drag.plane, hit)) return;
      const p = propsRef.current;
      const pl = p.placements.find((x) => x.cargoId === drag.cargoId);
      if (!pl) return;
      const next: IVec3 = [
        Math.round(hit.x + drag.grabOffset.x),
        Math.round(hit.y + drag.grabOffset.y),
        Math.round(hit.z + drag.grabOffset.z),
      ];
      if (drag.fixedAxis === 'z') next[2] = drag.fixedValue;
      else next[1] = drag.fixedValue;
      // 允许拖出车厢以展示越界违规，但限制在可视范围内
      const clamp = (v: number, hi: number) => Math.max(-4, Math.min(hi + 4, v));
      next[0] = clamp(next[0], p.container.L);
      next[1] = clamp(next[1], p.container.W);
      next[2] = clamp(next[2], p.container.H);
      if (next[0] !== pl.pos[0] || next[1] !== pl.pos[1] || next[2] !== pl.pos[2]) {
        drag.moved = true;
        p.onPreviewMove(drag.cargoId, next);
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      ctx.dragState = null;
      controls.enabled = true;
      try {
        renderer.domElement.releasePointerCapture(e.pointerId);
      } catch {
        /* 忽略 */
      }
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown, { capture: true });
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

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
      renderer.domElement.removeEventListener('pointerdown', onPointerDown, { capture: true } as never);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      controls.dispose();
      renderer.dispose();
      mount.removeChild(renderer.domElement);
      sceneRef.current = null;
    };
  }, []);

  // 车厢线框 / 地板网格 / 门端面
  useEffect(() => {
    const ctx = sceneRef.current;
    if (!ctx) return;
    const g = ctx.containerGroup;
    g.clear();
    const { L, W, H } = props.container;
    const frame = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(L, W, H)),
      new THREE.LineBasicMaterial({ color: 0x445566 }),
    );
    frame.position.set(L / 2, W / 2, H / 2);
    g.add(frame);
    // 门端面（x=0）：绿色半透明
    const door = new THREE.Mesh(
      new THREE.PlaneGeometry(W, H),
      new THREE.MeshBasicMaterial({ color: 0x2e9e4f, transparent: true, opacity: 0.14, side: THREE.DoubleSide }),
    );
    door.rotation.y = Math.PI / 2;
    door.position.set(0, W / 2, H / 2);
    g.add(door);
    const doorEdge = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(W, H)),
      new THREE.LineBasicMaterial({ color: 0x2e9e4f }),
    );
    doorEdge.rotation.y = Math.PI / 2;
    doorEdge.position.set(0, W / 2, H / 2);
    g.add(doorEdge);
    // 地板网格
    const gridSize = Math.max(L, W) + 2;
    const grid = new THREE.GridHelper(gridSize, gridSize, 0x9aa4ad, 0xd7dde3);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(L / 2, W / 2, 0);
    g.add(grid);
    // 相机取景
    const cam = ctx.camera;
    const target = new THREE.Vector3(L / 2, W / 2, H / 3);
    ctx.controls.target.copy(target);
    const dist = Math.max(L, W, H) * 1.9 + 2;
    cam.position.set(target.x + dist * 0.55, target.y - dist * 0.85, target.z + dist * 0.6);
    cam.updateProjectionMatrix();
  }, [props.container]);

  // 箱体与支承线同步
  useEffect(() => {
    const ctx = sceneRef.current;
    if (!ctx) return;
    const { placements, cargo, violations, selectedId, showSupportLines } = props;
    const cargoById = new Map(cargo.map((c) => [c.id, c]));
    const violating = new Set<string>();
    for (const v of violations) for (const id of v.cargoIds) violating.add(id);
    const seen = new Set<string>();
    const boxByCargo = new Map<string, { pos: IVec3; dims: IVec3 }>();

    for (const pl of placements) {
      const item = cargoById.get(pl.cargoId);
      if (!item) continue; // 孤儿摆放在清单中提示，3D 不渲染
      if (seen.has(pl.cargoId)) continue;
      seen.add(pl.cargoId);
      const dims = worldDims(item.dims, pl.orientation);
      boxByCargo.set(pl.cargoId, { pos: pl.pos, dims });
      let group = ctx.boxGroups.get(pl.cargoId);
      if (!group) {
        group = new THREE.Group();
        const mesh = new THREE.Mesh(
          new THREE.BoxGeometry(1, 1, 1),
          new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.92 }),
        );
        mesh.userData.isBoxMesh = true;
        mesh.userData.cargoId = pl.cargoId;
        const edges = new THREE.LineSegments(
          new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
          new THREE.LineBasicMaterial(),
        );
        edges.userData.isEdge = true;
        group.add(mesh, edges);
        ctx.boxGroups.set(pl.cargoId, group);
        ctx.scene.add(group);
      }
      const mesh = group.children.find((c) => c.userData.isBoxMesh) as THREE.Mesh;
      const edges = group.children.find((c) => c.userData.isEdge) as THREE.LineSegments;
      mesh.scale.set(dims[0], dims[1], dims[2]);
      edges.scale.set(dims[0], dims[1], dims[2]);
      group.position.set(pl.pos[0] + dims[0] / 2, pl.pos[1] + dims[1] / 2, pl.pos[2] + dims[2] / 2);
      const bad = violating.has(pl.cargoId);
      const mat = mesh.material as THREE.MeshLambertMaterial;
      mat.color.setHex(bad ? COLOR_VIOLATION : cargoColorHex(pl.cargoId));
      mat.emissive.setHex(pl.cargoId === selectedId ? 0x2244aa : 0x000000);
      mat.emissiveIntensity = pl.cargoId === selectedId ? 0.35 : 0;
      const edgeMat = edges.material as THREE.LineBasicMaterial;
      edgeMat.color.setHex(bad ? 0x8c1f1f : pl.cargoId === selectedId ? COLOR_SELECTED_EDGE : COLOR_OK_EDGE);
    }
    // 移除已不存在箱
    for (const [id, group] of [...ctx.boxGroups]) {
      if (!seen.has(id)) {
        ctx.scene.remove(group);
        ctx.boxGroups.delete(id);
      }
    }
    // 支承链线：承载者顶面中心 → 上箱底面中心
    ctx.supportGroup.clear();
    if (showSupportLines) {
      const pts: THREE.Vector3[] = [];
      for (const pl of placements) {
        if (!pl.supportId) continue;
        const up = boxByCargo.get(pl.cargoId);
        const low = boxByCargo.get(pl.supportId);
        if (!up || !low) continue;
        pts.push(
          new THREE.Vector3(low.pos[0] + low.dims[0] / 2, low.pos[1] + low.dims[1] / 2, low.pos[2] + low.dims[2]),
          new THREE.Vector3(up.pos[0] + up.dims[0] / 2, up.pos[1] + up.dims[1] / 2, up.pos[2]),
        );
      }
      if (pts.length) {
        const geo = new THREE.BufferGeometry().setFromPoints(pts);
        ctx.supportGroup.add(new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0x1f6feb })));
      }
    }
  }, [props.placements, props.cargo, props.violations, props.selectedId, props.showSupportLines]);

  return (
    <div className="viewport" ref={mountRef}>
      <div className="hint">
        拖箱：水平面整数格移动 · Shift+拖：竖直面移动 · 空白处拖动：旋转视角 · 滚轮：缩放
      </div>
    </div>
  );
}
