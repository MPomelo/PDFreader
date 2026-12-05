import { useMemo, useState } from 'react';
import { ArrowLeft16Regular, Search16Regular } from '@fluentui/react-icons';
import {
  AI_PROTOCOL_LABELS,
  AI_PROVIDER_PRESETS,
  type AiPresetCategory,
  type AiProviderPreset,
} from './presets';

const CATEGORY_ORDER: readonly { id: AiPresetCategory; label: string }[] = [
  { id: 'popular', label: '主流大模型服务' },
  { id: 'local', label: '本地模型服务' },
  { id: 'custom', label: '自定义中转站 / 兼容服务' },
  { id: 'dedicated-translation', label: '专用翻译引擎' },
];

export function AiProviderPresetsDialog({
  disabled,
  onSelect,
  onBack,
}: {
  disabled?: boolean;
  onSelect: (preset: AiProviderPreset) => void;
  onBack: () => void;
}) {
  const [query, setQuery] = useState('');

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CATEGORY_ORDER.map(cat => ({
      ...cat,
      items: AI_PROVIDER_PRESETS.filter(preset => {
        if (preset.category !== cat.id) return false;
        if (!q) return true;
        return (
          preset.name.toLowerCase().includes(q) ||
          preset.description.toLowerCase().includes(q) ||
          preset.baseUrl.toLowerCase().includes(q) ||
          preset.id.toLowerCase().includes(q)
        );
      }),
    })).filter(group => group.items.length > 0);
  }, [query]);

  return (
    <div className="ai-presets-panel">
      <div className="ai-presets-header">
        <button type="button" className="btn-secondary" onClick={onBack}>
          <ArrowLeft16Regular /> 返回服务列表
        </button>
        <h3>添加 AI 服务</h3>
      </div>

      <div className="ai-providers-search-box" style={{ marginBottom: 14 }}>
        <Search16Regular />
        <input
          type="search"
          aria-label="搜索服务模板"
          placeholder="搜索服务商、中转站或翻译引擎…"
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
      </div>

      {grouped.length === 0 && <p className="muted">没有匹配的服务模板，可选择「自定义 OpenAI 兼容」手动配置。</p>}

      {grouped.map(group => (
        <section key={group.id}>
          <p className="ai-providers-group-title">{group.label}</p>
          <div className="ai-presets-grid">
            {group.items.map(preset => (
              <button
                key={preset.id}
                type="button"
                className="ai-preset-card"
                disabled={disabled}
                onClick={() => onSelect(preset)}
              >
                <span className="ai-preset-card-title">{preset.name}</span>
                <span className="ai-preset-card-proto">{AI_PROTOCOL_LABELS[preset.protocol]}</span>
                <span className="ai-preset-card-desc">{preset.description}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
