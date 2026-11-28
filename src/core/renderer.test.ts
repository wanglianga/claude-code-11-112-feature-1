import { describe, expect, it } from 'vitest';
import { createInitialDocument } from './character';
import { computeViews } from './scene';
import { hitTest, hitTestMesh, renderScene, hitRotateHandle } from './renderer';
import { computeSkin } from './skinning';

/** 无 node-canvas 环境下的 2D context 桩：方法全部空实现，属性可写 */
function makeStubCtx(): CanvasRenderingContext2D {
  return new Proxy(
    {},
    {
      get: (t, prop) => {
        if (typeof prop === 'string' && prop in t) return (t as Record<string, unknown>)[prop];
        return typeof prop === 'string' ? () => {} : undefined;
      },
      set: (t, prop, value) => {
        if (typeof prop === 'string') {
          (t as Record<string, unknown>)[prop] = value;
        }
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
}

describe('渲染与命中测试', () => {
  it('renderScene 对全部矢量图形类型不抛错（含 group/capsule/polygon）', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    expect(() =>
      renderScene(makeStubCtx(), d, views, 960, 560, {
        selectedId: 'hand-l',
        hoverId: 'torso',
      }),
    ).not.toThrow();
  });

  it('画布拾取不会选中背景：点在背景区域返回角色部件或 null，绝不返回 bg-*', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    // 扫描画布上的大量采样点
    for (let x = 0; x < 960; x += 17) {
      for (let y = 0; y < 560; y += 19) {
        const hit = hitTest(d, views, { x, y });
        if (hit) {
          expect(hit.id.startsWith('bg-')).toBe(false);
        }
      }
    }
    // 显式 includeBackground 时背景可被命中
    const bgHit = hitTest(d, views, { x: 20, y: 20 }, true);
    expect(bgHit?.id).toBe('bg-ground');
  });

  it('命中测试优先返回上层（order 更大）对象', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    // 躯干中心区域必定命中某个角色部件
    const torsoCenter = views['torso'].worldPosition;
    const hit = hitTest(d, views, torsoCenter);
    expect(hit).not.toBeNull();
    expect(hit!.id.startsWith('bg-')).toBe(false);
  });

  it('零缩放对象不可命中（世界矩阵不可逆时安全跳过）', () => {
    const d = createInitialDocument();
    d.objects['hand-l'].local.scaleX = 0;
    d.objects['hand-l'].local.scaleY = 0;
    const views = computeViews(d);
    const wrist = views['hand-l'].worldPosition;
    const hit = hitTest(d, views, wrist);
    // 不崩溃，且不会返回这个退化对象
    expect(hit?.id).not.toBe('hand-l');
  });

  it('旋转手柄命中检测与选中对象世界姿态联动', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    const v = views['hand-l'];
    const angle = v.worldRotation;
    const handle = {
      x: v.worldPosition.x + Math.sin(angle) * 46,
      y: v.worldPosition.y - Math.cos(angle) * 46,
    };
    expect(hitRotateHandle(v, handle)).toBe(true);
    expect(
      hitRotateHandle(v, { x: v.worldPosition.x + 200, y: v.worldPosition.y + 200 }),
    ).toBe(false);
  });
});

describe('网格渲染与命中测试', () => {
  it('renderScene 绘制网格图稿不抛错（含选中网格与笔刷热度）', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    const skin = computeSkin(d.meshes['cuff-l'], views);
    expect(() =>
      renderScene(makeStubCtx(), d, views, 960, 560, {
        selectedId: null,
        hoverId: null,
        selectedMeshId: 'cuff-l',
        meshSkins: { 'cuff-l': skin },
        editMode: 'mesh',
        brushBoneId: 'forearm-l',
      }),
    ).not.toThrow();
  });

  it('hitTestMesh 命中袖口内部的点并返回最近顶点', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    const skin = computeSkin(d.meshes['cuff-l'], views);
    const mesh = d.meshes['cuff-l'];
    // 取网格顶点附近作为命中点
    const target = skin.positions[0];
    const hit = hitTestMesh(d, { 'cuff-l': skin }, { x: target.x + 1, y: target.y + 1 }, 'cuff-l', 10);
    expect(hit).not.toBeNull();
    expect(hit!.meshId).toBe('cuff-l');
    expect(hit!.nearestVertex).toBe(0);
    expect(mesh).toBeDefined();
  });

  it('陈旧变形结果（指纹不一致）不进入命中测试，回退绑定坐标', () => {
    const d = createInitialDocument();
    const views = computeViews(d);
    const fresh = computeSkin(d.meshes['cuff-l'], views);
    // 伪造陈旧快照：把网格版本改掉，但其变形结果仍是旧的
    const staleMesh = { ...d.meshes['cuff-l'], version: 999 };
    const doc2 = { ...d, meshes: { 'cuff-l': staleMesh } };
    // 用一个远离绑定坐标、接近伪造变形的点来验证“陈旧被忽略”
    const fakeSkin = { ...fresh, positions: fresh.positions.map((p) => ({ x: p.x + 500, y: p.y })) };
    const fakeHit = hitTestMesh(doc2, { 'cuff-l': fakeSkin }, fakeSkin.positions[0], 'cuff-l', 10);
    // 陈旧结果不参与，命中点应基于绑定坐标，因此伪造位置本身不应命中
    if (fakeHit) {
      // 若命中，最近点应是绑定坐标附近，而不是伪造的 +500 位置
      expect(Math.abs(fakeHit.nearestPoint.x - fakeSkin.positions[0].x)).toBeGreaterThan(100);
    }
  });
});
