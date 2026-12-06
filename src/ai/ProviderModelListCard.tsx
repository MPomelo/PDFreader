import { Add16Regular } from '@fluentui/react-icons';
import type { AiModelEntry, AiProvider, AiProvidersConfig } from './types';

type Props = {
  config: AiProvidersConfig;
  draft: AiProvider;
  dedicated: boolean;
  enabledModelCount: number;
  visibleModels: AiModelEntry[];
  modelQuery: string;
  onModelQueryChange: (value: string) => void;
  manualModelInput: string;
  onManualModelInputChange: (value: string) => void;
  onlyEnabledModels: boolean;
  onOnlyEnabledModelsChange: (value: boolean) => void;
  saving: boolean;
  testingModel: string | null;
  onAddManualModel: () => void;
  onUpdateModel: (modelId: string, patch: Partial<AiModelEntry>) => void;
  onRemoveModel: (modelId: string) => void;
  onSetDefault: (slot: 'chat' | 'translation', modelId: string) => void;
  onTestModel: (modelId: string) => void;
};

export function ProviderModelListCard({
  config,
  draft,
  dedicated,
  enabledModelCount,
  visibleModels,
  modelQuery,
  onModelQueryChange,
  manualModelInput,
  onManualModelInputChange,
  onlyEnabledModels,
  onOnlyEnabledModelsChange,
  saving,
  testingModel,
  onAddManualModel,
  onUpdateModel,
  onRemoveModel,
  onSetDefault,
  onTestModel,
}: Props) {
  return (
    <div className="ai-card">
      <div className="ai-card-title">
        <span>模型列表与启用管理</span>
        <span className="muted" style={{ fontWeight: 400, fontSize: '0.88em' }}>
          已启用 {enabledModelCount} / 共 {draft.models.length} 个
        </span>
      </div>

      <div className="ai-models-toolbar">
        <input
          type="search"
          aria-label="筛选模型"
          placeholder="搜索模型 ID…"
          value={modelQuery}
          onChange={event => onModelQueryChange(event.target.value)}
        />
        <input
          type="text"
          aria-label="手动添加模型 ID"
          placeholder="手动输入模型 ID（如 deepseek-chat）"
          value={manualModelInput}
          onChange={event => onManualModelInputChange(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              onAddManualModel();
            }
          }}
        />
        <button
          type="button"
          className="btn-secondary"
          disabled={!manualModelInput.trim()}
          onClick={onAddManualModel}
        >
          <Add16Regular /> 添加模型
        </button>
      </div>

      <div className="ai-models-meta">
        <span>勾选启用的模型会出现在对话与翻译下拉选择器中，已启用项自动置顶。</span>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={onlyEnabledModels}
            onChange={event => onOnlyEnabledModelsChange(event.target.checked)}
          />
          仅看已启用
        </label>
      </div>

      {visibleModels.length === 0 ? (
        <p className="muted">
          {draft.models.length === 0
            ? '暂无模型。点击上方「拉取模型列表」自动获取，或直接手动输入模型 ID 添加。'
            : '没有符合筛选条件的模型。'}
        </p>
      ) : (
        <ul className="ai-models-list" aria-label="模型列表">
          {visibleModels.map(model => {
            const isDefaultChat =
              config.defaultChat?.providerId === draft.id &&
              config.defaultChat.modelId === model.id;
            const isDefaultTrans =
              config.defaultTranslation?.providerId === draft.id &&
              config.defaultTranslation.modelId === model.id;
            const isTestingThis = testingModel === model.id;
            return (
              <li
                key={model.id}
                className={`ai-model-row${model.enabled ? ' is-enabled' : ''}`}
              >
                <label className="ai-model-check">
                  <input
                    type="checkbox"
                    checked={model.enabled}
                    onChange={event =>
                      onUpdateModel(model.id, { enabled: event.target.checked })
                    }
                  />
                  <span className="ai-model-id">{model.id}</span>
                </label>
                <div className="ai-model-tags">
                  {!dedicated && (
                    <button
                      type="button"
                      className="ai-tag-btn"
                      aria-pressed={model.forChat}
                      title="是否允许在对话面板选用"
                      onClick={() => onUpdateModel(model.id, { forChat: !model.forChat })}
                    >
                      对话
                    </button>
                  )}
                  <button
                    type="button"
                    className="ai-tag-btn"
                    aria-pressed={model.forTranslation}
                    title="是否允许在翻译面板选用"
                    onClick={() =>
                      onUpdateModel(model.id, { forTranslation: !model.forTranslation })
                    }
                  >
                    翻译
                  </button>
                  {!dedicated && (
                    <button
                      type="button"
                      className="ai-tag-btn"
                      aria-pressed={!!model.reasoning}
                      title="标记为思考/推理模型（对话面板折叠展示思考过程）"
                      onClick={() =>
                        onUpdateModel(model.id, { reasoning: !model.reasoning || undefined })
                      }
                    >
                      思考
                    </button>
                  )}
                </div>
                <div className="ai-model-actions">
                  {!dedicated && (
                    <button
                      type="button"
                      className={`ai-mini-btn${isDefaultChat ? ' is-active' : ''}`}
                      disabled={saving}
                      onClick={() => onSetDefault('chat', model.id)}
                    >
                      {isDefaultChat ? '默认对话 ✓' : '设默认对话'}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`ai-mini-btn${isDefaultTrans ? ' is-active' : ''}`}
                    disabled={saving}
                    onClick={() => onSetDefault('translation', model.id)}
                  >
                    {isDefaultTrans ? '默认翻译 ✓' : '设默认翻译'}
                  </button>
                  <button
                    type="button"
                    className="ai-mini-btn"
                    disabled={testingModel !== null}
                    onClick={() => onTestModel(model.id)}
                  >
                    {isTestingThis ? '测试中…' : '测试'}
                  </button>
                  <button
                    type="button"
                    className="ai-mini-btn danger"
                    title="移除该模型"
                    aria-label={`移除模型 ${model.id}`}
                    onClick={() => onRemoveModel(model.id)}
                  >
                    ×
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
