import { Add16Regular, Search16Regular } from '@fluentui/react-icons';
import { protocolRequiresModel, type AiProvider, type SecretStatus } from './types';

export type SidebarGroups = {
  enabledLlm: AiProvider[];
  chatgpt: AiProvider[];
  dedicated: AiProvider[];
  disabledLlm: AiProvider[];
};

type Props = {
  sidebarQuery: string;
  onQueryChange: (value: string) => void;
  sidebarGroups: SidebarGroups;
  secretStatuses: Record<string, SecretStatus>;
  showPresets: boolean;
  selectedId: string | null;
  saving: boolean;
  providerCount: number;
  onSelectProvider: (id: string) => void;
  onRequestAdd: () => void;
};

export function ProviderSidebar({
  sidebarQuery,
  onQueryChange,
  sidebarGroups,
  secretStatuses,
  showPresets,
  selectedId,
  saving,
  providerCount,
  onSelectProvider,
  onRequestAdd,
}: Props) {
  function renderItem(item: AiProvider) {
    const status = secretStatuses[item.id];
    const ready = item.protocol === 'chatgpt-oauth' || item.auth === 'none' || !!status?.available;
    const activeCount = item.models.filter(m => m.enabled).length;
    const selected = !showPresets && item.id === selectedId;
    return (
      <button
        key={item.id}
        type="button"
        className={`ai-provider-item${item.enabled ? '' : ' is-disabled'}`}
        aria-pressed={selected}
        onClick={() => onSelectProvider(item.id)}
      >
        <span
          className={`ai-provider-dot ${item.enabled ? (ready ? 'ready' : 'warn') : ''}`}
          aria-hidden="true"
        />
        <span className="ai-provider-item-name">{item.name}</span>
        {protocolRequiresModel(item.protocol) && item.protocol !== 'chatgpt-oauth' && activeCount > 0 && (
          <span className="ai-provider-item-badge" title={`已启用 ${activeCount} 个模型`}>
            {activeCount}
          </span>
        )}
      </button>
    );
  }

  return (
    <aside className="ai-providers-sidebar" aria-label="AI 服务列表">
      <div className="ai-providers-search">
        <div className="ai-providers-search-box">
          <Search16Regular />
          <input
            type="search"
            aria-label="搜索已添加的服务商"
            placeholder="搜索服务商或模型…"
            value={sidebarQuery}
            onChange={event => onQueryChange(event.target.value)}
          />
        </div>
      </div>
      <div className="ai-providers-list">
        {sidebarGroups.enabledLlm.length > 0 && (
          <>
            <p className="ai-providers-group-title">已启用服务</p>
            {sidebarGroups.enabledLlm.map(renderItem)}
          </>
        )}
        {sidebarGroups.chatgpt.length > 0 && (
          <>
            <p className="ai-providers-group-title">ChatGPT 订阅</p>
            {sidebarGroups.chatgpt.map(renderItem)}
          </>
        )}
        {sidebarGroups.dedicated.length > 0 && (
          <>
            <p className="ai-providers-group-title">专用翻译服务</p>
            {sidebarGroups.dedicated.map(renderItem)}
          </>
        )}
        {sidebarGroups.disabledLlm.length > 0 && (
          <>
            <p className="ai-providers-group-title">已停用服务</p>
            {sidebarGroups.disabledLlm.map(renderItem)}
          </>
        )}
      </div>
      <div className="ai-providers-sidebar-footer">
        <button
          type="button"
          className="btn-secondary ai-providers-add-btn"
          disabled={saving || providerCount >= 40}
          onClick={onRequestAdd}
        >
          <Add16Regular /> 添加服务
        </button>
      </div>
    </aside>
  );
}
