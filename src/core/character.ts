import type { Mat3, Vec2 } from './math2d';
import type {
  PropValues,
  SceneDocument,
  SceneObject,
  ShapeDef,
  SkinMesh,
  WeightMap,
} from './types';
import { computeViews } from './scene';

/**
 * 内置矢量角色工厂。
 *
 * 角色完全由过程化矢量图形组成（椭圆/圆角矩形/胶囊/多边形），
 * 不依赖任何外部素材库或渲染服务。
 *
 * 层级（稳定编号）：
 *   bg-ground（独立根，背景）
 *   pelvis（髋部根）
 *   ├─ torso（躯干）
 *   │  ├─ head（头）
 *   │  ├─ upper-arm-l / upper-arm-r（上臂，枢轴在肩）
 *   │  │  └─ forearm-l / forearm-r（前臂，枢轴在肘）
 *   │  │     └─ hand-l / hand-r（手掌，枢轴在腕）
 *   │  └─ thigh-l / thigh-r（大腿）
 *   │     └─ shin-l / shin-r（小腿）
 *   └─ （髋部本身作为身体根）
 *
 * 关键约束：背景是独立根，移动躯干不会拖动背景；
 * 拖手掌只改变手掌局部 TRS，移动躯干则带着整条手臂后代一起走。
 */

let orderCounter = 0;

const PALETTE = {
  bg: '#f4f1ea',
  ground: '#d9d2c3',
  skin: '#f2c9a0',
  skinStroke: '#c99a6b',
  shirt: '#4f7db3',
  shirtStroke: '#355a86',
  pants: '#3d4a5c',
  pantsStroke: '#2a3340',
  hand: '#eebc8f',
};

function localAt(tx: number, ty: number): PropValues {
  return { tx, ty, rotation: 0, scaleX: 1, scaleY: 1 };
}

function nextOrder(): number {
  orderCounter += 1;
  return orderCounter;
}

interface BuildOpts {
  id: string;
  name: string;
  parentId: string | null;
  local: PropValues;
  shape: ShapeDef;
  isBackground?: boolean;
}

function buildObject(opts: BuildOpts): SceneObject {
  return {
    id: opts.id,
    name: opts.name,
    parentId: opts.parentId,
    order: nextOrder(),
    local: opts.local,
    keyframes: [],
    shape: opts.shape,
    isBackground: opts.isBackground,
  };
}

type PrimitiveShape = Exclude<ShapeDef, { kind: 'group' }>;

function capsule(w: number, h: number, fill: string, stroke: string, pivot: 'center' | 'top' = 'center'): PrimitiveShape {
  return { kind: 'capsule', w, h, pivot, fill, stroke, lineWidth: 2 };
}

function ellipse(rx: number, ry: number, fill: string, stroke?: string): PrimitiveShape {
  return { kind: 'ellipse', rx, ry, fill, stroke, lineWidth: stroke ? 2 : 0 };
}

function rect(w: number, h: number, radius: number, fill: string, stroke?: string): PrimitiveShape {
  return { kind: 'rect', w, h, radius, fill, stroke, lineWidth: stroke ? 2 : 0 };
}

/**
 * 创建初始文档。坐标采用屏幕坐标系：x 向右、y 向下、角度正值视觉顺时针，
 * 原点在画布左上，画布尺寸变化时文档坐标不变（详情面板会明示该约定）。
 */
export function createInitialDocument(): SceneDocument {
  orderCounter = 0;

  const objects: Record<string, SceneObject> = {};
  const put = (o: SceneObject): SceneObject => {
    objects[o.id] = o;
    return o;
  };

  // ---- 背景：独立根，与角色无父子关系 ----
  const ground = put(
    buildObject({
      id: 'bg-ground',
      name: '背景地面',
      parentId: null,
      local: localAt(0, 0),
      isBackground: true,
      shape: rect(960, 560, 0, PALETTE.bg),
    }),
  );
  // 地面上的装饰山形（背景的子节点，同样独立于角色）
  put(
    buildObject({
      id: 'bg-hill',
      name: '背景山丘',
      parentId: ground.id,
      local: localAt(720, 470),
      isBackground: true,
      shape: {
        kind: 'polygon',
        points: [
          { x: -220, y: 90 },
          { x: -70, y: -80 },
          { x: 40, y: 30 },
          { x: 130, y: -40 },
          { x: 230, y: 90 },
        ],
        fill: PALETTE.ground,
      },
    }),
  );

  // ---- 角色根：髋部 ----
  const pelvis = put(
    buildObject({
      id: 'pelvis',
      name: '髋部（角色根）',
      parentId: null,
      local: localAt(430, 360),
      shape: ellipse(46, 30, PALETTE.pants, PALETTE.pantsStroke),
    }),
  );

  const torso = put(
    buildObject({
      id: 'torso',
      name: '躯干',
      parentId: pelvis.id,
      // 躯干枢轴在底部（与髋部衔接处），图形向上生长
      local: localAt(0, -18),
      shape: capsule(110, 150, PALETTE.shirt, PALETTE.shirtStroke, 'top'),
    }),
  );

  put(
    buildObject({
      id: 'head',
      name: '头部',
      parentId: torso.id,
      local: localAt(0, -140),
      shape: {
        kind: 'group',
        fill: PALETTE.skin,
        stroke: PALETTE.skinStroke,
        lineWidth: 2,
        children: [
          { shape: ellipse(34, 38, PALETTE.skin, PALETTE.skinStroke) },
          { shape: ellipse(5, 5, '#3a2a1a'), offset: { x: -12, y: -6 } },
          { shape: ellipse(5, 5, '#3a2a1a'), offset: { x: 12, y: -6 } },
        ],
      },
    }),
  );

  // ---- 手臂：上臂(肩枢轴) -> 前臂(肘枢轴) -> 手掌(腕枢轴) ----
  buildArm(put, torso.id, 'l', -62, -118, 1);
  buildArm(put, torso.id, 'r', 62, -118, -1);

  // ---- 腿：大腿(髋枢轴) -> 小腿(膝枢轴) ----
  buildLeg(put, pelvis.id, 'l', -24, 18);
  buildLeg(put, pelvis.id, 'r', 24, 18);

  const rootOrder = Object.values(objects)
    .filter((o) => o.parentId === null)
    .sort((a, b) => a.order - b.order)
    .map((o) => o.id);

  const doc: SceneDocument = {
    docId: 'default-document',
    name: '内置人偶角色',
    objects,
    rootOrder,
    duration: 5,
    version: 1,
    meshes: {},
  };

  // 袖口：横跨左前臂与左手掌的三角网格蒙皮图稿，绑定到这两根骨。
  // 顶点存的是“绑定世界坐标”，绑定静止时还原为这里的原始网格。
  doc.meshes['cuff-l'] = buildCuffMesh(doc, {
    id: 'cuff-l',
    name: '左侧袖口（前臂×手掌）',
    side: 'l',
  });
  return doc;
}

/**
 * 构造横跨前臂与手掌的袖口网格。
 *
 * 几何：沿前臂方向的一段“袖筒”轮廓（矩形环状带），中段（靠近肘/前臂）100% 绑前臂，
 * 末端（靠近腕/手掌）100% 绑手掌，中段按比例过渡，使弯肘时袖口自然弯折而不是硬跟一根骨。
 * 顶点/三角形均在世界坐标下定义，绑定到 forearm 与 hand 两根骨。
 */
function buildCuffMesh(
  doc: SceneDocument,
  opts: { id: string; name: string; side: 'l' | 'r' },
): SkinMesh {
  const views = computeViews(doc);
  const forearmId = `forearm-${opts.side}`;
  const handId = `hand-${opts.side}`;
  const fv = views[forearmId];
  const hv = views[handId];

  // 前臂局部：从肘(0,0)到腕(0,84)，沿 +y 生长，宽 22。
  // 袖口跨越腕部：从前臂中段(y=58)一直延伸到手掌起始之后(y=100)，
  // 因此在几何上真正横跨“前臂 + 手掌”，而非只贴在前臂一端。
  const fw = doc.objects[forearmId].shape;
  const halfW = fw.kind === 'capsule' ? fw.w / 2 + 5 : 16; // 袖口比手臂略宽
  const startY = 56;
  const endY = 100; // 越过腕(84)进入手掌区域

  // 沿轴向采样若干截面，用世界坐标记录左右两侧顶点
  const rows = 5; // 截面数（5 个截面 -> 每侧 5 个顶点）
  const left: Vec2[] = [];
  const right: Vec2[] = [];
  for (let r = 0; r < rows; r++) {
    const t = r / (rows - 1);
    const yLocal = startY + (endY - startY) * t;
    // 前臂局部坐标 -> 世界
    const pL = transformPt(fv.world, { x: -halfW, y: yLocal });
    const pR = transformPt(fv.world, { x: halfW, y: yLocal });
    left.push({ x: pL.x, y: pL.y });
    right.push({ x: pR.x, y: pR.y });
  }

  // 顶点布局：左列 0..rows-1，右列 rows..2rows-1
  const vertices: Vec2[] = [...left, ...right];
  // 三角形：每个相邻截面之间左右两列组成两个三角形
  const triangles: Array<[number, number, number]> = [];
  for (let r = 0; r < rows - 1; r++) {
    const l0 = r;
    const l1 = r + 1;
    const r0 = rows + r;
    const r1 = rows + r + 1;
    triangles.push([l0, r0, l1]);
    triangles.push([l1, r0, r1]);
  }

  // 权重：靠近腕（末端，几何 y 越大）越偏向手掌；靠近肘越偏向前臂。
  // 手掌影响沿前臂轴向从腕向前臂内侧递减，过渡区控制在末端。
  const weights: WeightMap[] = vertices.map((p) => {
    // 把世界点投影回前臂局部求其沿轴位置 t∈[0,1]（0 在开始，1 在末端）
    const local = invTransformPt(fv.world, p);
    const t = clamp01((local.y - startY) / (endY - startY));
    // 末端完全追手掌，前端完全跟前臂；用平滑过渡
    const wHand = smoothstep(0.45, 1.0, t);
    return {
      [forearmId]: 1 - wHand,
      [handId]: wHand,
    };
  });

  // 绑定姿态：记录前臂与手掌当前世界矩阵与局部 TRS
  const bindPose: SkinMesh['bindPose'] = {};
  for (const [id, v] of [
    [forearmId, fv],
    [handId, hv],
  ] as const) {
    bindPose[id] = {
      world: [...v.world] as Mat3,
      local: { ...doc.objects[id].local },
    };
  }

  return {
    id: opts.id,
    name: opts.name,
    vertices,
    triangles,
    weights,
    weightMode: 'dense',
    bones: [forearmId, handId],
    bindPose,
    lockedBones: [],
    fill: 'rgba(226, 132, 84, 0.55)',
    stroke: 'rgba(150, 74, 38, 0.95)',
    order: 5000, // 叠在角色部件之上
    version: 1,
  };
}

function transformPt(M: Mat3, p: Vec2): Vec2 {
  return {
    x: M[0] * p.x + M[1] * p.y + M[2],
    y: M[3] * p.x + M[4] * p.y + M[5],
  };
}

function invTransformPt(M: Mat3, p: Vec2): Vec2 {
  const a = M[0];
  const b = M[1];
  const c = M[2];
  const d = M[3];
  const e = M[4];
  const f = M[5];
  const det = a * e - b * d;
  const invDet = det === 0 ? 0 : 1 / det;
  const ia = e * invDet;
  const ib = -b * invDet;
  const id = -d * invDet;
  const ie = a * invDet;
  return {
    x: ia * (p.x - c) + ib * (p.y - f),
    y: id * (p.x - c) + ie * (p.y - f),
  };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function buildArm(
  put: (o: SceneObject) => SceneObject,
  torsoId: string,
  side: 'l' | 'r',
  shoulderX: number,
  shoulderY: number,
  dir: number,
): void {
  const label = side === 'l' ? '左' : '右';
  const upper = put(
    buildObject({
      id: `upper-arm-${side}`,
      name: `${label}上臂`,
      parentId: torsoId,
      // 枢轴在肩；胶囊沿 +y 生长（屏幕向下），手臂自然下垂
      local: localAt(shoulderX, shoulderY),
      shape: capsule(26, 92, PALETTE.shirt, PALETTE.shirtStroke, 'top'),
    }),
  );
  const forearm = put(
    buildObject({
      id: `forearm-${side}`,
      name: `${label}前臂`,
      parentId: upper.id,
      // 肘位于上臂末端
      local: localAt(0, 92),
      shape: capsule(22, 84, PALETTE.skin, PALETTE.skinStroke, 'top'),
    }),
  );
  put(
    buildObject({
      id: `hand-${side}`,
      name: `${label}手掌`,
      parentId: forearm.id,
      // 腕位于前臂末端；dir 仅用于手指朝向的微调，不影响层级
      local: localAt(0, 84),
      shape: {
        kind: 'polygon',
        points: handPoints(dir),
        fill: PALETTE.hand,
        stroke: PALETTE.skinStroke,
        lineWidth: 2,
      },
    }),
  );
}

function handPoints(dir: number): Vec2[] {
  // 腕部为原点，手掌向 +y 延伸
  const base: Vec2[] = [
    { x: -11, y: 0 },
    { x: 11, y: 0 },
    { x: 12, y: 20 },
    { x: 7 * dir, y: 30 },
    { x: 0, y: 26 },
    { x: -7 * dir, y: 30 },
    { x: -12, y: 20 },
  ];
  return base;
}

function buildLeg(
  put: (o: SceneObject) => SceneObject,
  pelvisId: string,
  side: 'l' | 'r',
  hipX: number,
  hipY: number,
): void {
  const label = side === 'l' ? '左' : '右';
  const thigh = put(
    buildObject({
      id: `thigh-${side}`,
      name: `${label}大腿`,
      parentId: pelvisId,
      local: localAt(hipX, hipY),
      shape: capsule(30, 104, PALETTE.pants, PALETTE.pantsStroke, 'top'),
    }),
  );
  put(
    buildObject({
      id: `shin-${side}`,
      name: `${label}小腿`,
      parentId: thigh.id,
      local: localAt(0, 104),
      shape: capsule(26, 100, PALETTE.pants, PALETTE.pantsStroke, 'top'),
    }),
  );
}
