import { useEffect, useMemo, useRef, useState } from 'react';
import { Checkmark16Regular, Search16Regular, Settings16Regular } from '@fluentui/react-icons';
import type { AiProtocol } from './types';
import './model-selector.css';

export interface ModelOption {
  providerId: string;
  providerName: string;
  protocol: AiProtocol;
  modelId: string;
  displayLabel: string;
  isDefault?: boolean;
  reasoning?: boolean;
}

export interface ModelSelectorGroup {
  providerId: string;
  providerName: string;
  protocol: AiProtocol;
  options: ModelOption[];
  emptyHint?: string;
  emptyActionLabel?: string;
  onEmptyAction?: () => void;
}

export function ModelSelector({
  groups,
  selectedProviderId,
  selectedModelId,
  searchPlaceholder = '搜索模型或服务商…',
  manageLabel = '管理 AI 服务与模型…',
  onSelect,
  onManage,
  onClose,
}: {
  groups: ModelSelectorGroup[];
  selectedProviderId: string;
  selectedModelId: string;
  searchPlaceholder?: string;
  manageLabel?: string;
  onSelect: (option: ModelOption) => void;
  onManage: (providerId?: string) => void;
  onClose?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return groups
      .map(group => {
        if (!q) return group;
        const providerMatch = group.providerName.toLowerCase().includes(q);
        const options = providerMatch
          ? group.options
          : group.options.filter(
              opt =>
                opt.modelId.toLowerCase().includes(q) ||
                opt.displayLabel.toLowerCase().includes(q),
            );
        return { ...group, options };
      })
      .filter(group => group.options.length > 0 || (!q && !!group.emptyHint));
  }, [groups, query]);

  const flatOptions = useMemo(
    () => filteredGroups.flatMap(group => group.options),
    [filteredGroups],
  );

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const selectedIdx = flatOptions.findIndex(
      opt => opt.providerId === selectedProviderId && opt.modelId === selectedModelId,
    );
    setHighlightedIndex(selectedIdx >= 0 ? selectedIdx : 0);
  }, [query, selectedProviderId, selectedModelId, flatOptions.length]);

  useEffect(() => {
    optionRefs.current[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [highlightedIndex]);

  function handleKeyDown(event: React.KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose?.();
      return;
    }
    if (!flatOptions.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedIndex(idx => (idx + 1) % flatOptions.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedIndex(idx => (idx <= 0 ? flatOptions.length - 1 : idx - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = flatOptions[highlightedIndex];
      if (target) onSelect(target);
    }
  }

  let runningIndex = 0;

  return (
    <div className="ai-model-selector" onKeyDown={handleKeyDown}>
      <div className="ai-model-selector-search">
        <Search16Regular />
        <input
          ref={inputRef}
          type="search"
          aria-label="搜索模型"
          placeholder={searchPlaceholder}
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
      </div>

      <div className="ai-model-selector-list" role="listbox" aria-label="可用模型列表">
        {filteredGroups.length === 0 ? (
          <p className="ai-model-selector-empty">
            {query.trim()
              ? '没有匹配的模型，可尝试其他关键词或前往设置添加。'
              : '尚未启用任何可用模型，请点击下方「管理 AI 服务与模型」进行配置。'}
          </p>
        ) : (
          filteredGroups.map(group => (
            <div className="ai-model-selector-group" key={group.providerId}>
              <div className="ai-model-selector-group-title">
                <span>{group.providerName}</span>
              </div>
              {group.options.length > 0 ? (
                group.options.map(option => {
                  const index = runningIndex++;
                  const isSelected =
                    option.providerId === selectedProviderId &&
                    option.modelId === selectedModelId;
                  const isHighlighted = index === highlightedIndex;
                  return (
                    <button
                      key={`${option.providerId}::${option.modelId}`}
                      ref={el => {
                        optionRefs.current[index] = el;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`ai-model-selector-option${isSelected ? ' is-selected' : ''}${
                        isHighlighted ? ' is-highlighted' : ''
                      }`}
                      onMouseEnter={() => setHighlightedIndex(index)}
                      onClick={() => onSelect(option)}
                    >
                      <span className="ai-model-selector-check" aria-hidden="true">
                        {isSelected ? <Checkmark16Regular /> : null}
                      </span>
                      <span className="ai-model-selector-label" title={option.modelId || option.displayLabel}>
                        {option.displayLabel}
                      </span>
                      {option.reasoning && <span className="ai-model-selector-pill">思考</span>}
                      {option.isDefault && <span className="ai-model-selector-pill is-default">默认</span>}
                    </button>
                  );
                })
              ) : (
                <div className="ai-model-selector-empty">
                  <span>{group.emptyHint}</span>
                  {group.onEmptyAction && group.emptyActionLabel && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={group.onEmptyAction}
                    >
                      {group.emptyActionLabel}
                    </button>
                  )}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <div className="ai-model-selector-footer">
        <button
          type="button"
          className="ai-model-selector-manage"
          onClick={() => onManage(selectedProviderId || undefined)}
        >
          <Settings16Regular />
          <span>{manageLabel}</span>
        </button>
      </div>
    </div>
  );
}
