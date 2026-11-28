import { useState, type ReactElement } from 'react';
import type { WorkbenchStore } from '../core/store';
import { useWorkbenchStore } from '../hooks/useStore';
import { influencePairs, readCountsOf } from '../core/skinning';
import type { SkinMesh } from '../core/types';

interface Props {
  store: WorkbenchStore;
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  return Number(n.toFixed(3)).toString();
}

/**
 * 网格蒙皮面板：
 * - 切换画布编辑模式（对象 / 网格）；
 * - 选择网格、笔刷骨与目标权重，锁定/解锁骨；
 * - 列出每根骨的影响来源、每个顶点的权重和与实读影响项；
 * - dense/sparse 两种表示的工作量对比与切换；
 * - 拖动绑定顶点、还原绑定、以当前形态重绑、明确删图。
 */
export function MeshPanel({ store }: Props): ReactElement {
  const state = useWorkbenchStore(store);
  const { doc, selectedMeshId, editMode, brushBoneId, brushTarget, meshes } = state;
  const [selectedVertices, setSelectedVertices] = useState<number[]>([]);

  const meshIds = Object.keys(doc.meshes);
  const mesh: SkinMesh | undefined = selectedMeshId ? doc.meshes[selectedMeshId] : undefined;
  const skin = selectedMeshId ? meshes[selectedMeshId] : undefined;

  const toggleVertex = (i: number): void => {
    setSelectedVertices((prev) =>
      prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i],
    );
  };

  if (meshIds.length === 0) {
    return (
      <div className="panel mesh-panel">
        <h3>网格蒙皮</h3>
        <p className="muted">当前文档没有网格图稿。</p>
      </div>
    );
  }

  return (
    <div className="panel mesh-panel">
      <h3>网格蒙皮（袖口）</h3>

      <section>
        <h4>画布模式</h4>
        <div className="seg">
          <button
            className={editMode === 'objects' ? 'active' : ''}
            onClick={() => store.setEditMode('objects')}
          >
            对象编辑
          </button>
          <button
            className={editMode === 'mesh' ? 'active' : ''}
            onClick={() => store.setEditMode('mesh')}
          >
            网格编辑
          </button>
        </div>
      </section>

      <section>
        <h4>选择网格</h4>
        <select
          value={selectedMeshId ?? ''}
          onChange={(e) => {
            store.selectMesh(e.target.value || null);
            setSelectedVertices([]);
          }}
        >
          {meshIds.map((id) => (
            <option key={id} value={id}>
              {doc.meshes[id].name}（{id}）
            </option>
          ))}
        </select>
      </section>

      {mesh && (
        <>
          <section>
            <h4>笔刷骨与目标权重</h4>
            <div className="bone-row">
              <select
                value={brushBoneId ?? ''}
                onChange={(e) => store.setBrushBone(e.target.value || null)}
              >
                {mesh.bones.map((b) => (
                  <option key={b} value={b}>
                    {doc.objects[b]?.name ?? b} {mesh.lockedBones.includes(b) ? '🔒' : ''}
                  </option>
                ))}
              </select>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={brushTarget}
                onChange={(e) => store.setBrushTarget(parseFloat(e.target.value))}
                aria-label="目标权重"
              />
              <span className="brush-val">{fmt(brushTarget)}</span>
            </div>
            <div className="lock-row">
              {mesh.bones.map((b) => (
                <label key={b} className="lock-chip">
                  <input
                    type="checkbox"
                    checked={mesh.lockedBones.includes(b)}
                    onChange={() => store.toggleBoneLock(mesh.id, b)}
                  />
                  {doc.objects[b]?.name ?? b}
                </label>
              ))}
            </div>
            <p className="muted">
              在画布网格模式下：Shift+点击顶点 = 刷权重；拖动顶点 = 改绑定图稿。
              也可在下面勾选顶点后点“刷选中顶点”。
            </p>
            <div className="brush-actions">
              <button
                disabled={!brushBoneId || selectedVertices.length === 0 || mesh.lockedBones.includes(brushBoneId)}
                onClick={() => {
                  if (brushBoneId) {
                    store.paintWeights(mesh.id, selectedVertices, brushBoneId, brushTarget);
                  }
                }}
              >
                刷选中顶点（{selectedVertices.length}）
              </button>
              <button onClick={() => setSelectedVertices(mesh.vertices.map((_, i) => i))}>
                全选顶点
              </button>
              <button onClick={() => setSelectedVertices([])}>清空</button>
            </div>
          </section>

          <section>
            <h4>影响来源（每根骨）</h4>
            <table className="view-table">
              <tbody>
                {mesh.bones.map((b) => {
                  const influenced = mesh.weights.reduce(
                    (count, w) => count + (Math.abs(w[b] ?? 0) > 1e-12 ? 1 : 0),
                    0,
                  );
                  return (
                    <tr key={b}>
                      <th>{doc.objects[b]?.name ?? b}</th>
                      <td>
                        影响 {influenced}/{mesh.vertices.length} 个顶点
                        {mesh.lockedBones.includes(b) ? ' · 已锁定' : ''}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!skin && <p className="warn-line">当前无可用变形快照（陈旧或未计算）。</p>}
            {skin && !skin.ok && (
              <p className="warn-line">变形被拒绝：{skin.issues.join('；')}</p>
            )}
          </section>

          <section>
            <h4>权重表示与工作量（同一份逻辑权重）</h4>
            <p className="muted">
              当前表示： <b>{mesh.weightMode === 'dense' ? 'dense（全骨向量）' : 'sparse（非零骨权对）'}</b>。
              切换只改变存储形式，绝不因“舍小权重”改变图形。
            </p>
            <table className="view-table">
              <tbody>
                <tr>
                  <th>dense 实读项</th>
                  <td>{readCountsOf(mesh).dense}（顶点×骨数）</td>
                </tr>
                <tr>
                  <th>sparse 实读项</th>
                  <td>{readCountsOf(mesh).sparse}（仅非零骨权对）</td>
                </tr>
                <tr>
                  <th>实际实读项</th>
                  <td>{skin?.readCounts.actual ?? '—'}</td>
                </tr>
              </tbody>
            </table>
            <div className="seg">
              <button
                className={mesh.weightMode === 'dense' ? 'active' : ''}
                onClick={() => store.changeWeightMode(mesh.id, 'dense')}
              >
                dense 全骨向量
              </button>
              <button
                className={mesh.weightMode === 'sparse' ? 'active' : ''}
                onClick={() => store.changeWeightMode(mesh.id, 'sparse')}
              >
                sparse 非零对
              </button>
            </div>
          </section>

          <section>
            <h4>顶点权重（共 {mesh.vertices.length} 个）</h4>
            <div className="vertex-list">
              {mesh.vertices.map((_, i) => {
                const pairs = influencePairs(mesh.weights[i]);
                const sum = pairs.reduce((s, [, w]) => s + w, 0);
                return (
                  <button
                    key={i}
                    className={`vertex-chip${selectedVertices.includes(i) ? ' selected' : ''}${
                      Math.abs(sum - 1) > 1e-6 ? ' bad' : ''
                    }`}
                    onClick={() => toggleVertex(i)}
                    title={`Σw=${fmt(sum)}`}
                  >
                    v{i}
                    <span className="vertex-sum">{fmt(sum)}</span>
                  </button>
                );
              })}
            </div>
            <p className="muted">
              点击顶点可多选；Σw≠1 的顶点会标红（舍入极小权重会破坏还原）。
            </p>
          </section>

          <section>
            <h4>绑定操作</h4>
            <div className="brush-actions">
              <button
                onClick={() => {
                  store.restoreBind(mesh.id);
                  setSelectedVertices([]);
                }}
              >
                还原绑定并查看
              </button>
              <button onClick={() => store.rebind(mesh.id)}>以当前形态重绑</button>
              <button className="danger" onClick={() => store.deleteMesh(mesh.id)}>
                删除此图稿
              </button>
            </div>
            <p className="muted">
              绑定静止时网格逐点还原原始图稿；修改骨骼姿态后网格随前臂/手掌弯折。
            </p>
          </section>
        </>
      )}
    </div>
  );
}
