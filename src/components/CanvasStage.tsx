import { useEffect, useRef } from 'react';
import type { WorkbenchStore } from '../core/store';
import { hitRotateHandle, hitTest, hitTestMesh, renderScene } from '../core/renderer';
import { invert, transformVector, type Mat3, type Vec2 } from '../core/math2d';
import { useWorkbenchStore } from '../hooks/useStore';

const CANVAS_W = 960;
const CANVAS_H = 560;

type Gesture =
  | { kind: 'translate'; id: string; startPointer: Vec2; parentInvLinear: Mat3 }
  | { kind: 'rotate'; id: string; parentRotation: number }
  | {
      kind: 'vertex';
      meshId: string;
      vertexIndex: number;
      /** 拖动起点为该顶点绑定世界坐标，指针相对绑定点的偏移 */
      offset: Vec2;
    }
  | null;

interface Props {
  store: WorkbenchStore;
}

export function CanvasStage({ store }: Props) {
  const state = useWorkbenchStore(store);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gestureRef = useRef<Gesture>(null);

  // 渲染副作用：每次 store 修订都重画（场景仅几十个矢量对象，全量重画成本低）
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== CANVAS_W * dpr || canvas.height !== CANVAS_H * dpr) {
      canvas.width = CANVAS_W * dpr;
      canvas.height = CANVAS_H * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderScene(ctx, state.displayDoc, state.views, CANVAS_W, CANVAS_H, {
      selectedId: state.selectedId,
      hoverId: state.hoverId,
      playing: state.playing,
      selectedMeshId: state.selectedMeshId,
      meshSkins: state.meshes,
      editMode: state.editMode,
      brushBoneId: state.brushBoneId,
    });
  }, [state]);

  const toCanvasPoint = (e: React.PointerEvent): Vec2 => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * CANVAS_W,
      y: ((e.clientY - rect.top) / rect.height) * CANVAS_H,
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const p = toCanvasPoint(e);
    const { views, displayDoc, selectedId, editMode, selectedMeshId, meshes, brushBoneId, brushTarget } =
      store.getState();

    // ---- 网格编辑模式 ----
    if (editMode === 'mesh') {
      const meshHit = hitTestMesh(displayDoc, meshes, p, selectedMeshId, 10);
      if (!meshHit) {
        store.select(null);
        return;
      }
      store.selectMesh(meshHit.meshId);
      const mesh = displayDoc.meshes[meshHit.meshId];
      // Shift/Alt + 点击 = 刷权重（Alt 避免与拖动冲突；此处用 Shift）
      if (e.shiftKey && brushBoneId) {
        store.paintWeights(meshHit.meshId, [meshHit.nearestVertex], brushBoneId, brushTarget);
        return;
      }
      // 拖动绑定顶点：从当前“变形位置”反推绑定坐标的偏移
      const bind = mesh.vertices[meshHit.nearestVertex];
      gestureRef.current = {
        kind: 'vertex',
        meshId: meshHit.meshId,
        vertexIndex: meshHit.nearestVertex,
        offset: { x: bind.x - meshHit.nearestPoint.x, y: bind.y - meshHit.nearestPoint.y },
      };
      store.beginBindDrag(meshHit.meshId);
      (e.target as Element).setPointerCapture(e.pointerId);
      return;
    }

    // 优先判断旋转手柄
    if (selectedId && views[selectedId]) {
      const selectedView = views[selectedId];
      if (hitRotateHandle(selectedView, p)) {
        const obj = displayDoc.objects[selectedId];
        const parentView = obj.parentId ? views[obj.parentId] : null;
        const parentRotation = parentView ? parentView.worldRotation : 0;
        gestureRef.current = {
          kind: 'rotate',
          id: selectedId,
          parentRotation,
        };
        store.beginDrag(`旋转 ${obj.name}`);
        (e.target as Element).setPointerCapture(e.pointerId);
        return;
      }
    }

    const hit = hitTest(displayDoc, views, p);
    if (!hit) {
      store.select(null);
      return;
    }
    store.select(hit.id);
    const obj = displayDoc.objects[hit.id];
    const parentView = obj.parentId ? views[obj.parentId] : null;
    // 父级世界矩阵的线性部分求逆：把屏幕位移换算为对象局部位移，
    // 这样在旋转过的父级下拖动，子对象也沿父级局部轴平移
    const parentWorld: Mat3 = parentView
      ? parentView.world
      : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    let invLinear: Mat3;
    try {
      invLinear = invert([
        parentWorld[0], parentWorld[1], 0,
        parentWorld[3], parentWorld[4], 0,
        0, 0, 1,
      ]);
    } catch {
      invLinear = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    }
    gestureRef.current = {
      kind: 'translate',
      id: hit.id,
      startPointer: p,
      parentInvLinear: invLinear,
    };
    store.beginDrag(`拖动 ${obj.name}`);
    (e.target as Element).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = toCanvasPoint(e);
    const gesture = gestureRef.current;
    const s = store.getState();

    if (!gesture) {
      if (s.editMode === 'mesh') {
        const meshHit = hitTestMesh(s.displayDoc, s.meshes, p, s.selectedMeshId, 10);
        store.setHover(null);
        void meshHit;
        return;
      }
      const hit = hitTest(s.displayDoc, s.views, p);
      store.setHover(hit?.id ?? null);
      return;
    }

    if (gesture.kind === 'vertex') {
      const mesh = s.displayDoc.meshes[gesture.meshId];
      if (!mesh) return;
      // 当前指针世界坐标 + 起点偏移 = 新绑定世界坐标
      store.updateBindDrag(gesture.meshId, gesture.vertexIndex, {
        x: p.x + gesture.offset.x,
        y: p.y + gesture.offset.y,
      });
      return;
    }

    if (gesture.kind === 'translate') {
      const obj = s.displayDoc.objects[gesture.id];
      if (!obj) return;
      const dx = p.x - gesture.startPointer.x;
      const dy = p.y - gesture.startPointer.y;
      gesture.startPointer = p;
      // 屏幕位移 -> 父级局部坐标位移
      const localDelta = transformVector(gesture.parentInvLinear, { x: dx, y: dy });
      store.updateDrag((draft) => {
        const target = draft.objects[gesture.id];
        target.local.tx += localDelta.x;
        target.local.ty += localDelta.y;
      });
      return;
    }

    // rotate
    const view = s.views[gesture.id];
    if (!view) return;
    const origin = view.worldPosition;
    const pointerAngle = Math.atan2(p.y - origin.y, p.x - origin.x);
    const worldAngle = pointerAngle + Math.PI / 2; // 手柄在对象“上方”，补偿 90°
    const nextLocal = worldAngle - gesture.parentRotation;
    store.updateDrag((draft) => {
      draft.objects[gesture.id].local.rotation = nextLocal;
    });
  };

  const finishGesture = (e: React.PointerEvent) => {
    if (gestureRef.current) {
      if (gestureRef.current.kind === 'vertex') store.endBindDrag();
      else store.endDrag();
      gestureRef.current = null;
    }
    try {
      (e.target as Element).releasePointerCapture(e.pointerId);
    } catch {
      // 指针已释放时忽略
    }
  };

  return (
    <div className="canvas-wrap">
      <canvas
        ref={canvasRef}
        className="stage"
        style={{ aspectRatio: `${CANVAS_W} / ${CANVAS_H}` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishGesture}
        onPointerCancel={() => {
          if (gestureRef.current?.kind === 'vertex') store.cancelBindDrag();
          else store.cancelDrag();
          gestureRef.current = null;
        }}
      />
      <p className="canvas-hint">
        画布逻辑尺寸 {CANVAS_W}×{CANVAS_H}，屏幕坐标系：x 向右、y 向下，旋转正值为顺时针。
        对象模式：拖部件移动 · 拖顶部圆点旋转 · 背景不参与画布拾取（从对象树选中）。
        网格模式：拖顶点改绑定图稿 · Shift+点击按当前骨/权重刷权重。
      </p>
    </div>
  );
}
