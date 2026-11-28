import { describe, expect, it } from 'vitest';
import {
  applyWeightBrush,
  computeSkin,
  computeVertexBrush,
  meshFingerprint,
  readCountsOf,
  rebindMesh,
  resolveBoneRemoval,
  setWeightMode,
  validateMesh,
  isSkinCurrent,
} from './skinning';
import {
  identity,
  localMatrix,
  translation,
  type Mat3,
  type Vec2,
} from './math2d';
import type { BindBonePose, SkinMesh } from './types';

/**
 * 构造一个最小测试网格：两个骨 A、B，一个四边形（两个三角形）。
 * 绑定姿态均为单位矩阵（绑定世界坐标 = 原始坐标），便于精确断言。
 */
function makeMesh(partial?: Partial<SkinMesh>): SkinMesh {
  const bindIdentity: Record<string, BindBonePose> = {
    A: { world: identity(), local: { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
    B: { world: identity(), local: { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
  };
  const vertices: Vec2[] = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 10 },
    { x: 0, y: 10 },
  ];
  return {
    id: 'm',
    name: '测试网格',
    vertices,
    triangles: [
      [0, 1, 2],
      [0, 2, 3],
    ],
    weights: [
      { A: 1, B: 0 },
      { A: 1, B: 0 },
      { A: 0, B: 1 },
      { A: 0, B: 1 },
    ],
    weightMode: 'dense',
    bones: ['A', 'B'],
    bindPose: bindIdentity,
    lockedBones: [],
    fill: '#fff',
    stroke: '#000',
    order: 0,
    version: 1,
    ...partial,
  };
}

/** 绑定静止（视图矩阵 = 绑定矩阵）的视图 */
function identityViews(): Record<string, { world: Mat3; local: SkinMesh['bindPose'][string]['local'] }> {
  const local = { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 };
  return {
    A: { world: identity(), local },
    B: { world: identity(), local },
  };
}

/** 把精简视图补全为 computeSkin 需要的形状（仅用 world 字段） */
function asViews(v: Record<string, { world: Mat3 }>): never {
  return v as never;
}

describe('绑定世界坐标 + 世界矩阵乘绑定逆（题目公式）', () => {
  it('绑定静止时逐点还原原始网格', () => {
    const mesh = makeMesh();
    const skin = computeSkin(mesh, asViews(identityViews()));
    expect(skin.ok).toBe(true);
    for (let i = 0; i < mesh.vertices.length; i++) {
      expect(skin.positions[i].x).toBeCloseTo(mesh.vertices[i].x, 9);
      expect(skin.positions[i].y).toBeCloseTo(mesh.vertices[i].y, 9);
    }
  });

  it('骨按 currentWorld · inverse(bindWorld) 作用于绑定顶点，全程世界坐标', () => {
    const mesh = makeMesh();
    // B 骨绑定在世界原点，当前平移 (30, 0)；A 绑定/当前都在原点（静止）
    const views = asViews({
      A: { world: identity() },
      B: { world: translation(30, 0) },
    });
    const skin = computeSkin(mesh, views);
    expect(skin.ok).toBe(true);
    // 顶点 0、1 全 A：不动
    expect(skin.positions[0]).toEqual({ x: 0, y: 0 });
    expect(skin.positions[1]).toEqual({ x: 10, y: 0 });
    // 顶点 2、3 全 B：跟随 +30
    expect(skin.positions[2].x).toBeCloseTo(40, 9);
    expect(skin.positions[3].x).toBeCloseTo(30, 9);
  });

  it('绑定矩阵非单位时也能正确：current · inverse(bind) 抵消绑定偏移', () => {
    // 骨 A 绑定在世界 (100,0)，当前移到 (130,0)，等价于整体 +30
    const mesh = makeMesh({
      bindPose: {
        A: {
          world: translation(100, 0),
          local: { tx: 100, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 },
        },
        B: {
          world: translation(200, 0),
          local: { tx: 200, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 },
        },
      },
    });
    const views = asViews({
      A: { world: translation(130, 0) },
      B: { world: translation(200, 0) },
    });
    const skin = computeSkin(mesh, views);
    expect(skin.ok).toBe(true);
    // 全 A 的顶点应整体 +30
    expect(skin.positions[0].x).toBeCloseTo(30, 9);
    expect(skin.positions[1].x).toBeCloseTo(40, 9);
    // 全 B 的顶点不动（current==bind）
    expect(skin.positions[2].x).toBeCloseTo(10, 9);
  });
});

describe('两骨等权：结果必须落在两个单独结果的中点', () => {
  it('一骨右移、一骨静止，50/50 顶点是两单独结果的精确中点', () => {
    // 顶点 0 权重 A=0.5, B=0.5（两骨等权）
    const mesh = makeMesh({
      weights: [
        { A: 0.5, B: 0.5 },
        { A: 1, B: 0 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    // A 静止，B 右移 (40, 0)
    const views = asViews({
      A: { world: identity() },
      B: { world: translation(40, 0) },
    });

    // 单独结果：仅 A 影响的点 -> p；仅 B 影响的点 -> p + (40,0)
    const p = mesh.vertices[0];
    const onlyA = { x: p.x, y: p.y };
    const onlyB = { x: p.x + 40, y: p.y };

    const skin = computeSkin(mesh, views);
    expect(skin.ok).toBe(true);
    const mid = { x: (onlyA.x + onlyB.x) / 2, y: (onlyA.y + onlyB.y) / 2 };
    expect(skin.positions[0].x).toBeCloseTo(mid.x, 9);
    expect(skin.positions[0].y).toBeCloseTo(mid.y, 9);
    // 显式校验中点 = 20
    expect(skin.positions[0].x).toBeCloseTo(20, 9);
  });

  it('任意 50/50 组合，无论哪个骨运动，都落在中点', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.5, B: 0.5 },
        { A: 1, B: 0 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    // B 右移 40；A 静止
    const p = mesh.vertices[0];
    const skin = computeSkin(
      mesh,
      asViews({ A: { world: identity() }, B: { world: translation(40, 0) } }),
    );
    // 单独 A 的结果即 p，单独 B 的结果即 p+40
    const midX = (p.x + (p.x + 40)) / 2;
    expect(skin.positions[0].x).toBeCloseTo(midX, 9);
  });
});

describe('全权移到运动骨：完全跟随', () => {
  it('权重全给运动的 B 骨，顶点严格等于 B 单独变换结果', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    const views = asViews({ A: { world: identity() }, B: { world: translation(25, -15) } });
    const skin = computeSkin(mesh, views);
    expect(skin.ok).toBe(true);
    for (let i = 0; i < mesh.vertices.length; i++) {
      expect(skin.positions[i].x).toBeCloseTo(mesh.vertices[i].x + 25, 9);
      expect(skin.positions[i].y).toBeCloseTo(mesh.vertices[i].y - 15, 9);
    }
  });
});

describe('笔刷：按原比例分配剩余额度 / 锁定 / 拒绝', () => {
  it('未锁骨按原比例分剩余额度，锁定骨保持不变', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.6, B: 0.4 },
        { A: 0.6, B: 0.4 },
        { A: 0.6, B: 0.4 },
        { A: 0.6, B: 0.4 },
      ],
      bones: ['A', 'B', 'C'],
      bindPose: {
        ...makeMesh().bindPose,
        C: { world: identity(), local: { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
      },
    });
    // C 从 0 刷到 0.5：剩余 0.5 按 A:B = 0.6:0.4 比例分配
    const res = applyWeightBrush(mesh, [0], 'C', { target: 0.5 });
    expect(res.ok).toBe(true);
    const w = res.mesh!.weights[0];
    expect(w.C).toBeCloseTo(0.5, 9);
    expect(w.A).toBeCloseTo(0.5 * 0.6, 9);
    expect(w.B).toBeCloseTo(0.5 * 0.4, 9);
    expect(w.A + w.B + w.C).toBeCloseTo(1, 9);
  });

  it('锁定骨权重不被笔刷修改；未锁部分按原比例分配', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.3, B: 0.7 },
        { A: 0.3, B: 0.7 },
        { A: 0.3, B: 0.7 },
        { A: 0.3, B: 0.7 },
      ],
    });
    // 锁定 A；把 B 刷到 0.4 -> A 保持 0.3，剩余给… B 是目标骨；A 锁定，故 A 保持
    const res = applyWeightBrush(mesh, [0], 'B', { target: 0.4, lockedBones: ['A'] });
    // 目标 B=0.4，锁定 A=0.3，剩余 0.3 无其他未锁骨 -> 应被拒绝（剩余额度无处分配）
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('剩余额度');
  });

  it('锁定骨权重和 > 1 时整笔拒绝', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.7, B: 0.3 },
        { A: 0.7, B: 0.3 },
        { A: 0.7, B: 0.3 },
        { A: 0.7, B: 0.3 },
      ],
    });
    // 锁定 A、B（和=1.0）；目标骨不存在于未锁集合，用另一骨 C
    const mesh2: SkinMesh = {
      ...mesh,
      bones: ['A', 'B', 'C'],
      bindPose: {
        ...mesh.bindPose,
        C: { world: identity(), local: { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
      },
      weights: mesh.weights.map((w) => ({ ...w, C: 0 })),
    };
    // 锁定 A、B（和=1），把 C 刷到 0.2 -> 目标+锁定 > 1，拒绝
    const res = applyWeightBrush(mesh2, [0], 'C', { target: 0.2, lockedBones: ['A', 'B'] });
    expect(res.ok).toBe(false);
  });

  it('未锁骨全为 0 却仍有剩余额度 -> 整笔拒绝（不猜补其他骨）', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
      bones: ['A', 'B', 'C'],
      bindPose: {
        ...makeMesh().bindPose,
        C: { world: identity(), local: { tx: 0, ty: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
      },
    });
    // 锁定 B；把 A 刷到 0.4：锁定 B=1，目标+锁定>1，先拒绝；
    // 改锁 B 且 B 权重设为 0 情景：把顶点设为纯 B，然后锁 B，刷 C=0.3 剩余 0.7 无骨承接
    const meshC = {
      ...mesh,
      weights: mesh.weights.map(() => ({ A: 0, B: 0, C: 1 })),
    };
    // 锁 C（=1），目标 A=0.3 -> 目标+锁定 > 1 拒绝
    const r1 = applyWeightBrush(meshC, [0], 'A', { target: 0.3, lockedBones: ['C'] });
    expect(r1.ok).toBe(false);

    // 构造：锁 B=0，A、C 都 0，把 A 刷到 0.3 -> 剩余 0.7 无未锁非零骨承接
    const meshD: SkinMesh = {
      ...mesh,
      weights: mesh.weights.map(() => ({ A: 0, B: 0, C: 0 })),
    };
    const r2 = applyWeightBrush(meshD, [0], 'A', { target: 0.3 });
    expect(r2.ok).toBe(false);
    expect(r2.reason).toContain('全为 0');
  });

  it('目标骨被锁定不可刷；目标权重越界/负数拒绝', () => {
    const mesh = makeMesh();
    const locked = applyWeightBrush(mesh, [0], 'A', { target: 0.5, lockedBones: ['A'] });
    expect(locked.ok).toBe(false);
    const neg = applyWeightBrush(mesh, [0], 'A', { target: -0.1 });
    expect(neg.ok).toBe(false);
    const over = applyWeightBrush(mesh, [0], 'A', { target: 1.5 });
    expect(over.ok).toBe(false);
  });

  it('整笔原子：多顶点中任一失败则全部不修改', () => {
    // 顶点 2/3 是纯 B；锁 B 后刷 A，顶点会因剩余额度无处分配而失败
    const mesh = makeMesh();
    const res = applyWeightBrush(mesh, [0, 2], 'A', { target: 0.5, lockedBones: ['B'] });
    expect(res.ok).toBe(false);
    // 原网格不变
    expect(mesh.weights[0]).toEqual({ A: 1, B: 0 });
    expect(mesh.version).toBe(1);
  });

  it('computeVertexBrush 对单一顶点的分配与 applyWeightBrush 一致', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.6, B: 0.4 },
        { A: 0.6, B: 0.4 },
        { A: 0.6, B: 0.4 },
        { A: 0.6, B: 0.4 },
      ],
    });
    const r = computeVertexBrush(mesh, 0, 'A', 0.2, new Set<string>());
    expect(r.ok).toBe(true);
    if (r.ok) {
      // 目标 A=0.2，剩余 0.8 全给 B（唯一其他未锁骨）
      expect(r.map.A).toBeCloseTo(0.2, 9);
      expect(r.map.B).toBeCloseTo(0.8, 9);
    }
  });
});

describe('微小权重原样保留，不改变图形', () => {
  it('dense->sparse->dense 保留 1e-6 级非零权重，绝不裁掉', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.999999, B: 0.000001 },
        { A: 1, B: 0 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    const sparse = setWeightMode(mesh, 'sparse');
    // 顶点 0 的 B 微权重必须保留
    expect(sparse.weights[0].B).toBeCloseTo(0.000001, 12);
    const back = setWeightMode(sparse, 'dense');
    expect(back.weights[0].B).toBeCloseTo(0.000001, 12);
    expect(back.weights[0].A).toBeCloseTo(0.999999, 12);
  });

  it('微小权重参与变形计算（不被当作 0）', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.999999, B: 0.000001 },
        { A: 1, B: 0 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    // B 右移 1e6，微小权重也应贡献约 1 像素
    const skin = computeSkin(
      mesh,
      asViews({ A: { world: identity() }, B: { world: translation(1e6, 0) } }),
    );
    expect(skin.positions[0].x).toBeCloseTo(0.999999 * 0 + 0.000001 * 1e6, 6);
  });
});

describe('dense 与 sparse 两种表示的读取量', () => {
  it('dense 实读 = 顶点数×骨数；sparse 实读 = 非零骨权对数', () => {
    // 4 顶点、2 骨；每顶点只有 1 个非零 -> dense=8, sparse=4
    const mesh = makeMesh();
    const counts = readCountsOf(mesh);
    expect(counts.dense).toBe(8);
    expect(counts.sparse).toBe(4);
    // 切换密集表示后 dense 存储项仍是全骨向量
    const sparse = setWeightMode(mesh, 'sparse');
    expect(readCountsOf(sparse).dense).toBe(8);
    expect(readCountsOf(sparse).sparse).toBe(4);
  });

  it('两种表示的变形结果逐点一致（同一份逻辑权重）', () => {
    const dense = makeMesh();
    const sparse = setWeightMode(dense, 'sparse');
    const views = asViews({ A: { world: translation(5, 3) }, B: { world: translation(20, -4) } });
    const sk = computeSkin(dense, views);
    const ss = computeSkin(sparse, views);
    for (let i = 0; i < dense.vertices.length; i++) {
      expect(ss.positions[i].x).toBeCloseTo(sk.positions[i].x, 12);
      expect(ss.positions[i].y).toBeCloseTo(sk.positions[i].y, 12);
    }
  });

  it('sparse 存储只保留非零项（读存都更少），dense 保留全部骨键', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.5, B: 0.5 },
        { A: 1, B: 0 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    const dense = setWeightMode(mesh, 'dense');
    const sparse = setWeightMode(mesh, 'sparse');
    expect(Object.keys(dense.weights[1])).toEqual(['A', 'B']); // 含 0
    expect(Object.keys(sparse.weights[1])).toEqual(['A']); // 非零项
    expect(Object.keys(sparse.weights[3])).toEqual(['B']);
  });
});

describe('校验：绑定不可逆 / 负权 / 权重和', () => {
  it('绑定世界矩阵不可逆（零缩放）时变形被拒绝，回退绑定坐标', () => {
    const mesh = makeMesh();
    const zero: Mat3 = localMatrix({ tx: 0, ty: 0, rotation: 0, scaleX: 0, scaleY: 0 });
    const bindPose = {
      ...mesh.bindPose,
      B: { world: zero, local: mesh.bindPose.B.local },
    };
    const bad: SkinMesh = { ...mesh, bindPose };
    const skin = computeSkin(bad, asViews(identityViews()));
    expect(skin.ok).toBe(false);
    expect(skin.issues.join(' ')).toContain('不可逆');
    // 回退为绑定坐标，绝不把错误变形放进画布
    expect(skin.positions[0]).toEqual(mesh.vertices[0]);
  });

  it('负权被校验标记，且变形不进入可命中结果', () => {
    const mesh = makeMesh({
      weights: [
        { A: 1.3, B: -0.3 },
        { A: 1, B: 0 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    const v = validateMesh(mesh);
    expect(v.ok).toBe(false);
    expect(v.issues.join(' ')).toContain('负权');
  });

  it('权重和不为 1 被拒绝（绑定静止无法还原）', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.5, B: 0.4 },
        { A: 1, B: 0 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    const skin = computeSkin(mesh, asViews(identityViews()));
    expect(skin.ok).toBe(false);
    expect(skin.issues.join(' ')).toContain('权重和');
  });
});

describe('重绑与删骨', () => {
  it('重绑把当前变形烘焙为新的绑定，绑定静止时还原该形态', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    const views = asViews({ A: { world: identity() }, B: { world: translation(10, 0) } });
    const res = rebindMesh(mesh, views);
    expect(res.ok).toBe(true);
    const reb = res.mesh!;
    // 新绑定顶点 = 当前变形位置（整体 +10）
    expect(reb.vertices[0].x).toBeCloseTo(10, 9);
    // 现在绑定静止（视图==新绑定）-> 还原
    const smooth = computeSkin(reb, asViews({
      A: { world: reb.bindPose.A.world },
      B: { world: reb.bindPose.B.world },
    }));
    expect(smooth.ok).toBe(true);
    expect(smooth.positions[0].x).toBeCloseTo(10, 9);
  });

  it('删除有贡献的骨：权重按其他骨比例分摊，无骨承接时拒绝', () => {
    const mesh = makeMesh({
      weights: [
        { A: 0.5, B: 0.5 },
        { A: 0.5, B: 0.5 },
        { A: 0.5, B: 0.5 },
        { A: 0.5, B: 0.5 },
      ],
    });
    const res = resolveBoneRemoval(mesh, 'B', asViews(identityViews()));
    expect(res.ok).toBe(true);
    const after = res.mesh!;
    expect(after.bones).toEqual(['A']);
    // B 的 0.5 全给 A -> A=1
    expect(after.weights[0].A).toBeCloseTo(1, 9);
    expect(after.weights[0].B).toBeUndefined();

    // 顶点纯 B 时，删除 B 无骨承接 -> 拒绝
    const pureB = makeMesh({
      weights: [
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
        { A: 0, B: 1 },
      ],
    });
    const bad = resolveBoneRemoval(pureB, 'B', asViews(identityViews()));
    expect(bad.ok).toBe(false);
    expect(bad.reason).toContain('跳原点');
  });
});

describe('陈旧结果守卫（version/fingerprint）', () => {
  it('指纹随权重/绑定/拓扑变化而改变', () => {
    const a = makeMesh();
    const b = setWeightMode(a, 'sparse');
    expect(meshFingerprint(a)).not.toBe(meshFingerprint(b));
    const c = { ...a, version: 2 };
    expect(meshFingerprint(a)).toBe(meshFingerprint(c)); // 版本不进指纹
  });

  it('变形结果的指纹与当前网格不一致时判定陈旧', () => {
    const mesh = makeMesh();
    const views = asViews(identityViews());
    const skin = computeSkin(mesh, views);
    expect(isSkinCurrent(mesh, skin)).toBe(true);
    // 改动权重（模拟撤销）后旧结果陈旧
    const changed: SkinMesh = {
      ...mesh,
      weights: mesh.weights.map((w, i) => (i === 0 ? { A: 0.2, B: 0.8 } : w)),
      version: mesh.version + 1,
    };
    expect(isSkinCurrent(changed, skin)).toBe(false);
  });
});
