import type { ReactElement } from 'react';
import type { WorkbenchStore } from '../core/store';
import { useWorkbenchStore } from '../hooks/useStore';

interface Props {
  store: WorkbenchStore;
}

/**
 * 删除有贡献的骨时的冲突对话框。
 * 要求画师在两种明确意图中选择：先重绑再删除，或明确删除受影响图稿；
 * 绝不静默删除骨骼让顶点跳到原点。
 */
export function BoneConflictDialog({ store }: Props): ReactElement | null {
  const { pendingBoneConflict } = useWorkbenchStore(store);
  if (!pendingBoneConflict) return null;

  const totalVerts = pendingBoneConflict.affected.reduce((s, a) => s + a.vertexCount, 0);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className="modal">
        <h3>删除“{pendingBoneConflict.objectName}”会影响网格</h3>
        <p className="muted">
          该骨被以下网格作为影响源使用（共 {totalVerts} 个顶点受其驱动）。
          直接删除会让这些顶点在绑定静止时跳向原点，因此必须先明确处理：
        </p>
        <ul className="conflict-list">
          {pendingBoneConflict.affected.map((a) => (
            <li key={a.meshId}>
              <code>{a.meshName}</code> — {a.vertexCount} 个顶点含该骨权重
            </li>
          ))}
        </ul>
        <div className="modal-actions">
          <button
            onClick={() => {
              store.resolveBoneConflictWithRebind();
            }}
          >
            先重绑权重再删除
          </button>
          <button
            className="danger"
            onClick={() => {
              store.resolveBoneConflictWithArtwork();
            }}
          >
            删除骨骼及受影响图稿
          </button>
          <button onClick={() => store.cancelBoneConflict()}>取消</button>
        </div>
        <p className="muted">
          “先重绑”按其他骨的原始权重比例分摊该骨贡献，并以当前形态重绑；
          若没有其他骨可承接（其余权重全 0）则拒绝，需改用“删除图稿”。
        </p>
      </div>
    </div>
  );
}
