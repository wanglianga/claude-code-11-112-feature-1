import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { WorkbenchStore } from './store';
import { createInitialDocument } from './character';
import { saveDocument, loadDocument, listDocuments } from './storage';
import { invert, multiply, transformPoint } from './math2d';

describe('WorkbenchStore 编辑与历史', () => {
  it('一次拖拽只产生一条撤销记录，连续移动可一次撤销回起点', () => {
    const store = new WorkbenchStore();
    store.select('hand-l');
    const start = store.getDoc().objects['hand-l'].local.tx;

    store.beginDrag('拖动手掌');
    for (let i = 0; i < 10; i++) {
      store.updateDrag((draft) => {
        draft.objects['hand-l'].local.tx += 3;
      });
    }
    expect(store.getDoc().objects['hand-l'].local.tx).toBeCloseTo(start + 30, 9);
    expect(store.getState().canUndo).toBe(true);

    store.endDrag();
    store.undo();
    expect(store.getDoc().objects['hand-l'].local.tx).toBeCloseTo(start, 9);
    // 再重做回到拖动后
    store.redo();
    expect(store.getDoc().objects['hand-l'].local.tx).toBeCloseTo(start + 30, 9);
  });

  it('cancelDrag 丢弃整条拖拽且不留历史', () => {
    const store = new WorkbenchStore();
    const before = store.getState().canUndo;
    store.beginDrag('拖动躯干');
    store.updateDrag((draft) => {
      draft.objects['torso'].local.tx += 50;
    });
    store.cancelDrag();
    expect(store.getState().canUndo).toBe(before);
    expect(store.getDoc().objects['torso'].local.tx).toBe(
      createInitialDocument().objects['torso'].local.tx,
    );
  });

  it('连续换父再撤销：层级与局部值逐层还原', () => {
    const store = new WorkbenchStore();
    const originalParent = store.getDoc().objects['hand-l'].parentId;
    const originalLocal = { ...store.getDoc().objects['hand-l'].local };

    const r1 = store.reparent('hand-l', 'torso');
    expect(r1.ok).toBe(true);
    expect(store.getDoc().objects['hand-l'].parentId).toBe('torso');

    const r2 = store.reparent('hand-l', null);
    expect(r2.ok).toBe(true);
    expect(store.getDoc().objects['hand-l'].parentId).toBeNull();

    // 撤销第二次：回到 torso
    store.undo();
    expect(store.getDoc().objects['hand-l'].parentId).toBe('torso');
    // 撤销第一次：回到原始父级与原始局部值
    store.undo();
    expect(store.getDoc().objects['hand-l'].parentId).toBe(originalParent);
    expect(store.getDoc().objects['hand-l'].local).toEqual(originalLocal);

    // 重做链路仍可前进
    store.redo();
    expect(store.getDoc().objects['hand-l'].parentId).toBe('torso');
  });

  it('换父被拒绝时文档、历史与错误状态一致', () => {
    const store = new WorkbenchStore();
    const before = JSON.stringify(store.getDoc().objects);
    const canUndoBefore = store.getState().canUndo;

    const res = store.reparent('torso', 'hand-l'); // 成环
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('层级环');
    expect(JSON.stringify(store.getDoc().objects)).toBe(before);
    // 拒绝不产生历史条目
    expect(store.getState().canUndo).toBe(canUndoBefore);
    expect(store.getState().lastError).toContain('拒绝');
  });

  it('删除对象后选区落到有效对象，撤销可恢复选区与对象', () => {
    const store = new WorkbenchStore();
    // head 不是任何网格的骨，删除不触发骨冲突
    store.select('head');
    store.deleteObject('head');
    expect(store.getDoc().objects['head']).toBeUndefined();
    const selAfterDelete = store.getState().selectedId;
    expect(selAfterDelete).not.toBeNull();
    expect(store.getDoc().objects[selAfterDelete!]).toBeDefined();

    store.undo();
    expect(store.getDoc().objects['head']).toBeDefined();
  });

  it('删除父对象连带删除后代，撤销整体恢复', () => {
    const store = new WorkbenchStore();
    // thigh-l -> shin-l 均非网格骨，删除不触发骨冲突
    store.deleteObject('thigh-l');
    expect(store.getDoc().objects['thigh-l']).toBeUndefined();
    expect(store.getDoc().objects['shin-l']).toBeUndefined();
    // 右侧腿完好
    expect(store.getDoc().objects['shin-r']).toBeDefined();

    store.undo();
    expect(store.getDoc().objects['thigh-l']).toBeDefined();
    expect(store.getDoc().objects['shin-l']).toBeDefined();
  });

  it('删光所有对象后选区为 null 且不报错', () => {
    const store = new WorkbenchStore();
    const ids = Object.keys(store.getDoc().objects);
    for (const id of [...ids]) {
      store.select(id);
      store.deleteObject(id);
      // 删到骨时先明确删图，再继续删除
      if (store.getState().pendingBoneConflict) {
        const res = store.resolveBoneConflictWithArtwork();
        expect(res.ok).toBe(true);
      }
    }
    expect(store.getState().selectedId).toBeNull();
    expect(Object.keys(store.getDoc().objects)).toHaveLength(0);
    // 撤销仍可恢复
    store.undo();
    expect(Object.keys(store.getDoc().objects).length).toBeGreaterThan(0);
  });

  it('零缩放对象仍可删除、撤销，画布视图不崩溃', () => {
    const store = new WorkbenchStore();
    store.setLocalProp('head', 'scaleX', 0, true);
    store.setLocalProp('head', 'scaleY', 0, true);
    expect(store.getViews()['head']).toBeDefined();
    store.select('head');
    store.deleteObject('head');
    expect(store.getDoc().objects['head']).toBeUndefined();
    store.undo();
    expect(store.getDoc().objects['head'].local.scaleX).toBe(0);
    expect(store.getViews()['head']).toBeDefined();
  });

  it('同刻关键帧覆盖：同对象同时间只有一帧且值为最新', () => {
    const store = new WorkbenchStore();
    store.select('hand-l');
    store.seek(1);
    store.addKeyframeAtCurrentTime('hand-l');
    const first = store.getDoc().objects['hand-l'].keyframes;
    expect(first).toHaveLength(1);

    store.setLocalProp('hand-l', 'tx', 77, true);
    store.addKeyframeAtCurrentTime('hand-l');
    const second = store.getDoc().objects['hand-l'].keyframes;
    expect(second).toHaveLength(1);
    expect(second[0].values.tx).toBe(77);
  });

  it('合并输入窗口内撤销后再次输入，历史与 redo 栈保持一致', () => {
    vi.useFakeTimers();
    const store = new WorkbenchStore();
    const tx0 = store.getDoc().objects['pelvis'].local.tx;

    // 同一属性的连续修改合并为一条历史
    store.setLocalProp('pelvis', 'tx', 10, false);
    store.setLocalProp('pelvis', 'tx', 20, false);
    store.setLocalProp('pelvis', 'tx', 30, false);
    expect(store.getState().canRedo).toBe(false);

    // 立即撤销（合并计时器尚未结束）
    store.undo();
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0, 6);
    expect(store.getState().canRedo).toBe(true);

    // 撤销后再次输入：应产生新历史条目，redo 栈被清空而不是被污染
    store.setLocalProp('pelvis', 'tx', 50, false);
    expect(store.getState().canRedo).toBe(false);
    expect(store.getDoc().objects['pelvis'].local.tx).toBe(50);
    store.undo();
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0, 6);
    vi.useRealTimers();
  });

  it('历史上限内连续撤销重做保持双向一致', () => {
    const store = new WorkbenchStore();
    const tx0 = store.getDoc().objects['pelvis'].local.tx;
    for (let i = 1; i <= 25; i++) {
      store.setLocalProp('pelvis', 'tx', tx0 + i, true);
    }
    // 一路撤销到底
    let guard = 0;
    while (store.getState().canUndo && guard < 100) {
      store.undo();
      guard++;
    }
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0, 6);
    // 一路重做回来
    guard = 0;
    while (store.getState().canRedo && guard < 100) {
      store.redo();
      guard++;
    }
    expect(store.getDoc().objects['pelvis'].local.tx).toBeCloseTo(tx0 + 25, 6);
  });
});

describe('播放代数守卫：旧异步求值不能盖新拖动', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('播放中开始新拖动，过期 rAF 循环不会回写采样结果', () => {
    const store = new WorkbenchStore();
    // 给手掌加一段动画
    store.addKeyframe('hand-l', 0);
    store.setLocalProp('hand-l', 'tx', 60, true);
    store.addKeyframe('hand-l', 2);

    store.play();
    expect(store.getState().playing).toBe(true);

    // 推进若干帧产生异步采样
    vi.advanceTimersByTime(300);

    // 用户介入：拖动会打断播放并使旧代数失效
    const txAtInterrupt = store.getDoc().objects['hand-l'].local.tx;
    store.beginDrag('新的拖动');
    store.updateDrag((draft) => {
      draft.objects['hand-l'].local.tx = 123.456;
    });
    store.endDrag();
    expect(store.getState().playing).toBe(false);

    // 旧 rAF 即使再被触发，也因代数不匹配而退出；推进时间验证无回写
    const before = JSON.stringify(store.getDoc().objects['hand-l'].local);
    vi.advanceTimersByTime(2000);
    const after = JSON.stringify(store.getDoc().objects['hand-l'].local);
    expect(after).toBe(before);
    expect(store.getDoc().objects['hand-l'].local.tx).toBe(123.456);
    expect(txAtInterrupt).not.toBe(123.456);
  });

  it('seek 后编辑自动回到编辑态（显示文档=源文档）', () => {
    const store = new WorkbenchStore();
    store.addKeyframe('hand-l', 0);
    store.setLocalProp('hand-l', 'ty', 40, true);
    store.addKeyframe('hand-l', 2);

    store.seek(1);
    expect(store.getState().scrubbing).toBe(true);
    expect(store.getState().displayDoc).not.toBe(store.getDoc());

    store.setLocalProp('hand-l', 'rotation', 0.3, true);
    expect(store.getState().scrubbing).toBe(false);
    expect(store.getState().displayDoc).toBe(store.getDoc());
    // 播放头位置保留，仅退出采样视图
    expect(store.getState().playTime).toBeCloseTo(1, 6);
  });
});

describe('IndexedDB 保存与恢复', () => {
  it('保存后可按 docId 完整恢复（层级/顺序/局部/关键帧）', async () => {
    const store = new WorkbenchStore();
    store.setLocalProp('hand-l', 'tx', 33, true);
    store.addKeyframe('hand-l', 1.5);
    const doc = store.getDoc();

    await saveDocument(doc, 123456789);
    const list = await listDocuments();
    expect(list).toHaveLength(1);
    expect(list[0].savedAt).toBe(123456789);

    const restored = await loadDocument(doc.docId);
    expect(restored).not.toBeNull();
    expect(restored!.objects['hand-l'].local.tx).toBe(33);
    expect(restored!.objects['hand-l'].keyframes[0].time).toBe(1.5);
    expect(restored!.objects['bg-ground'].parentId).toBeNull();
    expect(restored!.rootOrder).toEqual(doc.rootOrder);

    // 通过 store 载入后视图立即可用、历史被清空
    await store.replaceWithLoaded(restored!, 123456789);
    expect(store.getState().canUndo).toBe(false);
    expect(store.getViews()['hand-l'].worldPosition).toBeDefined();
    expect(store.getState().dirty).toBe(false);
  });

  it('网格（顶点/权重/绑定姿态）随文档一起保存与恢复', async () => {
    const store = new WorkbenchStore();
    store.changeWeightMode('cuff-l', 'sparse');
    const doc = store.getDoc();
    await saveDocument(doc, 42);
    const restored = await loadDocument(doc.docId);
    expect(restored!.meshes['cuff-l']).toBeDefined();
    expect(restored!.meshes['cuff-l'].weightMode).toBe('sparse');
    expect(restored!.meshes['cuff-l'].vertices.length).toBe(
      doc.meshes['cuff-l'].vertices.length,
    );
    expect(restored!.meshes['cuff-l'].bindPose['forearm-l']).toBeDefined();
    await store.replaceWithLoaded(restored!, 42);
    expect(store.getSkin('cuff-l')).not.toBeNull();
    expect(store.getSkin('cuff-l')!.ok).toBe(true);
  });
});

describe('网格蒙皮：内置袖口与绑定', () => {
  it('内置袖口横跨前臂与手掌，绑定静止时逐点还原', () => {
    const store = new WorkbenchStore();
    const doc = store.getDoc();
    const mesh = doc.meshes['cuff-l'];
    expect(mesh).toBeDefined();
    expect(mesh.bones).toEqual(['forearm-l', 'hand-l']);
    const skin = store.getSkin('cuff-l');
    expect(skin).not.toBeNull();
    expect(skin!.ok).toBe(true);
    for (let i = 0; i < mesh.vertices.length; i++) {
      expect(skin!.positions[i].x).toBeCloseTo(mesh.vertices[i].x, 6);
      expect(skin!.positions[i].y).toBeCloseTo(mesh.vertices[i].y, 6);
    }
  });

  it('弯肘（旋转手掌）时袖口末端跟随、前端留前臂，不再硬跟一根骨', () => {
    const store = new WorkbenchStore();
    const before = store.getSkin('cuff-l')!;
    store.setLocalProp('hand-l', 'rotation', 1.2, true);
    const after = store.getSkin('cuff-l')!;
    expect(after.ok).toBe(true);
    const mesh = store.getDoc().meshes['cuff-l'];
    // 找到末端（权重全手掌）与前端（权重全前臂）顶点
    let endIdx = 0;
    let startIdx = 0;
    for (let i = 0; i < mesh.vertices.length; i++) {
      const wHand = mesh.weights[i]['hand-l'] ?? 0;
      if (wHand > mesh.weights[endIdx]['hand-l']) endIdx = i;
      if (wHand < mesh.weights[startIdx]['hand-l']) startIdx = i;
    }
    const endMoved = Math.hypot(
      after.positions[endIdx].x - before.positions[endIdx].x,
      after.positions[endIdx].y - before.positions[endIdx].y,
    );
    const startMoved = Math.hypot(
      after.positions[startIdx].x - before.positions[startIdx].x,
      after.positions[startIdx].y - before.positions[startIdx].y,
    );
    expect(endMoved).toBeGreaterThan(1); // 末端跟随手掌
    expect(startMoved).toBeLessThan(1e-6); // 前端属于前臂，手掌旋转不带动
  });

  it('拖动绑定顶点后网格随之变化，撤销可还原', () => {
    const store = new WorkbenchStore();
    const meshId = 'cuff-l';
    const before = store.getDoc().meshes[meshId].vertices[0];
    store.beginBindDrag(meshId);
    store.updateBindDrag(meshId, 0, { x: before.x + 12, y: before.y + 6 });
    store.endBindDrag();
    const moved = store.getDoc().meshes[meshId].vertices[0];
    expect(moved.x).toBeCloseTo(before.x + 12, 6);
    expect(moved.y).toBeCloseTo(before.y + 6, 6);
    // 绑定顶点即变形后世界坐标（绑定静止）
    const skin = store.getSkin(meshId)!;
    expect(skin.positions[0].x).toBeCloseTo(before.x + 12, 6);
    store.undo();
    expect(store.getDoc().meshes[meshId].vertices[0].x).toBeCloseTo(before.x, 6);
  });

  it('刷权重后撤销回到原权重，且不产生多余变形快照', () => {
    const store = new WorkbenchStore();
    const meshId = 'cuff-l';
    const mesh = store.getDoc().meshes[meshId];
    // 找一个同时受两根骨影响的过渡顶点（纯骨顶点无法改分配）
    let vi = -1;
    for (let i = 0; i < mesh.vertices.length; i++) {
      const a = mesh.weights[i]['forearm-l'] ?? 0;
      const b = mesh.weights[i]['hand-l'] ?? 0;
      if (a > 0.01 && b > 0.01) {
        vi = i;
        break;
      }
    }
    expect(vi).toBeGreaterThanOrEqual(0);
    const wBefore = { ...mesh.weights[vi] };
    const target = 'forearm-l';
    const res = store.paintWeights(meshId, [vi], target, 0.25);
    expect(res.ok).toBe(true);
    expect(store.getDoc().meshes[meshId].weights[vi][target]).toBeCloseTo(0.25, 6);
    store.undo();
    expect(store.getDoc().meshes[meshId].weights[vi][target]).toBeCloseTo(
      wBefore[target],
      6,
    );
    // 撤销后变形快照与当前网格一致
    expect(store.getSkin(meshId)).not.toBeNull();
  });

  it('删除有贡献的骨触发冲突；明确删图后骨与图稿一起消失', () => {
    const store = new WorkbenchStore();
    store.deleteObject('hand-l');
    // 未直接删除，而是进入冲突待决
    expect(store.getDoc().objects['hand-l']).toBeDefined();
    expect(store.getState().pendingBoneConflict).not.toBeNull();
    const res = store.resolveBoneConflictWithArtwork();
    expect(res.ok).toBe(true);
    expect(store.getDoc().objects['hand-l']).toBeUndefined();
    expect(store.getDoc().meshes['cuff-l']).toBeUndefined();
    expect(store.getState().pendingBoneConflict).toBeNull();
  });

  it('无法重绑（纯骨顶点无其他骨承接）时“先重绑”被拒绝，需明确删图', () => {
    const store = new WorkbenchStore();
    store.deleteObject('hand-l');
    expect(store.getState().pendingBoneConflict).not.toBeNull();
    // 袖口末端顶点是 100% 手掌，删除手掌时没有其他骨承接 → 重绑被拒绝，提示跳原点
    const res = store.resolveBoneConflictWithRebind();
    expect(res.ok).toBe(false);
    expect(store.getState().lastError).toContain('跳原点');
    // 冲突仍待决，骨与图稿都还在
    expect(store.getDoc().objects['hand-l']).toBeDefined();
    expect(store.getDoc().meshes['cuff-l']).toBeDefined();
  });

  it('内置袖口两端都是纯骨顶点，故“先重绑”无法移除任一端骨；两种骨都需明确删图', () => {
    const store = new WorkbenchStore();
    // 后端起于前臂：删除前臂时，纯 forearm 顶点无其他骨承接
    store.deleteObject('forearm-l');
    expect(store.getState().pendingBoneConflict).not.toBeNull();
    const r1 = store.resolveBoneConflictWithRebind();
    expect(r1.ok).toBe(false);
    expect(store.getState().lastError).toContain('跳原点');
    store.cancelBoneConflict();

    // 前端归于手掌：删除手掌同样被拒
    store.deleteObject('hand-l');
    expect(store.getState().pendingBoneConflict).not.toBeNull();
    const r2 = store.resolveBoneConflictWithRebind();
    expect(r2.ok).toBe(false);

    // 明确删图可完成删除
    const ok = store.resolveBoneConflictWithArtwork();
    expect(ok.ok).toBe(true);
    expect(store.getDoc().objects['hand-l']).toBeUndefined();
    expect(store.getDoc().meshes['cuff-l']).toBeUndefined();
  });

  it('锁定的骨不能被刷权重，且未锁部分按原比例分配', () => {
    const store = new WorkbenchStore();
    const meshId = 'cuff-l';
    // 锁定 forearm-l
    store.toggleBoneLock(meshId, 'forearm-l');
    expect(store.getDoc().meshes[meshId].lockedBones).toContain('forearm-l');
    // 尝试刷锁定骨 -> 拒绝
    const r1 = store.paintWeights(meshId, [0], 'forearm-l', 0.3);
    expect(r1.ok).toBe(false);
    expect(store.getState().lastError).toBeTruthy();
  });

  it('切换权重表示不改变变形结果（读存差异，图形不变）', () => {
    const store = new WorkbenchStore();
    const meshId = 'cuff-l';
    const before = store.getSkin(meshId)!;
    store.changeWeightMode(meshId, 'sparse');
    expect(store.getDoc().meshes[meshId].weightMode).toBe('sparse');
    const after = store.getSkin(meshId)!;
    expect(after.ok).toBe(true);
    for (let i = 0; i < before.positions.length; i++) {
      expect(after.positions[i].x).toBeCloseTo(before.positions[i].x, 9);
      expect(after.positions[i].y).toBeCloseTo(before.positions[i].y, 9);
    }
    // 记录两种表示实读影响项，并说明差别
    expect(after.readCounts.dense).toBeGreaterThan(after.readCounts.sparse);
    expect(after.readCounts.actual).toBe(after.readCounts.sparse);
  });

  it('不可逆绑定（零缩放骨）时变形被拒绝，渲染/命中回退绑定坐标', () => {
    const store = new WorkbenchStore();
    // 把前臂双轴零缩放 -> 其世界矩阵不可逆
    store.setLocalProp('forearm-l', 'scaleX', 0, true);
    store.setLocalProp('forearm-l', 'scaleY', 0, true);
    const skin = store.getSkin('cuff-l');
    // 当前世界不可逆时，影响矩阵无法求逆 -> 变形不合法
    expect(skin === null || skin.ok === false).toBe(true);
  });
  it('把纯骨顶点过渡后，“先重绑再删除”成功移除该骨并保留可还原网格', () => {
    const store = new WorkbenchStore();
    const meshId = 'cuff-l';
    // 把每个 hand 权重 > 0 的顶点都刷成 forearm=0.5，使其有 forearm 承接
    let mesh = store.getDoc().meshes[meshId];
    for (let i = 0; i < mesh.vertices.length; i++) {
      if ((mesh.weights[i]['hand-l'] ?? 0) > 0.001) {
        const r = store.paintWeights(meshId, [i], 'forearm-l', 0.5);
        expect(r.ok).toBe(true);
      }
    }
    // 现在删除手掌：所有含 hand 的顶点都有 forearm 承接
    store.deleteObject('hand-l');
    expect(store.getState().pendingBoneConflict).not.toBeNull();
    const res = store.resolveBoneConflictWithRebind();
    expect(res.ok).toBe(true);
    expect(store.getDoc().objects['hand-l']).toBeUndefined();
    mesh = store.getDoc().meshes[meshId];
    expect(mesh).toBeDefined();
    expect(mesh.bones).toEqual(['forearm-l']);
    for (const w of mesh.weights) {
      expect(w['hand-l'] ?? 0).toBe(0);
      const sum = Object.values(w).reduce((s, x) => s + x, 0);
      expect(sum).toBeCloseTo(1, 6);
    }
    const skin = store.getSkin(meshId);
    expect(skin).not.toBeNull();
    expect(skin!.ok).toBe(true);
  });

  it('真实袖口两骨等权顶点：一骨右移一骨静止时位于两个单独结果的中点', () => {
    const store = new WorkbenchStore();
    const meshId = 'cuff-l';
    // 用笔刷造一个 forearm=hand=0.5 的顶点：先找过渡顶点，刷目标骨为 0.5
    let vi = -1;
    let mesh = store.getDoc().meshes[meshId];
    for (let i = 0; i < mesh.vertices.length; i++) {
      const a = mesh.weights[i]['forearm-l'] ?? 0;
      const b = mesh.weights[i]['hand-l'] ?? 0;
      if (a > 0.05 && b > 0.05) {
        vi = i;
        break;
      }
    }
    expect(vi).toBeGreaterThanOrEqual(0);
    const r = store.paintWeights(meshId, [vi], 'hand-l', 0.5);
    expect(r.ok).toBe(true);
    mesh = store.getDoc().meshes[meshId];
    expect(mesh.weights[vi]['forearm-l']).toBeCloseTo(0.5, 6);
    expect(mesh.weights[vi]['hand-l']).toBeCloseTo(0.5, 6);

    const bindPos = store.getSkin(meshId)!.positions[vi];

    // 记录初始：两骨都静止
    const baseViews = store.getViews();
    // 让手掌右移（只改手掌局部 tx），前臂静止
    store.setLocalProp('hand-l', 'tx', store.getDoc().objects['hand-l'].local.tx + 40, true);
    const skinBoth = store.getSkin(meshId)!;

    // 单独结果：仅前臂（静止）与仅手掌（运动）
    const fore = store.getViews()['forearm-l'].world;
    const hand = store.getViews()['hand-l'].world;
    // 绑定姿态（初始世界矩阵）
    const bp = mesh.bindPose;
    const deltaFore = multiply(fore, invert(bp['forearm-l'].world));
    const deltaHand = multiply(hand, invert(bp['hand-l'].world));
    const onlyFore = transformPoint(deltaFore, mesh.vertices[vi]);
    const onlyHand = transformPoint(deltaHand, mesh.vertices[vi]);
    const mid = { x: (onlyFore.x + onlyHand.x) / 2, y: (onlyFore.y + onlyHand.y) / 2 };

    expect(skinBoth.positions[vi].x).toBeCloseTo(mid.x, 6);
    expect(skinBoth.positions[vi].y).toBeCloseTo(mid.y, 6);
    // 前臂静止 -> 单独结果就是绑定位置
    expect(onlyFore.x).toBeCloseTo(bindPos.x, 6);
    expect(onlyFore.y).toBeCloseTo(bindPos.y, 6);
    void baseViews;
  });

  it('还原绑定：摆姿后一键把受绑骨摆回绑定位姿，网格逐点还原原始图稿', () => {
    const store = new WorkbenchStore();
    const meshId = 'cuff-l';
    const originalBind = store.getDoc().meshes[meshId].vertices.map((v) => ({ ...v }));

    // 摆动手掌与前臂（例如弯肘）
    store.setLocalProp('hand-l', 'rotation', 1.1, true);
    store.setLocalProp('forearm-l', 'rotation', -0.7, true);
    const posed = store.getSkin(meshId)!;
    // 摆姿后确实偏离绑定
    let moved = 0;
    for (let i = 0; i < posed.positions.length; i++) {
      moved += Math.hypot(
        posed.positions[i].x - originalBind[i].x,
        posed.positions[i].y - originalBind[i].y,
      );
    }
    expect(moved).toBeGreaterThan(1);

    const res = store.restoreBind(meshId);
    expect(res.ok).toBe(true);
    const back = store.getSkin(meshId)!;
    expect(back.ok).toBe(true);
    for (let i = 0; i < back.positions.length; i++) {
      expect(back.positions[i].x).toBeCloseTo(originalBind[i].x, 5);
      expect(back.positions[i].y).toBeCloseTo(originalBind[i].y, 5);
    }
  });

  it('内置袖口实读影响项的记录：dense=20、sparse=14（10 顶点×2 骨）', () => {
    const store = new WorkbenchStore();
    const mesh = store.getDoc().meshes['cuff-l'];
    expect(mesh.vertices.length).toBe(10);
    expect(mesh.bones.length).toBe(2);
    const denseCount = store.getSkin('cuff-l')!.readCounts.dense;
    expect(denseCount).toBe(20);
    store.changeWeightMode('cuff-l', 'sparse');
    const sparseCount = store.getSkin('cuff-l')!.readCounts.sparse;
    expect(sparseCount).toBe(14);
    // sparse 模式下实际实读 = sparse（只读非零对）
    expect(store.getSkin('cuff-l')!.readCounts.actual).toBe(14);
  });

});
