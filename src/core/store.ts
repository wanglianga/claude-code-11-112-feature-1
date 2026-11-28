import { sampleDocument, upsertKeyframe, removeKeyframe } from './animation';
import {
  computeViews,
  reparentPreserveWorld,
  trsToValues,
  CycleError,
  defaultLocal,
} from './scene';
import {
  decomposeTRS,
  invert,
  multiply,
  SingularMatrixError,
  ShearUnsupportedError,
} from './math2d';
import {
  createInitialDocument,
} from './character';
import {
  applyWeightBrush,
  computeSkin,
  isSkinCurrent,
  makeBindPose,
  rebindMesh,
  resolveBoneRemoval,
  setBindVertex,
  setWeightMode,
  validateMesh,
} from './skinning';
import type {
  AnimatableProp,
  MeshSkin,
  ObjectView,
  SceneDocument,
  SceneObject,
  ShapeDef,
  WeightMode,
} from './types';

interface HistoryEntry {
  label: string;
  doc: SceneDocument;
}

export interface StoreState {
  /** 编辑源文档：播放采样不会修改它 */
  doc: SceneDocument;
  /** 画布实际展示的文档（播放/拖动时间轴时为采样副本） */
  displayDoc: SceneDocument;
  views: Record<string, ObjectView>;
  selectedId: string | null;
  hoverId: string | null;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  playing: boolean;
  playTime: number;
  /** 时间轴被拖动/求值过（displayDoc 是采样结果），此时编辑会回到编辑态 */
  scrubbing: boolean;
  lastError: string | null;
  lastSavedAt: number | null;
  dirty: boolean;
  revision: number;
  /** 当前选中的网格（无则为 null） */
  selectedMeshId: string | null;
  /** 画布交互模式：对象编辑 / 网格编辑 */
  editMode: 'objects' | 'mesh';
  /** 网格笔刷当前作用的骨 */
  brushBoneId: string | null;
  /** 笔刷目标权重（绝对），0..1 */
  brushTarget: number;
  /** 每个网格的变形结果（含版本与指纹），只接受与当前网格一致的结果 */
  meshes: Record<string, MeshSkin>;
  /** 删除有贡献骨前的待决冲突（等待用户重绑或删图） */
  pendingBoneConflict: BoneConflict | null;
}

/** 删除骨时与网格贡献冲突的待决信息 */
export interface BoneConflict {
  objectId: string;
  objectName: string;
  /** 受影响的网格及其中该骨的权重名额 */
  affected: Array<{ meshId: string; meshName: string; vertexCount: number }>;
}

const HISTORY_LIMIT = 120;

type Listener = () => void;

let objectCounter = 0;
function newObjectId(): string {
  objectCounter += 1;
  return `obj-${Date.now().toString(36)}-${objectCounter}`;
}

function clone(doc: SceneDocument): SceneDocument {
  const c = structuredClone(doc);
  // 兼容旧存档：缺失 meshes 字段的文档补空表
  if (!c.meshes) c.meshes = {};
  return c;
}

export class WorkbenchStore {
  private doc: SceneDocument;
  private displayDoc: SceneDocument;
  private views: Record<string, ObjectView>;
  private past: HistoryEntry[] = [];
  private future: HistoryEntry[] = [];
  private selectedId: string | null = null;
  private hoverId: string | null = null;
  private playing = false;
  private playTime = 0;
  private scrubbing = false;
  private lastError: string | null = null;
  private lastSavedAt: number | null = null;
  private dirty = false;
  private revision = 0;
  private selectedMeshId: string | null = null;
  private editMode: 'objects' | 'mesh' = 'objects';
  private brushBoneId: string | null = null;
  private brushTarget = 0.5;
  private meshes: Record<string, MeshSkin> = {};
  private pendingBoneConflict: BoneConflict | null = null;
  /** 网格拖拽手势：一次手势一条历史 */
  private meshGesture: { label: string; base: SceneDocument } | null = null;
  private listeners = new Set<Listener>();
  /** useSyncExternalStore 要求 getSnapshot 引用稳定，状态对象缓存到下次 emit */
  private cachedState: StoreState | null = null;

  /** 播放代数：每次停止/新编辑 +1，旧 rAF 循环发现代数过期即退出 */
  private playGeneration = 0;
  private rafId: number | null = null;
  private playStartedAt = 0;
  private playBaseTime = 0;

  /** 拖拽/连续输入合并：期间只保留一条历史，快照为拖拽开始时的文档 */
  private transient: { label: string; base: SceneDocument } | null = null;
  /** 同键连续修改的合并窗口（数字输入框） */
  private coalesce: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;

  constructor(initial?: SceneDocument) {
    this.doc = initial ? clone(initial) : createInitialDocument();
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    const first = Object.values(this.doc.objects)
      .filter((o) => !o.isBackground)
      .sort((a, b) => a.order - b.order)[0];
    this.selectedId = first?.id ?? null;
    this.recomputeMeshes();
    const firstMesh = Object.values(this.doc.meshes).sort((a, b) => a.order - b.order)[0];
    this.selectedMeshId = firstMesh?.id ?? null;
    this.brushBoneId = firstMesh?.bones[0] ?? null;
  }

  // ---------- 订阅 ----------
  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private emit(): void {
    this.revision += 1;
    this.cachedState = null;
    this.listeners.forEach((l) => l());
  }

  getRevision(): number {
    return this.revision;
  }

  getState(): StoreState {
    if (!this.cachedState) {
      this.cachedState = this.buildState();
    }
    return this.cachedState;
  }

  private buildState(): StoreState {
    return {
      doc: this.doc,
      displayDoc: this.displayDoc,
      views: this.views,
      selectedId: this.selectedId,
      hoverId: this.hoverId,
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
      undoLabel: this.past.at(-1)?.label ?? null,
      redoLabel: this.future.at(-1)?.label ?? null,
      playing: this.playing,
      playTime: this.playTime,
      scrubbing: this.scrubbing,
      lastError: this.lastError,
      lastSavedAt: this.lastSavedAt,
      dirty: this.dirty,
      revision: this.revision,
      selectedMeshId: this.selectedMeshId,
      editMode: this.editMode,
      brushBoneId: this.brushBoneId,
      brushTarget: this.brushTarget,
      meshes: this.meshes,
      pendingBoneConflict: this.pendingBoneConflict,
    };
  }

  getDoc(): SceneDocument {
    return this.doc;
  }

  getViews(): Record<string, ObjectView> {
    return this.views;
  }

  dismissError(): void {
    this.lastError = null;
    this.emit();
  }

  // ---------- 基础变更管道 ----------
  /**
   * 所有文档修改的唯一入口。
   * mutator 直接改写结构化克隆出的草稿；非 transient 修改压入一条历史。
   */
  private mutate(
    label: string,
    mutator: (draft: SceneDocument) => void,
    mode: 'commit' | 'coalesce' = 'commit',
    coalesceKey?: string,
  ): void {
    // 任何编辑都使旧的异步播放求值失效
    this.interruptPlayback();

    if (mode === 'coalesce' && coalesceKey) {
      if (!this.coalesce || this.coalesce.key !== coalesceKey) {
        this.pushHistory(label, clone(this.doc));
        this.coalesce = {
          key: coalesceKey,
          timer: setTimeout(() => this.endCoalesce(), 900),
        };
      } else {
        clearTimeout(this.coalesce.timer);
        this.coalesce.timer = setTimeout(() => this.endCoalesce(), 900);
      }
      const draft = clone(this.doc);
      mutator(draft);
      this.applyDraft(draft);
      return;
    }

    const draft = clone(this.doc);
    mutator(draft);
    this.pushHistory(label, clone(this.doc));
    this.applyDraft(draft);
  }

  private endCoalesce(): void {
    this.coalesce = null;
  }

  /** 撤销/重做/拖拽切换时终止输入合并，避免旧合并条目污染 redo 栈 */
  private clearCoalesce(): void {
    if (this.coalesce) {
      clearTimeout(this.coalesce.timer);
      this.coalesce = null;
    }
  }

  private pushHistory(label: string, snapshot: SceneDocument): void {
    this.past.push({ label, doc: snapshot });
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
  }

  private applyDraft(draft: SceneDocument): void {
    draft.version += 1;
    this.doc = draft;
    // 编辑后回到编辑态视图（播放/拖动时间轴的采样结果不再有效）；
    // 播放头时间保留，方便在同一时刻反复覆盖关键帧
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  /**
   * 重算全部网格的变形快照。
   * 每个快照都带当前网格的内容指纹与版本；只有与当前网格一致的变形才被接受
   * （撤销笔刷、换网格表示、删除骨等改变网格的编辑都会让旧快照自然失效）。
   */
  private recomputeMeshes(): void {
    const next: Record<string, MeshSkin> = {};
    for (const [id, mesh] of Object.entries(this.displayDoc.meshes)) {
      const skin = computeSkin(mesh, this.views);
      // 二次确认：指纹/版本与当前网格一致才收录（防止并发/陈旧路径写入）
      if (isSkinCurrent(mesh, skin)) {
        next[id] = skin;
      }
    }
    this.meshes = next;
    // 选区修复：选中的网格若已不存在，落到第一个可用网格
    if (this.selectedMeshId && !this.doc.meshes[this.selectedMeshId]) {
      this.selectedMeshId =
        Object.values(this.doc.meshes).sort((a, b) => a.order - b.order)[0]?.id ?? null;
    }
    if (this.brushBoneId && this.selectedMeshId) {
      const m = this.doc.meshes[this.selectedMeshId];
      if (m && !m.bones.includes(this.brushBoneId)) {
        this.brushBoneId = m.bones[0] ?? null;
      }
    }
    if (!this.brushBoneId && this.selectedMeshId) {
      this.brushBoneId = this.doc.meshes[this.selectedMeshId]?.bones[0] ?? null;
    }
  }

  /** 当前网格的变形结果（仅当与网格一致时返回，否则 null） */
  getSkin(meshId: string): MeshSkin | null {
    const mesh = this.displayDoc.meshes[meshId];
    if (!mesh) return null;
    const skin = this.meshes[meshId];
    return isSkinCurrent(mesh, skin) ? skin : null;
  }

  /** 选区修复：对象被删除/撤销消失后，选区落到父级或最近的存活对象 */
  private repairSelection(): void {
    if (this.selectedId && this.doc.objects[this.selectedId]) return;
    const remaining = Object.values(this.doc.objects).sort(
      (a, b) => a.order - b.order,
    );
    const nonBg = remaining.filter((o) => !o.isBackground);
    this.selectedId = (nonBg[0] ?? remaining[0])?.id ?? null;
  }

  // ---------- 拖拽（一次手势一条撤销） ----------
  beginDrag(label: string): void {
    if (this.transient) this.endDrag();
    this.transient = { label, base: clone(this.doc) };
    this.pushHistory(label, this.transient.base);
    this.interruptPlayback();
  }

  updateDrag(mutator: (draft: SceneDocument) => void): void {
    if (!this.transient) {
      // 容错：没有 begin 也能工作，按普通提交处理
      this.mutate('拖拽修改', mutator);
      return;
    }
    const draft = clone(this.doc);
    mutator(draft);
    draft.version += 1;
    this.doc = draft;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  endDrag(): void {
    this.transient = null;
  }

  cancelDrag(): void {
    if (!this.transient) return;
    const base = this.transient.base;
    this.transient = null;
    // 撤销掉拖拽开始时压入的那条历史并恢复文档
    this.past.pop();
    this.doc = base;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.repairSelection();
    this.emit();
  }

  // ---------- 撤销/重做 ----------
  undo(): void {
    if (this.transient) this.endDrag();
    const entry = this.past.pop();
    if (!entry) return;
    this.clearCoalesce();
    this.interruptPlayback();
    this.future.push({ label: entry.label, doc: clone(this.doc) });
    this.doc = clone(entry.doc);
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  redo(): void {
    if (this.transient) this.endDrag();
    const entry = this.future.pop();
    if (!entry) return;
    this.clearCoalesce();
    this.interruptPlayback();
    this.past.push({ label: entry.label, doc: clone(this.doc) });
    this.doc = clone(entry.doc);
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.repairSelection();
    this.dirty = true;
    this.emit();
  }

  // ---------- 选择 ----------
  select(id: string | null): void {
    if (id !== null && !this.doc.objects[id]) return;
    this.selectedId = id;
    this.emit();
  }

  setHover(id: string | null): void {
    if (this.hoverId === id) return;
    this.hoverId = id;
    this.emit();
  }

  // ---------- 对象编辑 ----------
  setLocalProp(id: string, prop: AnimatableProp, value: number, commit = true): void {
    if (!commit) {
      this.mutate(
        `修改${prop}`,
        (draft) => {
          const o = draft.objects[id];
          if (o) o.local[prop] = value;
        },
        'coalesce',
        `${id}:${prop}`,
      );
      return;
    }
    this.mutate(`修改${prop}`, (draft) => {
      const o = draft.objects[id];
      if (o) o.local[prop] = value;
    });
  }

  /**
   * 换父：默认留住当时世界姿态，以新父逆矩阵求局部 TRS。
   * 成环 / 新父不可逆 / 结果含剪切时拒绝，文档与原层级保持不变并返回原因。
   */
  reparent(objectId: string, newParentId: string | null): { ok: boolean; reason?: string } {
    if (!this.doc.objects[objectId]) return { ok: false, reason: '被移动对象不存在' };
    try {
      const result = reparentPreserveWorld(this.doc, objectId, newParentId, this.views);
      this.mutate(
        newParentId === null ? '移到根层级' : `换父到 ${this.doc.objects[newParentId]?.name ?? newParentId}`,
        (draft) => {
          const o = draft.objects[objectId];
          o.parentId = result.parentId;
          o.local = result.local;
          if (result.parentId === null) {
            if (!draft.rootOrder.includes(objectId)) {
              draft.rootOrder.push(objectId);
            }
          } else {
            const idx = draft.rootOrder.indexOf(objectId);
            if (idx >= 0) draft.rootOrder.splice(idx, 1);
          }
        },
      );
      return { ok: true };
    } catch (err) {
      const reason = explainReparentError(err);
      this.lastError = reason;
      this.emit();
      return { ok: false, reason };
    }
  }

  deleteObject(id: string): void {
    const target = this.doc.objects[id];
    if (!target) return;

    // 收集删除集合（自身 + 后代）
    const doomed = this.collectSubtreeIds(this.doc, id);

    // 删除有贡献的骨前必须“先重绑或明确删图”，不能静默让顶点跳原点
    const conflicts = this.findBoneConflicts(doomed);
    if (conflicts.length > 0) {
      this.pendingBoneConflict = {
        objectId: id,
        objectName: target.name,
        affected: conflicts,
      };
      this.emit();
      return;
    }

    this.performDelete(id, doomed);
  }

  /** 收集自身与所有后代 id */
  private collectSubtreeIds(doc: SceneDocument, id: string): string[] {
    const seen = new Set<string>();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const o of Object.values(doc.objects)) {
        if (o.parentId === cur) stack.push(o.id);
      }
    }
    return [...seen];
  }

  /** 找出这些将被删除的对象中，是否有网格把它当作有贡献的骨 */
  private findBoneConflicts(
    objectIds: string[],
  ): Array<{ meshId: string; meshName: string; vertexCount: number }> {
    const set = new Set(objectIds);
    const out: Array<{ meshId: string; meshName: string; vertexCount: number }> = [];
    for (const mesh of Object.values(this.doc.meshes)) {
      let count = 0;
      for (const w of mesh.weights) {
        for (const [bone, val] of Object.entries(w)) {
          if (Math.abs(val) > 1e-12 && set.has(bone)) {
            count += 1;
            break;
          }
        }
      }
      if (count > 0) {
        out.push({ meshId: mesh.id, meshName: mesh.name, vertexCount: count });
      }
    }
    return out;
  }

  private performDelete(id: string, doomed: string[]): void {
    const target = this.doc.objects[id];
    if (!target) return;
    const fallback =
      (target.parentId && this.doc.objects[target.parentId]?.id) ||
      Object.values(this.doc.objects)
        .filter((o) => o.id !== id && !o.isBackground)
        .sort((a, b) => a.order - b.order)[0]?.id ||
      null;
    const dead = new Set(doomed);
    this.mutate(`删除 ${target.name}`, (draft) => {
      for (const d of dead) delete draft.objects[d];
      draft.rootOrder = draft.rootOrder.filter((rid) => !dead.has(rid));
    });
    this.selectedId = fallback;
    this.repairSelection();
    this.emit();
  }

  // ---------- 删除骨冲突：重绑后删除 / 明确删图 ----------

  /** 拒绝该操作，清除待决冲突 */
  cancelBoneConflict(): void {
    this.pendingBoneConflict = null;
    this.emit();
  }

  /**
   * 选项 A：先重绑再删除。
   * 把待删骨的权重按其他骨原比例分摊，并以当前形态重绑，再删除对象。
   * 若无法移除（没有别的骨承接）则拒绝并保留冲突，提示改用“明确删图”。
   */
  resolveBoneConflictWithRebind(): { ok: boolean; reason?: string } {
    const conflict = this.pendingBoneConflict;
    if (!conflict) return { ok: false, reason: '没有待处理的冲突' };
    const doomed = this.collectSubtreeIds(this.doc, conflict.objectId);

    // 先在草稿上对受影响网格做重绑（沿用当前视图）
    const draft = clone(this.doc);
    for (const entry of conflict.affected) {
      for (const boneId of doomed) {
        if (!draft.meshes[entry.meshId].bones.includes(boneId)) continue;
        const res = resolveBoneRemoval(
          draft.meshes[entry.meshId],
          boneId,
          this.views,
        );
        if (!res.ok || !res.mesh) {
          if (res.reason) this.lastError = res.reason;
          this.emit();
          return { ok: false, reason: res.reason };
        }
        draft.meshes[entry.meshId] = res.mesh;
      }
    }
    // 重绑成功：删除对象并落地网格
    const dead = new Set(doomed);
    this.mutate(`重绑并删除 ${conflict.objectName}`, (d2) => {
      for (const [mid, m] of Object.entries(draft.meshes)) d2.meshes[mid] = m;
      for (const d of dead) delete d2.objects[d];
      d2.rootOrder = d2.rootOrder.filter((rid) => !dead.has(rid));
    });
    this.pendingBoneConflict = null;
    this.selectedId = null;
    this.repairSelection();
    this.emit();
    return { ok: true };
  }

  /** 选项 B：明确删除（受影响的）图稿，再删除对象 */
  resolveBoneConflictWithArtwork(): { ok: boolean; reason?: string } {
    const conflict = this.pendingBoneConflict;
    if (!conflict) return { ok: false, reason: '没有待处理的冲突' };
    const doomed = this.collectSubtreeIds(this.doc, conflict.objectId);
    const dead = new Set(doomed);
    const meshesToDrop = new Set(conflict.affected.map((a) => a.meshId));
    this.mutate(`删除 ${conflict.objectName} 及其图稿`, (draft) => {
      for (const mid of meshesToDrop) delete draft.meshes[mid];
      for (const d of dead) delete draft.objects[d];
      draft.rootOrder = draft.rootOrder.filter((rid) => !dead.has(rid));
    });
    this.pendingBoneConflict = null;
    this.selectedId = null;
    this.repairSelection();
    this.emit();
    return { ok: true };
  }

  // ---------- 网格编辑 ----------

  selectMesh(id: string | null): void {
    if (id !== null && !this.doc.meshes[id]) return;
    this.selectedMeshId = id;
    if (id) {
      const mesh = this.doc.meshes[id];
      if (!this.brushBoneId || !mesh.bones.includes(this.brushBoneId)) {
        this.brushBoneId = mesh.bones.find((b) => !mesh.lockedBones.includes(b)) ?? null;
      }
    }
    this.emit();
  }

  setEditMode(mode: 'objects' | 'mesh'): void {
    this.editMode = mode;
    this.emit();
  }

  setBrushBone(id: string | null): void {
    this.brushBoneId = id;
    this.emit();
  }

  setBrushTarget(t: number): void {
    this.brushTarget = Math.max(0, Math.min(1, t));
    this.emit();
  }

  /** 锁定/解锁某骨权重（锁定后笔刷不修改该骨） */
  toggleBoneLock(meshId: string, boneId: string): void {
    const mesh = this.doc.meshes[meshId];
    if (!mesh || !mesh.bones.includes(boneId)) return;
    this.mutate('切换骨锁定', (draft) => {
      const m = draft.meshes[meshId];
      if (m.lockedBones.includes(boneId)) {
        m.lockedBones = m.lockedBones.filter((b) => b !== boneId);
      } else {
        m.lockedBones = [...m.lockedBones, boneId];
      }
      m.version += 1;
    });
    // 锁定的骨不能再作为刷子目标
    if (this.brushBoneId === boneId) {
      const m = this.doc.meshes[meshId];
      this.brushBoneId = m.bones.find((b) => !m.lockedBones.includes(b)) ?? null;
    }
    this.emit();
  }

  /**
   * 对一组顶点刷绝对权重（单次提交）。整笔原子：任一顶点不满足即整笔拒绝，
   * 文档与历史保持不变，并以 lastError 说明原因。
   */
  paintWeights(
    meshId: string,
    vertexIndices: number[],
    boneId: string,
    target: number,
  ): { ok: boolean; reason?: string } {
    const mesh = this.doc.meshes[meshId];
    if (!mesh) return { ok: false, reason: '网格不存在' };
    const res = applyWeightBrush(mesh, vertexIndices, boneId, { target });
    if (!res.ok || !res.mesh) {
      const reason = res.reason ?? '刷权重被拒绝';
      this.lastError = reason;
      this.emit();
      return { ok: false, reason };
    }
    const updated = res.mesh;
    this.mutate(`刷权重 ${boneId}`, (draft) => {
      draft.meshes[meshId] = updated;
    });
    this.emit();
    return { ok: true };
  }

  /** 一次性设置某顶点的绑定世界坐标 */
  moveBindVertex(meshId: string, index: number, world: { x: number; y: number }): void {
    const mesh = this.doc.meshes[meshId];
    if (!mesh) return;
    const updated = setBindVertex(mesh, index, world);
    this.mutate('拖动绑定顶点', (draft) => {
      draft.meshes[meshId] = updated;
    });
  }

  // 绑定顶点拖拽手势：一次手势一条历史
  beginBindDrag(meshId: string): void {
    if (this.meshGesture) this.endBindDrag();
    this.meshGesture = { label: '拖动绑定顶点', base: clone(this.doc) };
    this.pushHistory('拖动绑定顶点', this.meshGesture.base);
    this.interruptPlayback();
    void meshId;
  }

  updateBindDrag(meshId: string, index: number, world: { x: number; y: number }): void {
    const mesh = this.doc.meshes[meshId];
    if (!mesh) return;
    const updated = setBindVertex(mesh, index, world);
    const draft = clone(this.doc);
    draft.meshes[meshId] = updated;
    draft.version += 1;
    this.doc = draft;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.dirty = true;
    this.emit();
  }

  endBindDrag(): void {
    this.meshGesture = null;
  }

  cancelBindDrag(): void {
    if (!this.meshGesture) return;
    const base = this.meshGesture.base;
    this.meshGesture = null;
    this.past.pop();
    this.doc = base;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.emit();
  }

  /**
   * 还原绑定：把参与绑定的骨恢复到绑定时的**世界姿态**，使网格逐点还原为原始图稿。
   *
   * 逐根骨（按层级由根到叶）求 局部 = inverse(当前父世界) · 绑定世界，再 TRS 分解，
   * 因此即便祖先被移动，也能把受绑骨精确摆回绑定位姿。若该补偿矩阵不可逆或含剪切、
   * 无法用 TRS 表达，则整次还原被拒绝并说明原因（不写半套结果）。
   */
  restoreBind(meshId: string): { ok: boolean; reason?: string } {
    const mesh = this.doc.meshes[meshId];
    if (!mesh) return { ok: false, reason: '网格不存在' };
    const draft = clone(this.doc);

    // 依据对象层级计算每根受绑骨的深度，根优先
    const depthOf = (id: string): number => {
      let d = 0;
      let cur = draft.objects[id]?.parentId ?? null;
      let guard = 0;
      while (cur && guard < 1000) {
        d += 1;
        cur = draft.objects[cur]?.parentId ?? null;
        guard += 1;
      }
      return d;
    };
    const bones = [...mesh.bones].sort((a, b) => depthOf(a) - depthOf(b));

    for (const bone of bones) {
      const obj = draft.objects[bone];
      const bp = mesh.bindPose[bone];
      if (!obj || !bp) continue;
      // 用当前草稿重算视图：前面骨已摆回，子骨据此求新的局部
      const views = computeViews(draft);
      const parentWorld = obj.parentId ? views[obj.parentId]?.world : null;
      let localMat;
      try {
        localMat = parentWorld ? multiply(invert(parentWorld), bp.world) : bp.world;
      } catch {
        const reason = `还原绑定被拒绝：骨 ${bone} 的父级世界矩阵不可逆（零缩放），无法求回绑定位姿`;
        this.lastError = reason;
        this.emit();
        return { ok: false, reason };
      }
      let trs;
      try {
        trs = decomposeTRS(localMat);
      } catch (err) {
        const reason = `还原绑定被拒绝：骨 ${bone} 回绑定位姿需要剪切分解（${err instanceof Error ? err.message : String(err)}）`;
        this.lastError = reason;
        this.emit();
        return { ok: false, reason };
      }
      obj.local = trsToValues(trs);
    }

    this.mutate(`还原绑定 ${mesh.name}`, (target) => {
      for (const bone of bones) {
        target.objects[bone].local = { ...draft.objects[bone].local };
      }
    });
    this.recomputeMeshes();
    const skin = this.getSkin(meshId);
    if (!skin || !skin.ok) {
      this.lastError = `还原绑定后仍有问题：${skin?.issues.join('；') ?? '网格不存在'}`;
      this.emit();
      return { ok: false, reason: this.lastError };
    }
    this.emit();
    return { ok: true };
  }

  /** 以当前形态重绑：烘焙当前世界坐标为新绑定顶点，刷新绑定姿态 */
  rebind(meshId: string): { ok: boolean; reason?: string } {
    const mesh = this.doc.meshes[meshId];
    if (!mesh) return { ok: false, reason: '网格不存在' };
    const res = rebindMesh(mesh, this.views);
    if (!res.ok || !res.mesh) {
      this.lastError = res.reason ?? '重绑被拒绝';
      this.emit();
      return { ok: false, reason: res.reason };
    }
    const updated = res.mesh;
    this.mutate(`重绑 ${mesh.name}`, (draft) => {
      draft.meshes[meshId] = updated;
    });
    this.emit();
    return { ok: true };
  }

  /** 切换权重表示（dense 全骨向量 / sparse 非零骨权对），逻辑权重不变 */
  changeWeightMode(meshId: string, mode: WeightMode): void {
    const mesh = this.doc.meshes[meshId];
    if (!mesh || mesh.weightMode === mode) return;
    const updated = setWeightMode(mesh, mode);
    this.mutate(`切换权重表示→${mode}`, (draft) => {
      draft.meshes[meshId] = updated;
    });
    this.emit();
  }

  /** 删除单个网格图稿（明确删图） */
  deleteMesh(meshId: string): void {
    if (!this.doc.meshes[meshId]) return;
    this.mutate('删除网格图稿', (draft) => {
      delete draft.meshes[meshId];
    });
    if (this.selectedMeshId === meshId) this.selectedMeshId = null;
    this.recomputeMeshes();
    this.emit();
  }

  /** 校验当前网格（供 UI/测试展示） */
  validateMeshById(meshId: string): { ok: boolean; issues: string[] } {
    const mesh = this.doc.meshes[meshId];
    return mesh ? validateMesh(mesh) : { ok: false, issues: ['网格不存在'] };
  }

  /** 重新记录若干骨的绑定姿态（例如换父后使绑定与新层级一致） */
  rebindBones(meshId: string, boneIds?: string[]): void {
    const mesh = this.doc.meshes[meshId];
    if (!mesh) return;
    const targets = boneIds ?? mesh.bones;
    this.mutate('更新绑定姿态', (draft) => {
      const m = draft.meshes[meshId];
      const pose = makeBindPose(targets, this.views);
      for (const [b, p] of Object.entries(pose)) m.bindPose[b] = p;
      m.version += 1;
    });
    this.emit();
  }

  duplicateObject(id: string): void {
    const src = this.doc.objects[id];
    if (!src) return;
    this.mutate(`复制 ${src.name}`, (draft) => {
      const newId = newObjectId();
      const maxOrder = Math.max(-1, ...Object.values(draft.objects).map((o) => o.order));
      const copy: SceneObject = structuredClone(src);
      copy.id = newId;
      copy.name = `${src.name} 副本`;
      copy.parentId = src.parentId;
      copy.order = maxOrder + 1;
      // 副本错位摆放，避免完全重叠
      copy.local = { ...copy.local, tx: copy.local.tx + 24, ty: copy.local.ty + 24 };
      copy.keyframes = [];
      draft.objects[newId] = copy;
      if (copy.parentId === null) draft.rootOrder.push(newId);
      this.selectedId = newId;
    });
  }

  addShape(kind: 'ellipse' | 'rect' | 'polygon'): void {
    this.mutate('添加矢量部件', (draft) => {
      const id = newObjectId();
      const maxOrder = Math.max(-1, ...Object.values(draft.objects).map((o) => o.order));
      const shape: ShapeDef =
        kind === 'ellipse'
          ? { kind: 'ellipse', rx: 28, ry: 28, fill: '#9b8cf4', stroke: '#5d4fc0', lineWidth: 2 }
          : kind === 'rect'
            ? { kind: 'rect', w: 56, h: 56, radius: 8, fill: '#7cc98f', stroke: '#3f8f55', lineWidth: 2 }
            : {
                kind: 'polygon',
                points: [
                  { x: 0, y: -30 },
                  { x: 28, y: 22 },
                  { x: -28, y: 22 },
                ],
                fill: '#f0b35e',
                stroke: '#b57623',
                lineWidth: 2,
              };
      const parentId = this.selectedId && draft.objects[this.selectedId]
        ? draft.objects[this.selectedId].id
        : null;
      const obj: SceneObject = {
        id,
        name: `自定义${kind === 'ellipse' ? '椭圆' : kind === 'rect' ? '矩形' : '三角'}`,
        parentId,
        order: maxOrder + 1,
        local: { ...defaultLocal(), tx: 480, ty: 300 },
        keyframes: [],
        shape,
      };
      draft.objects[id] = obj;
      if (parentId === null) draft.rootOrder.push(id);
      this.selectedId = id;
    });
  }

  /** 同级绘制顺序上移/下移（order 小的先画、在下层） */
  reorder(id: string, dir: 'up' | 'down'): void {
    const obj = this.doc.objects[id];
    if (!obj) return;
    const siblings = Object.values(this.doc.objects)
      .filter((o) => o.parentId === obj.parentId)
      .sort((a, b) => a.order - b.order);
    const idx = siblings.findIndex((o) => o.id === id);
    const swapWith = dir === 'up' ? siblings[idx - 1] : siblings[idx + 1];
    if (!swapWith) return;
    this.mutate(dir === 'up' ? '上移图层' : '下移图层', (draft) => {
      const a = draft.objects[id];
      const b = draft.objects[swapWith.id];
      const tmp = a.order;
      a.order = b.order;
      b.order = tmp;
      if (a.parentId === null) {
        draft.rootOrder = Object.values(draft.objects)
          .filter((o) => o.parentId === null)
          .sort((x, y) => x.order - y.order)
          .map((o) => o.id);
      }
    });
  }

  rename(id: string, name: string): void {
    this.mutate('重命名', (draft) => {
      const o = draft.objects[id];
      if (o) o.name = name;
    });
  }

  // ---------- 关键帧 ----------
  addKeyframe(id: string, time: number): void {
    const obj = this.doc.objects[id];
    if (!obj) return;
    const values = { ...obj.local };
    this.mutate(`添加关键帧 @${time.toFixed(2)}s`, (draft) => {
      draft.objects[id] = upsertKeyframe(draft.objects[id], time, values);
    });
  }

  /** 在当前播放/拖动时间处为选中对象写入关键帧（同刻覆盖） */
  addKeyframeAtCurrentTime(id: string): void {
    this.addKeyframe(id, this.playTime);
  }

  removeKeyframeAt(id: string, time: number): void {
    this.mutate(`删除关键帧 @${time.toFixed(2)}s`, (draft) => {
      draft.objects[id] = removeKeyframe(draft.objects[id], time);
    });
  }

  setDuration(duration: number): void {
    if (!(duration > 0)) return;
    this.mutate('修改时长', (draft) => {
      draft.duration = duration;
    });
  }

  // ---------- 播放 / 时间轴 ----------
  private interruptPlayback(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.playGeneration += 1;
    if (this.playing) {
      this.playing = false;
    }
  }

  play(): void {
    if (this.playing) return;
    // 从当前时间继续；已到结尾则从头开始
    if (this.playTime >= this.doc.duration) this.playTime = 0;
    this.playing = true;
    this.playGeneration += 1;
    const gen = this.playGeneration;
    this.playBaseTime = this.playTime;
    this.playStartedAt = performance.now();

    const tick = (now: number): void => {
      // 工程版守卫：代数过期（新拖动/新编辑/暂停）的旧循环立即退出，
      // 绝不能让旧的异步求值覆盖新状态
      if (gen !== this.playGeneration) return;
      const elapsed = (now - this.playStartedAt) / 1000;
      const t = Math.min(this.playBaseTime + elapsed, this.doc.duration);
      this.applySample(t);
      if (t >= this.doc.duration) {
        this.playing = false;
        this.rafId = null;
        this.emit();
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
    this.emit();
  }

  pause(): void {
    if (!this.playing) return;
    this.interruptPlayback();
    this.emit();
  }

  /** 停止并回到编辑态（源文档局部值） */
  stop(): void {
    this.interruptPlayback();
    this.playTime = 0;
    this.scrubbing = false;
    this.displayDoc = this.doc;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.emit();
  }

  seek(time: number): void {
    this.interruptPlayback();
    const t = Math.min(Math.max(time, 0), this.doc.duration);
    this.playTime = t;
    this.scrubbing = true;
    this.applySample(t);
  }

  private applySample(t: number): void {
    this.playTime = t;
    this.displayDoc = sampleDocument(this.doc, t);
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.emit();
  }

  // ---------- 持久化 ----------
  markSaved(savedAt: number): void {
    this.lastSavedAt = savedAt;
    this.dirty = false;
    this.emit();
  }

  async replaceWithLoaded(doc: SceneDocument, savedAt: number): Promise<void> {
    this.interruptPlayback();
    this.past = [];
    this.future = [];
    this.transient = null;
    this.doc = clone(doc);
    this.displayDoc = this.doc;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(this.displayDoc);
    this.recomputeMeshes();
    this.lastSavedAt = savedAt;
    this.dirty = false;
    this.repairSelection();
    this.emit();
  }

  resetToInitial(): void {
    this.interruptPlayback();
    const fresh = createInitialDocument();
    this.past = [];
    this.future = [];
    this.transient = null;
    this.doc = fresh;
    this.displayDoc = fresh;
    this.scrubbing = false;
    this.playTime = 0;
    this.views = computeViews(fresh);
    this.recomputeMeshes();
    this.dirty = true;
    this.repairSelection();
    this.emit();
  }
}

function explainReparentError(err: unknown): string {
  if (err instanceof CycleError) {
    return '已拒绝换父：目标父级是该对象的后代，会形成层级环，原层级已保留。';
  }
  if (err instanceof SingularMatrixError) {
    return '已拒绝换父：新父级链上存在零缩放（世界矩阵不可逆），无法求逆得到局部值，原层级已保留。';
  }
  if (err instanceof ShearUnsupportedError) {
    return '已拒绝换父：保留世界姿态所需的局部变换含剪切分量，本工具仅支持平移/旋转/缩放分解，原层级已保留。';
  }
  return `已拒绝换父：${err instanceof Error ? err.message : String(err)}，原层级已保留。`;
}
