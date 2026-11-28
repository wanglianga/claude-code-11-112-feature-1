import type { Mat3, Vec2 } from './math2d';

/** 可设置关键帧的局部属性 */
export type AnimatableProp = 'tx' | 'ty' | 'rotation' | 'scaleX' | 'scaleY';

export const ANIMATABLE_PROPS: readonly AnimatableProp[] = [
  'tx',
  'ty',
  'rotation',
  'scaleX',
  'scaleY',
];

export type PropValues = Record<AnimatableProp, number>;

/** 单个时间点上的关键帧：仅记录被显式设置的属性；同一对象同一时刻重复记录即覆盖 */
export interface Keyframe {
  time: number;
  values: Partial<PropValues>;
}

/** 稳定编号的场景对象 */
export interface SceneObject {
  id: string;
  name: string;
  /** 父对象稳定编号；null 表示场景根 */
  parentId: string | null;
  /** 绘制顺序：值小的先画（在下层） */
  order: number;
  /** 局部 TRS：先缩放、再旋转、后平移 */
  local: PropValues;
  /** 关键帧按 time 升序保存 */
  keyframes: Keyframe[];
  /** 过程化矢量图形定义（内置，无外部素材） */
  shape: ShapeDef;
  /** 背景标记：背景独立成根，不受角色躯干移动影响 */
  isBackground?: boolean;
}

export interface SceneDocument {
  /** 文档稳定编号（IndexedDB 主键） */
  docId: string;
  name: string;
  objects: Record<string, SceneObject>;
  /** 根级绘制顺序（对象 id，值小的先画） */
  rootOrder: string[];
  /** 播放时长（秒） */
  duration: number;
  version: number;
  /** 三角网格蒙皮图稿（例如横跨前臂与手掌的袖口），世界坐标独立于对象层级 */
  meshes: Record<string, SkinMesh>;
}

/**
 * 单个顶点的权重表：boneId -> 权重。
 * - dense 模式：包含 SkinMesh.bones 中每一根骨（含权重 0），统一批遍历；
 * - sparse 模式：只保留权重非 0 的骨对，少读少存，但需维护新增影响与归零删除。
 */
export type WeightMap = Record<string, number>;

export type WeightMode = 'dense' | 'sparse';

/** 一根骨在绑定姿态下的世界矩阵与局部 TRS（还原绑定姿态 / 换父后仍可按世界矩阵求解） */
export interface BindBonePose {
  world: Mat3;
  local: PropValues;
}

/**
 * 三角网格蒙皮图稿。
 *
 * 顶点存储的是 **绑定世界坐标**；每根骨的影响为
 *   currentWorld · inverse(bindWorld)
 * 作用于绑定顶点，再按权重加和。绑定静止时该矩阵为 I，顶点还原为原网格。
 * 变形全程使用世界坐标，绝不混入对象局部坐标。
 */
export interface SkinMesh {
  id: string;
  name: string;
  /** 绑定世界坐标（长度与 weights 一致） */
  vertices: Vec2[];
  /** 三角形索引（每项 3 个顶点下标） */
  triangles: Array<[number, number, number]>;
  /** 与 vertices 同序的权重表 */
  weights: WeightMap[];
  weightMode: WeightMode;
  /** 本网格可能影响它的骨（密集表示的固定遍历顺序） */
  bones: string[];
  /** 参与绑定的骨 -> 绑定姿态 */
  bindPose: Record<string, BindBonePose>;
  /** 被画师锁定的骨：笔刷不修改其权重 */
  lockedBones: string[];
  fill: string;
  stroke: string;
  order: number;
  /**
   * 拓扑/权重/绑定版本的单调递增编号。
   * 缓存与命中测试只接受与当前版本一致的变形结果，撤销笔刷后旧结果自然失效。
   */
  version: number;
}

/** 变形后的网格快照（供渲染与命中测试，携带版本与内容指纹防止陈旧结果） */
export interface MeshSkin {
  meshId: string;
  version: number;
  /** 拓扑 + 权重 + 绑定姿态的内容指纹；与当前网格不一致即视为陈旧，不进画布/命中测试 */
  fingerprint: string;
  positions: Vec2[];
  totalWeights: number[];
  /** 全局问题（缺骨 / 绑定不可逆 / 负权 / 权重和不为 1） */
  issues: string[];
  ok: boolean;
  /**
   * 两种权重表示的实读影响项数量（同一份逻辑权重）：
   * - dense：每顶点遍历全部骨 = 顶点数 × 骨数；
   * - sparse：只遍历非零骨权对；
   * - actual：当前网格实际采用的表示所读取的项数。
   */
  readCounts: { dense: number; sparse: number; actual: number };
}

/** 过程化矢量图形：全部坐标定义在对象自身局部坐标系（原点为变换中心） */
export type ShapeDef =
  | { kind: 'ellipse'; rx: number; ry: number; fill: string; stroke?: string; lineWidth?: number }
  | { kind: 'rect'; w: number; h: number; radius?: number; fill: string; stroke?: string; lineWidth?: number }
  | { kind: 'capsule'; w: number; h: number; pivot?: 'center' | 'top'; fill: string; stroke?: string; lineWidth?: number }
  | {
      kind: 'polygon';
      points: Vec2[];
      fill: string;
      stroke?: string;
      lineWidth?: number;
    }
  | {
      kind: 'group';
      fill: string;
      stroke?: string;
      lineWidth?: number;
      children: Array<
        | { shape: Exclude<ShapeDef, { kind: 'group' }>; offset?: Vec2 }
        | { path: Vec2[]; closed: boolean; fill?: string; stroke?: string; lineWidth?: number; offset?: Vec2 }
      >;
    };

/** 运行期计算出的对象视图：局部值 + 世界矩阵 + 世界坐标，供 UI 与测试核对 */
export interface ObjectView {
  id: string;
  name: string;
  parentId: string | null;
  order: number;
  local: PropValues;
  world: Mat3;
  /** 局部原点在世界坐标下的位置 */
  worldPosition: Vec2;
  /** 世界旋转角（连续值，不做最短角归一） */
  worldRotation: number;
  /** 世界缩放（带符号） */
  worldScaleX: number;
  worldScaleY: number;
  isBackground: boolean;
}

export interface HitResult {
  id: string;
  /** 命中点在该对象局部坐标系中的坐标 */
  localPoint: Vec2;
  /** 命中点的世界坐标 */
  worldPoint: Vec2;
}
