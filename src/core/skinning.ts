/**
 * 三角网格蒙皮核心。
 *
 * 约定（与题目要求逐条对应）：
 * 1. 顶点保存的是 **绑定世界坐标**，与对象局部坐标无关；骨骼影响为
 *      currentWorld · inverse(bindWorld)
 *    作用于绑定顶点，再按权重加和（linear blend skinning）。
 * 2. 绑定静止时 currentWorld === bindWorld，影响矩阵退化为单位矩阵，
 *    因此只要权重和恒为 1，网格逐点还原原始图稿。
 * 3. 全程世界坐标，绝不混用对象局部坐标。
 * 4. 两种权重表示（均为同一份逻辑权重）：
 *    - dense（全骨向量）：每个顶点都存 bones 中每一根骨的权重（含 0），
 *      统一笔刷/批遍历简单，但会读写大量无用项；
 *    - sparse（非零骨权对）：只保留非零项，少读少存，但增删影响、归零删除要额外维护。
 *    无论哪种表示都原样保留微小非零权重，绝不因“舍小权重”改变图形。
 */
import {
  invert,
  multiply,
  transformPoint,
  type Mat3,
  type Vec2,
} from './math2d';
import type {
  BindBonePose,
  MeshSkin,
  ObjectView,
  PropValues,
  SkinMesh,
  WeightMap,
  WeightMode,
} from './types';

/** 权重和与 1 的允许误差 */
const WEIGHT_SUM_TOL = 1e-6;
/** 视为“零”的阈值——只用于判断空/非空，绝不用来裁剪微小权重 */
const ZERO_EPS = 1e-12;

export function cloneWeightMap(w: WeightMap): WeightMap {
  return { ...w };
}

/** 非零（影响项）骨权对，按骨 id 排序保证确定顺序 */
export function influencePairs(weights: WeightMap): Array<[string, number]> {
  return Object.entries(weights)
    .filter(([, w]) => Math.abs(w) > ZERO_EPS)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * 把任意权重组写成指定表示：
 * - dense：补齐 bones 中所有骨（缺省 0），并丢弃 bones 之外的键；
 * - sparse：只保留非零项（微小非零也保留，不做任何舍入）。
 */
export function writeWeightMap(
  weights: WeightMap,
  bones: string[],
  mode: WeightMode,
): WeightMap {
  const out: WeightMap = {};
  if (mode === 'dense') {
    for (const bone of bones) out[bone] = weights[bone] ?? 0;
    return out;
  }
  for (const [bone, w] of Object.entries(weights)) {
    if (bones.includes(bone) && Math.abs(w) > ZERO_EPS) out[bone] = w;
  }
  return out;
}

/** 读取权重表的“影响项”数量（即实际遍历的项） */
function storedItemCount(weights: WeightMap): number {
  return Object.keys(weights).length;
}

/**
 * 计算两种表示下同一份逻辑权重的读取项数：
 * dense = 顶点数 × 骨数；sparse = 各顶点非零影响项之和。
 */
export function readCountsOf(mesh: SkinMesh): {
  dense: number;
  sparse: number;
  actual: number;
} {
  let dense = 0;
  let sparse = 0;
  let actual = 0;
  for (const w of mesh.weights) {
    dense += mesh.bones.length;
    sparse += influencePairs(w).length;
    actual += storedItemCount(w);
  }
  return { dense, sparse, actual };
}

/** 稳定的内容指纹：拓扑 + 权重 + 绑定姿态 + 表示方式，用于拒绝陈旧变形结果 */
export function meshFingerprint(mesh: SkinMesh): string {
  const parts: string[] = [];
  parts.push(mesh.weightMode);
  parts.push(`v:${mesh.vertices.map((p) => `${p.x.toFixed(9)},${p.y.toFixed(9)}`).join(';')}`);
  parts.push(`t:${mesh.triangles.map((t) => t.join(',')).join(';')}`);
  parts.push(`b:${mesh.bones.join(',')}`);
  parts.push(`l:${[...mesh.lockedBones].sort().join(',')}`);
  const boneKeys = Object.keys(mesh.bindPose).sort();
  for (const bone of boneKeys) {
    const bp = mesh.bindPose[bone];
    parts.push(`p:${bone}:${bp.world.map((n) => n.toFixed(9)).join(',')}`);
  }
  for (let i = 0; i < mesh.weights.length; i++) {
    const keys = Object.keys(mesh.weights[i]).sort();
    parts.push(
      `w:${i}:${keys.map((k) => `${k}=${mesh.weights[i][k].toFixed(12)}`).join(',')}`,
    );
  }
  return djb2(parts.join('|'));
}

function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36) + ':' + s.length.toString(36);
}

/** 绑定姿态：从当前视图快照骨的世界矩阵与局部 TRS */
export function makeBindPose(
  boneIds: string[],
  views: Record<string, ObjectView>,
): Record<string, BindBonePose> {
  const pose: Record<string, BindBonePose> = {};
  for (const id of boneIds) {
    const view = views[id];
    if (!view) continue;
    pose[id] = {
      world: [...view.world] as Mat3,
      local: cloneProp(view.local),
    };
  }
  return pose;
}

function cloneProp(p: PropValues): PropValues {
  return {
    tx: p.tx,
    ty: p.ty,
    rotation: p.rotation,
    scaleX: p.scaleX,
    scaleY: p.scaleY,
  };
}

/** 校验绑定姿态中每根受影响的骨是否可逆（绑定不可逆则无法还原） */
export function bindMatrixFor(
  mesh: SkinMesh,
  boneId: string,
): Mat3 | null {
  const bp = mesh.bindPose[boneId];
  if (!bp) return null;
  try {
    return invert(bp.world);
  } catch {
    return null;
  }
}

export interface SkinOptions {
  /**
   * 若为 true，即使有问题也返回按公式算出的坐标（供诊断）；
   * 默认 false：出问题时回退为绑定坐标，保证不进入画布的错误结果。
   */
  keepComputedOnError?: boolean;
}

/**
 * 计算蒙皮结果。
 *
 * 逐顶点：
 *   p' = Σ_bone  w_bone · ( currentWorld_bone · inverse(bindWorld_bone) · p )
 *
 * 依赖 currentWorld（来自 views）与绑定世界坐标（mesh.vertices）。
 * 只有权重和为 1、无负权、骨齐全且绑定可逆时，结果才标记 ok，
 * 调用方据此决定是否让其进入画布与命中测试。
 */
export function computeSkin(
  mesh: SkinMesh,
  views: Record<string, ObjectView>,
  options: SkinOptions = {},
): MeshSkin {
  const issues: string[] = [];
  const fingerprint = meshFingerprint(mesh);

  // 预先求每根受影响骨的 “current · inverse(bind)”
  const deltaByBone = new Map<string, Mat3 | null>();
  const influencedBones = new Set<string>();
  for (const w of mesh.weights) {
    for (const [bone, val] of influencePairs(w)) {
      if (Math.abs(val) > ZERO_EPS) influencedBones.add(bone);
    }
  }
  for (const bone of influencedBones) {
    const bp = mesh.bindPose[bone];
    if (!bp) {
      issues.push(`骨 ${bone} 缺少绑定姿态`);
      deltaByBone.set(bone, null);
      continue;
    }
    let invBind: Mat3;
    try {
      invBind = invert(bp.world);
    } catch {
      issues.push(`骨 ${bone} 的绑定世界矩阵不可逆（零缩放），无法还原`);
      deltaByBone.set(bone, null);
      continue;
    }
    const view = views[bone];
    if (!view) {
      issues.push(`骨 ${bone} 已被删除或不在场景中，无法求当前矩阵`);
      deltaByBone.set(bone, null);
      continue;
    }
    // 当前世界矩阵也必须可逆：否则 current·inverse(bind) 会把顶点塌到原点，
    // 这种退化结果同样不允许进入画布与命中测试。
    const det = view.world[0] * view.world[4] - view.world[1] * view.world[3];
    if (Math.abs(det) <= 1e-12) {
      issues.push(`骨 ${bone} 的当前世界矩阵不可逆（零缩放），变形被拒绝`);
      deltaByBone.set(bone, null);
      continue;
    }
    deltaByBone.set(bone, multiply(view.world, invBind));
  }

  const positions: Vec2[] = [];
  const totalWeights: number[] = [];
  for (let i = 0; i < mesh.vertices.length; i++) {
    const bind = mesh.vertices[i];
    const pairs = influencePairs(mesh.weights[i]);
    let ax = 0;
    let ay = 0;
    let total = 0;
    for (const [bone, w] of pairs) {
      if (w < -ZERO_EPS) {
        issues.push(`顶点 ${i} 含负权（${bone}=${w}）`);
      }
      total += w;
      const delta = deltaByBone.get(bone);
      if (!delta) continue; // 问题已在上面记录
      const tp = transformPoint(delta, bind);
      ax += w * tp.x;
      ay += w * tp.y;
    }
    totalWeights.push(total);
    if (Math.abs(total - 1) > WEIGHT_SUM_TOL) {
      issues.push(
        `顶点 ${i} 权重和为 ${total.toFixed(6)}（应为 1，否则绑定静止时无法还原）`,
      );
    }
    positions.push({ x: ax, y: ay });
  }

  const ok = issues.length === 0;
  const safePositions =
    ok || options.keepComputedOnError
      ? positions
      : mesh.vertices.map((p) => ({ x: p.x, y: p.y }));

  return {
    meshId: mesh.id,
    version: mesh.version,
    fingerprint,
    positions: safePositions,
    totalWeights,
    issues: dedupe(issues),
    ok,
    readCounts: readCountsOf(mesh),
  };
}

function dedupe(arr: string[]): string[] {
  return [...new Set(arr)];
}

/** 陈旧结果判定：只有与当前网格内容指纹一致、版本匹配的变形才可用 */
export function isSkinCurrent(mesh: SkinMesh, skin: MeshSkin | undefined): boolean {
  if (!skin) return false;
  return skin.fingerprint === meshFingerprint(mesh) && skin.version === mesh.version;
}

// ---------------------------------------------------------------------------
// 笔刷
// ---------------------------------------------------------------------------

export interface BrushResult {
  ok: boolean;
  mesh?: SkinMesh;
  reason?: string;
}

export interface BrushOptions {
  /** 目标权重（绝对），0..1 */
  target: number;
  /** 骨锁定集合；缺省用 mesh.lockedBones */
  lockedBones?: string[];
}

/**
 * 计算单顶点在刷目标骨到 target 后的新权重表（不修改原网格）。
 *
 * 规则（与题目一致）：
 * - 被锁定的骨权重固定不动；锁定骨权重和 > 1 直接拒绝。
 * - 目标骨必须未锁定；目标权重必须在 [0, 1] 且不超过剩余额度。
 * - 剩余额度 = 1 - 锁定骨权重和 - 目标权重，按“其他未锁骨的原始权重比例”分配。
 * - 若其他未锁骨全部为 0 却仍有剩余额度 → 拒绝（不能猜测性地补到别的骨）。
 */
export function computeVertexBrush(
  mesh: SkinMesh,
  vi: number,
  boneId: string,
  target: number,
  locked: Set<string>,
): { ok: true; map: WeightMap } | { ok: false; reason: string } {
  if (vi < 0 || vi >= mesh.vertices.length) {
    return { ok: false, reason: `顶点下标越界：${vi}` };
  }
  const current = mesh.weights[vi];
  let lockedSum = 0;
  for (const bone of locked) {
    if (bone === boneId) continue;
    lockedSum += current[bone] ?? 0;
  }
  if (lockedSum > 1 + WEIGHT_SUM_TOL) {
    return {
      ok: false,
      reason: `顶点 ${vi} 已锁定骨权重和 ${lockedSum.toFixed(4)} 超过 1`,
    };
  }
  const remaining = 1 - lockedSum - target;
  if (remaining < -WEIGHT_SUM_TOL) {
    return {
      ok: false,
      reason: `顶点 ${vi} 目标权重 ${target} 加锁定 ${lockedSum.toFixed(4)} 超过 1`,
    };
  }

  const otherUnlocked = mesh.bones.filter((b) => b !== boneId && !locked.has(b));
  const otherSum = otherUnlocked.reduce((s, b) => s + (current[b] ?? 0), 0);

  if (remaining > WEIGHT_SUM_TOL && otherSum <= ZERO_EPS) {
    return {
      ok: false,
      reason: `顶点 ${vi} 除目标骨外的未锁骨权重全为 0，但仍有剩余额度 ${remaining.toFixed(
        4,
      )}，无法在不猜补其他骨的前提下分配`,
    };
  }
  const map: WeightMap = cloneWeightMap(current);
  for (const b of otherUnlocked) {
    const base = current[b] ?? 0;
    map[b] = otherSum > ZERO_EPS ? (base / otherSum) * remaining : 0;
  }
  if (remaining <= WEIGHT_SUM_TOL) {
    for (const b of otherUnlocked) map[b] = 0;
  }
  map[boneId] = target;
  return { ok: true, map: writeWeightMap(map, mesh.bones, mesh.weightMode) };
}

/**
 * 对给定顶点集合、给定骨刷绝对权重。
 * 任一顶点不满足即整笔拒绝，文档不变。
 */
export function applyWeightBrush(
  mesh: SkinMesh,
  vertexIndices: number[],
  boneId: string,
  options: BrushOptions,
): BrushResult {
  if (vertexIndices.length === 0) {
    return { ok: false, reason: '没有选中任何顶点' };
  }
  if (!mesh.bones.includes(boneId)) {
    return { ok: false, reason: `骨 ${boneId} 不在此网格的骨骼集合中` };
  }
  const locked = new Set(options.lockedBones ?? mesh.lockedBones);
  if (locked.has(boneId)) {
    return { ok: false, reason: `骨 ${boneId} 已锁定，不能刷权重` };
  }
  const target = options.target;
  if (!Number.isFinite(target) || target < -ZERO_EPS || target > 1 + ZERO_EPS) {
    return { ok: false, reason: `目标权重 ${target} 超出 [0,1]` };
  }
  if (target < 0) {
    return { ok: false, reason: '权重不能为负' };
  }

  const next = cloneMesh(mesh);
  const newMaps: WeightMap[] = next.weights.map((w) => cloneWeightMap(w));
  for (const vi of vertexIndices) {
    const res = computeVertexBrush(next, vi, boneId, target, locked);
    if (!res.ok) return { ok: false, reason: res.reason };
    newMaps[vi] = res.map;
  }

  next.weights = newMaps;
  next.version = mesh.version + 1;
  const validation = validateMesh(next);
  if (!validation.ok) {
    return { ok: false, reason: `刷权重后校验失败：${validation.issues.join('；')}` };
  }
  return { ok: true, mesh: next };
}

function cloneMesh(mesh: SkinMesh): SkinMesh {
  return {
    ...mesh,
    vertices: mesh.vertices.map((p) => ({ x: p.x, y: p.y })),
    triangles: mesh.triangles.map((t) => [...t] as [number, number, number]),
    weights: mesh.weights.map(cloneWeightMap),
    bones: [...mesh.bones],
    lockedBones: [...mesh.lockedBones],
    bindPose: cloneBindPose(mesh.bindPose),
  };
}

function cloneBindPose(pose: Record<string, BindBonePose>): Record<string, BindBonePose> {
  const out: Record<string, BindBonePose> = {};
  for (const [k, v] of Object.entries(pose)) {
    out[k] = { world: [...v.world] as Mat3, local: cloneProp(v.local) };
  }
  return out;
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

export interface ValidationResult {
  ok: boolean;
  issues: string[];
}

/** 网格整体校验：拓扑、权重和、负权、绑定可逆性 */
export function validateMesh(mesh: SkinMesh): ValidationResult {
  const issues: string[] = [];
  const V = mesh.vertices.length;
  if (V === 0) issues.push('网格没有顶点');
  for (const tri of mesh.triangles) {
    if (tri.length !== 3) issues.push('三角形索引长度不为 3');
    for (const idx of tri) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= V) {
        issues.push(`三角形引用了越界顶点 ${idx}`);
      }
    }
  }
  for (let i = 0; i < mesh.weights.length; i++) {
    const pairs = influencePairs(mesh.weights[i]);
    let sum = 0;
    for (const [bone, w] of pairs) {
      if (w < -ZERO_EPS) issues.push(`顶点 ${i} 骨 ${bone} 为负权 ${w}`);
      sum += w;
      if (!mesh.bones.includes(bone)) {
        issues.push(`顶点 ${i} 引用了不在骨骼集合中的骨 ${bone}`);
      }
      if (!mesh.bindPose[bone]) {
        issues.push(`顶点 ${i} 的骨 ${bone} 缺少绑定姿态`);
      } else {
        if (!bindMatrixFor(mesh, bone)) {
          issues.push(`骨 ${bone} 的绑定世界矩阵不可逆`);
        }
      }
    }
    if (Math.abs(sum - 1) > WEIGHT_SUM_TOL) {
      issues.push(`顶点 ${i} 权重和为 ${sum.toFixed(6)}，应为 1`);
    }
  }
  if (mesh.weights.length !== V) issues.push('权重表长度与顶点数不一致');
  return { ok: issues.length === 0, issues: dedupe(issues) };
}

// ---------------------------------------------------------------------------
// 绑定 / 重绑 / 换网格表示
// ---------------------------------------------------------------------------

/**
 * 还原绑定姿态：把顶点恢复到绑定世界坐标（即原始图稿）。
 * 由于 computeSkin 在绑定静止时本就还原，这里显式返回一份几何副本，供 UI 预览。
 */
export function restoreBindVertices(mesh: SkinMesh): Vec2[] {
  return mesh.vertices.map((p) => ({ x: p.x, y: p.y }));
}

/**
 * 重绑：把当前变形后的世界坐标烘焙为新的绑定顶点，
 * 并以当前骨世界矩阵重新记录绑定姿态。
 *
 * - 任何参与绑定的骨其当前世界矩阵不可逆 → 拒绝（不可逆绑定不能进画布）；
 * - 顶点权重和不为 1 → 拒绝（否则重绑后仍无法还原）；
 * - 成功后绑定静止时即还原“当前形态”，可继续在此基础上编辑。
 */
export function rebindMesh(
  mesh: SkinMesh,
  views: Record<string, ObjectView>,
): BrushResult {
  const current = computeSkin(mesh, views, { keepComputedOnError: false });
  if (!current.ok) {
    return { ok: false, reason: `无法重绑：${current.issues.join('；')}` };
  }
  const next = cloneMesh(mesh);
  next.vertices = current.positions.map((p) => ({ x: p.x, y: p.y }));
  for (const bone of Object.keys(mesh.bindPose)) {
    const view = views[bone];
    if (!view) {
      return { ok: false, reason: `无法重绑：骨 ${bone} 不在场景中` };
    }
    // 当前世界矩阵必须可逆，才能作为新的绑定矩阵
    try {
      invert(view.world);
    } catch {
      return { ok: false, reason: `无法重绑：骨 ${bone} 当前世界矩阵不可逆（零缩放）` };
    }
    next.bindPose[bone] = {
      world: [...view.world] as Mat3,
      local: view.local ? cloneProp(view.local) : cloneProp(mesh.bindPose[bone].local),
    };
  }
  next.version = mesh.version + 1;
  const validation = validateMesh(next);
  if (!validation.ok) {
    return { ok: false, reason: `重绑后校验失败：${validation.issues.join('；')}` };
  }
  return { ok: true, mesh: next };
}

/**
 * 删除某骨前解析其在网格中的贡献：
 * 把该骨的权重按“其他受影响骨原始权重比例”分摊出去，再重绑。
 * - 没有其他骨可承接（其余全 0）→ 拒绝（不能猜测性补到别的骨 / 不能让顶点跳原点）。
 */
export function resolveBoneRemoval(
  mesh: SkinMesh,
  boneId: string,
  views: Record<string, ObjectView>,
): BrushResult {
  if (!mesh.bones.includes(boneId)) {
    return { ok: true, mesh: cloneMesh(mesh) };
  }
  const next = cloneMesh(mesh);
  const remainingBones = next.bones.filter((b) => b !== boneId);
  next.bones = remainingBones;
  delete next.bindPose[boneId];
  next.lockedBones = next.lockedBones.filter((b) => b !== boneId);

  const newWeights: WeightMap[] = [];
  for (let i = 0; i < next.weights.length; i++) {
    const map = cloneWeightMap(next.weights[i]);
    const removed = map[boneId] ?? 0;
    delete map[boneId];
    if (Math.abs(removed) > ZERO_EPS) {
      const others = influencePairs(map);
      const otherSum = others.reduce((s, [, w]) => s + w, 0);
      if (otherSum <= ZERO_EPS) {
        return {
          ok: false,
          reason: `顶点 ${i} 的贡献骨 ${boneId} 无法移除：没有其他骨承接其权重 ${removed.toFixed(
            4,
          )}（否则会跳原点）。请先重绑或直接删除该图稿。`,
        };
      }
      for (const [b, w] of others) {
        map[b] = w + (removed * w) / otherSum;
      }
    }
    newWeights.push(writeWeightMap(map, remainingBones, next.weightMode));
  }
  next.weights = newWeights;

  // 以当前骨姿态重绑（剩余骨不能有不可逆世界矩阵）
  const reload = rebindMesh({ ...next, bindPose: { ...next.bindPose } }, views);
  if (!reload.ok) return reload;
  return reload;
}

/** 切换权重表示：逻辑权重不变，仅改变存储形式（不丢失微小非零权重） */
export function setWeightMode(mesh: SkinMesh, mode: WeightMode): SkinMesh {
  if (mesh.weightMode === mode) return mesh;
  const next = cloneMesh(mesh);
  next.weightMode = mode;
  next.weights = next.weights.map((w) => writeWeightMap(w, next.bones, mode));
  next.version = mesh.version + 1;
  return next;
}

/** 拖动绑定顶点：返回更新后的网格（绑定世界坐标） */
export function setBindVertex(mesh: SkinMesh, index: number, world: Vec2): SkinMesh {
  if (index < 0 || index >= mesh.vertices.length) return mesh;
  const next = cloneMesh(mesh);
  next.vertices[index] = { x: world.x, y: world.y };
  next.version = mesh.version + 1;
  return next;
}
