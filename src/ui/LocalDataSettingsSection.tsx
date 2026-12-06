import { exportNotes, repository } from '../local/repository';

type Props = {
  documentKey: string;
  onRecoverDrafts?: () => void;
  onRecoverPdfs?: () => void;
  onDataAction: (task: () => Promise<unknown>, success: string) => Promise<void>;
};

export function LocalDataSettingsSection({
  documentKey,
  onRecoverDrafts,
  onRecoverPdfs,
  onDataAction,
}: Props) {
  return (
    <section>
      <h2>本地数据</h2>
      <p className="muted">缓存与笔记分开保存。清理缓存不会删除笔记。</p>
      <div className="data-actions">
        <button
          type="button"
          className="btn-danger"
          disabled={!documentKey}
          onClick={() => {
            void onDataAction(() => repository.clearCache(documentKey), '当前文档缓存已清理');
          }}
        >
          清理当前文档缓存
        </button>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            void onDataAction(() => exportNotes(repository.snapshot.notes), '笔记导出操作已完成');
          }}
        >
          导出全部笔记
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={!onRecoverDrafts}
          onClick={onRecoverDrafts}
        >
          恢复文本草稿
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={!onRecoverPdfs}
          onClick={onRecoverPdfs}
        >
          恢复 PDF 批注
        </button>
      </div>
      <p className="muted">最近文件与笔记可在顶部左侧“文档导航”面板中管理。</p>
    </section>
  );
}
