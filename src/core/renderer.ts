import { invert, transformPoint, type Mat3, type Vec2 } from './math2d';
import type {
  HitResult,
  MeshSkin,
  ObjectView,
  SceneDocument,
  ShapeDef,
  SkinMesh,
} from './types';
import { isSkinCurrent } from './skinning';

/**
 * Canvas 渲染器：所有图形均为内置矢量定义，按对象世界矩阵绘制，
 * 绘制顺序遵循 order（先画的在下层）。
 * 网格蒙皮图稿用“变形后的世界坐标”直接绘制（不再叠加对象矩阵）。
 */

interface RenderOptions {
  selectedId: string | null;
  hoverId: string | null;
  /** 时间轴播放态下弱化选中框 */
  playing?: boolean;
  /** 网格相关渲染选项 */
  selectedMeshId?: string | null;
  /** 当前网格的变形快照（仅当前指纹可用） */
  meshSkins?: Record<string, MeshSkin>;
  /** 是否显示网格三角与顶点 */
  showMesh?: boolean;
  /** 笔刷当前骨，用于权重热度着色 */
  brushBoneId?: string | null;
  /** 受编辑模式影响：object 模式不显示网格描边 */
  editMode?: 'objects' | 'mesh';
}

export function renderScene(
  ctx: CanvasRenderingContext2D,
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  width: number,
  height: number,
  options: RenderOptions,
): void {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  // 按全局 order 排序，保证父子与同级对象的遮挡关系一致
  const ordered = Object.values(views).sort((a, b) => a.order - b.order);
  for (const view of ordered) {
    const obj = doc.objects[view.id];
    if (!obj) continue;
    ctx.save();
    applyMatrix(ctx, view.world);
    drawShape(ctx, obj.shape);
    ctx.restore();
  }

  // ---- 网格蒙皮图稿 ----
  drawMeshes(ctx, doc, options, width, height);

  // 选中高亮与变换手柄
  if (options.selectedId && views[options.selectedId] && !options.playing) {
    drawSelection(ctx, doc, views[options.selectedId]);
  }
  if (
    options.hoverId &&
    options.hoverId !== options.selectedId &&
    views[options.hoverId] &&
    !options.playing
  ) {
    const v = views[options.hoverId];
    const obj = doc.objects[v.id];
    if (obj) {
      ctx.save();
      applyMatrix(ctx, v.world);
      ctx.strokeStyle = 'rgba(255, 138, 42, 0.9)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      shapePath(ctx, obj.shape);
      ctx.stroke();
      ctx.restore();
    }
  }
}

/**
 * 绘制所有网格蒙皮图稿。
 * - 只有与当前网格指纹一致（isSkinCurrent）的变形结果才会绘制；否则回退到绑定坐标；
 * - 选中/网格模式时叠加三角网格与顶点；
 * - 笔刷骨的权重以红色热度着色（权重越高越红）。
 */
function drawMeshes(
  ctx: CanvasRenderingContext2D,
  doc: SceneDocument,
  options: RenderOptions,
  _width: number,
  _height: number,
): void {
  const meshes = Object.values(doc.meshes).sort((a, b) => a.order - b.order);
  if (meshes.length === 0) return;
  for (const mesh of meshes) {
    const skin = options.meshSkins?.[mesh.id];
    // 只接受与当前网格一致的结果；陈旧/缺失则回退绑定坐标（绝不画错误变形）
    const usable =
      skin && isSkinCurrent(mesh, skin) && skin.ok ? skin.positions : mesh.vertices;
    const showMesh =
      options.showMesh !== false &&
      (options.editMode === 'mesh' || options.selectedMeshId === mesh.id);
    drawMeshShape(ctx, mesh, usable, options, showMesh);
  }
}

function drawMeshShape(
  ctx: CanvasRenderingContext2D,
  mesh: SkinMesh,
  positions: Vec2[],
  options: RenderOptions,
  showMesh: boolean,
): void {
  ctx.save();
  ctx.beginPath();
  for (let t = 0; t < mesh.triangles.length; t++) {
    const [a, b, c] = mesh.triangles[t];
    const pa = positions[a];
    const pb = positions[b];
    const pc = positions[c];
    if (!pa || !pb || !pc) continue;
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(pb.x, pb.y);
    ctx.lineTo(pc.x, pc.y);
    ctx.closePath();
  }
  ctx.fillStyle = mesh.fill;
  ctx.fill();

  if (showMesh) {
    // 三角网格线
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 0.8;
    ctx.stroke();
  } else {
    ctx.strokeStyle = mesh.stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // 选中对象的轮廓
  ctx.strokeStyle = mesh.stroke;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  if (showMesh && options.brushBoneId) {
    // 笔刷指的骨权重热度
    for (let i = 0; i < positions.length; i++) {
      const w = mesh.weights[i]?.[options.brushBoneId] ?? 0;
      if (w <= 0) continue;
      const p = positions[i];
      const r = 3 + 9 * w;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(232, 84, 64, ${0.15 + 0.55 * Math.min(1, w)})`;
      ctx.fill();
    }
  }

  if (showMesh) {
    // 顶点
    for (const p of positions) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = '#2f7cf6';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }
  ctx.restore();
}

function applyMatrix(ctx: CanvasRenderingContext2D, M: Mat3): void {
  // Canvas 的 setTransform(a,b,c,d,e,f) 与本项目列布局对应：
  // x' = a*x + c*y + e ; y' = b*x + d*y + f
  ctx.setTransform(M[0], M[3], M[1], M[4], M[2], M[5]);
}

function drawShape(ctx: CanvasRenderingContext2D, shape: ShapeDef): void {
  switch (shape.kind) {
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(0, 0, shape.rx, shape.ry, 0, 0, Math.PI * 2);
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 0);
      break;
    case 'rect': {
      const r = Math.min(shape.radius ?? 0, shape.w / 2, shape.h / 2);
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, -shape.h / 2, shape.w, shape.h, r);
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 0);
      break;
    }
    case 'capsule': {
      // pivot=top 时图形从原点向 +y 生长（四肢关节用）；center 时以原点为中心
      const top = shape.pivot === 'top' ? 0 : -shape.h / 2;
      const r = shape.w / 2;
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, top, shape.w, shape.h, r);
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 2);
      break;
    }
    case 'polygon':
      ctx.beginPath();
      shape.points.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      fillAndStroke(ctx, shape.fill, shape.stroke, shape.lineWidth ?? 0);
      break;
    case 'group': {
      for (const child of shape.children) {
        ctx.save();
        if ('shape' in child) {
          if (child.offset) ctx.translate(child.offset.x, child.offset.y);
          drawShape(ctx, child.shape);
        } else {
          if (child.offset) ctx.translate(child.offset.x, child.offset.y);
          ctx.beginPath();
          child.path.forEach((p, i) => {
            if (i === 0) ctx.moveTo(p.x, p.y);
            else ctx.lineTo(p.x, p.y);
          });
          if (child.closed) ctx.closePath();
          fillAndStroke(
            ctx,
            child.fill ?? 'transparent',
            child.stroke,
            child.lineWidth ?? 0,
          );
        }
        ctx.restore();
      }
      break;
    }
  }
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

function fillAndStroke(
  ctx: CanvasRenderingContext2D,
  fill: string,
  stroke?: string,
  lineWidth = 0,
): void {
  if (fill && fill !== 'transparent') {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke && lineWidth > 0) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function shapePath(ctx: CanvasRenderingContext2D, shape: ShapeDef): void {
  switch (shape.kind) {
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(0, 0, shape.rx, shape.ry, 0, 0, Math.PI * 2);
      break;
    case 'rect':
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, -shape.h / 2, shape.w, shape.h, shape.radius ?? 0);
      break;
    case 'capsule': {
      const top = shape.pivot === 'top' ? 0 : -shape.h / 2;
      ctx.beginPath();
      roundedRectPath(ctx, -shape.w / 2, top, shape.w, shape.h, shape.w / 2);
      break;
    }
    case 'polygon':
      ctx.beginPath();
      shape.points.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      break;
    case 'group': {
      // 组合体命中测试用各子图形分别判断（见 pointInShape）
      ctx.beginPath();
      for (const child of shape.children) {
        if ('shape' in child) {
          const off = child.offset ?? { x: 0, y: 0 };
          ctx.save();
          ctx.translate(off.x, off.y);
          shapePath(ctx, child.shape);
          ctx.restore();
        }
      }
      break;
    }
  }
}

/** 选中框 + 旋转手柄 + 缩放手柄（世界坐标下绘制，但线宽做屏幕补偿） */
function drawSelection(
  ctx: CanvasRenderingContext2D,
  doc: SceneDocument,
  view: ObjectView,
): void {
  const obj = doc.objects[view.id];
  if (!obj) return;

  ctx.save();
  applyMatrix(ctx, view.world);
  ctx.strokeStyle = '#2f7cf6';
  ctx.lineWidth = 1.5 / Math.max(Math.hypot(view.world[0], view.world[3]), 1e-6);
  ctx.setLineDash([6, 4]);
  shapePath(ctx, obj.shape);
  ctx.stroke();
  ctx.setLineDash([]);

  // 局部原点（变换中心）
  ctx.beginPath();
  ctx.arc(0, 0, 4 / Math.max(Math.hypot(view.world[0], view.world[3]), 1e-6), 0, Math.PI * 2);
  ctx.fillStyle = '#2f7cf6';
  ctx.fill();
  ctx.restore();

  // 旋转手柄：世界坐标下位于对象局部“上方” R(θ)·(0,-1) = (sinθ, -cosθ)，距离 46px
  const origin = view.worldPosition;
  const angle = view.worldRotation;
  const handleDist = 46;
  const hx = origin.x + Math.sin(angle) * handleDist;
  const hy = origin.y - Math.cos(angle) * handleDist;
  ctx.save();
  ctx.strokeStyle = '#2f7cf6';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(origin.x, origin.y);
  ctx.lineTo(hx, hy);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(hx, hy, 6, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * 命中测试：从最上层（order 最大）向最下层找第一个包含该点的对象。
 * 背景默认不参与拖拽命中（可用图层树显式选中），避免“拖手掌把背景拖走”。
 */
export function hitTest(
  doc: SceneDocument,
  views: Record<string, ObjectView>,
  point: Vec2,
  includeBackground = false,
): HitResult | null {
  const ordered = Object.values(views)
    .filter((v) => includeBackground || !v.isBackground)
    .sort((a, b) => b.order - a.order);

  for (const view of ordered) {
    const obj = doc.objects[view.id];
    if (!obj) continue;
    let localPoint: Vec2;
    try {
      localPoint = transformPoint(invert(view.world), point);
    } catch {
      // 零缩放对象不可逆，无法命中（它在屏幕上也不可见面积）
      continue;
    }
    if (pointInShape(obj.shape, localPoint)) {
      return { id: view.id, localPoint, worldPoint: point };
    }
  }
  return null;
}

function pointInShape(shape: ShapeDef, p: Vec2): boolean {
  switch (shape.kind) {
    case 'ellipse':
      return (p.x * p.x) / (shape.rx * shape.rx) + (p.y * p.y) / (shape.ry * shape.ry) <= 1;
    case 'rect':
      return Math.abs(p.x) <= shape.w / 2 && Math.abs(p.y) <= shape.h / 2;
    case 'capsule': {
      const top = shape.pivot === 'top' ? 0 : -shape.h / 2;
      const bottom = top + shape.h;
      const r = shape.w / 2;
      const cy = Math.min(Math.max(p.y, top + r), bottom - r);
      const cx = 0;
      return (p.x - cx) ** 2 + (p.y - cy) ** 2 <= r * r;
    }
    case 'polygon':
      return pointInPolygon(shape.points, p);
    case 'group':
      return shape.children.some((child) => {
        const off = child.offset ?? { x: 0, y: 0 };
        const lp = { x: p.x - off.x, y: p.y - off.y };
        if ('shape' in child) return pointInShape(child.shape, lp);
        return child.closed ? pointInPolygon(child.path, lp) : false;
      });
  }
}

function pointInPolygon(points: Vec2[], p: Vec2): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    const intersect =
      yi > p.y !== yj > p.y &&
      p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** 旋转手柄命中（屏幕坐标，固定半径） */
export function hitRotateHandle(view: ObjectView, point: Vec2): boolean {
  const angle = view.worldRotation;
  const hx = view.worldPosition.x + Math.sin(angle) * 46;
  const hy = view.worldPosition.y - Math.cos(angle) * 46;
  return Math.hypot(point.x - hx, point.y - hy) <= 9;
}

export interface MeshHitResult {
  meshId: string;
  /** 命中的三角形中最靠近该点的顶点（拖绑定顶点用） */
  nearestVertex: number;
  /** 该顶点当前变形后位置 */
  nearestPoint: Vec2;
  /** 命中点是否在网格内部 */
  inside: boolean;
}

/**
 * 网格命中测试。
 *
 * 只使用与当前网格指纹/版本一致的变形结果或绑定坐标，一旦陈旧则视为不可命中，
 * 从而保证撤销笔刷、换表示、删骨后旧结果不会进入命中测试。
 * 返回最近顶点，便于“选中并拖动绑定顶点”。
 */
export function hitTestMesh(
  doc: SceneDocument,
  meshSkins: Record<string, MeshSkin>,
  point: Vec2,
  meshId?: string | null,
  vertexRadius = 10,
): MeshHitResult | null {
  const meshes = Object.values(doc.meshes)
    .filter((m) => (meshId ? m.id === meshId : true))
    .sort((a, b) => b.order - a.order);
  for (const mesh of meshes) {
    const skin = meshSkins[mesh.id];
    const positions =
      skin && isSkinCurrent(mesh, skin) && skin.ok ? skin.positions : mesh.vertices;

    // 顶点优先：命中最近的顶点环
    let bestVertex = -1;
    let bestDist = Infinity;
    for (let i = 0; i < positions.length; i++) {
      const d = Math.hypot(positions[i].x - point.x, positions[i].y - point.y);
      if (d < bestDist) {
        bestDist = d;
        bestVertex = i;
      }
    }
    const inside = pointInMesh(mesh, positions, point);
    if (bestDist <= vertexRadius) {
      return {
        meshId: mesh.id,
        nearestVertex: bestVertex,
        nearestPoint: positions[bestVertex],
        inside,
      };
    }
    if (inside) {
      return {
        meshId: mesh.id,
        nearestVertex: bestVertex,
        nearestPoint: positions[bestVertex],
        inside: true,
      };
    }
  }
  return null;
}

/** 点是否落在网格任一三角形内（世界坐标） */
function pointInMesh(mesh: SkinMesh, positions: Vec2[], p: Vec2): boolean {
  for (const [a, b, c] of mesh.triangles) {
    const pa = positions[a];
    const pb = positions[b];
    const pc = positions[c];
    if (!pa || !pb || !pc) continue;
    if (pointInTriangle(p, pa, pb, pc)) return true;
  }
  return false;
}

function pointInTriangle(p: Vec2, a: Vec2, b: Vec2, c: Vec2): boolean {
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function sign(p1: Vec2, p2: Vec2, p3: Vec2): number {
  return (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
}
