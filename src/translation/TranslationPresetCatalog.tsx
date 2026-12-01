import { useState } from 'react';
import { PROTOCOL_NAMES, TRANSLATION_PRESETS, type TranslationPreset } from './presets';

const favoriteKey = 'pdfreader.translation-preset-favorites.v1';
const categories = { all: '全部', web: '翻译网页', cloud: '在线 API', local: '本地服务', template: '其他模板', favorites: '已收藏' } as const;
const authLabels = { bearer: 'Bearer 密钥', 'api-key': 'api-key 密钥', none: '免密钥', 'google-key': '项目密钥',
  'azure-key': '资源密钥', 'deepl-key': 'DeepL 密钥', 'libre-key': '实例密钥', anthropic: 'Anthropic 密钥' } as const;

export function TranslationPresetCatalog({ full, onSelect, onOpen, onBack }: {
  full: boolean;
  onSelect: (preset: TranslationPreset) => void;
  onOpen: (preset: TranslationPreset) => void;
  onBack: () => void;
}) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<keyof typeof categories>('all');
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(favoriteKey) ?? '[]');
      if (Array.isArray(saved)) return TRANSLATION_PRESETS.filter(preset => saved.includes(preset.id)).map(preset => preset.id);
    } catch { /* Favorites are optional. */ }
    return [];
  });
  const filtered = TRANSLATION_PRESETS.filter(preset => {
    const matchesCategory = category === 'all' || category === preset.category || category === 'favorites' && favorites.includes(preset.id);
    const searchable = [preset.name, preset.id, preset.connection?.baseUrl, preset.details].join(' ').toLowerCase();
    return matchesCategory && searchable.includes(query.trim().toLowerCase());
  });

  function toggleFavorite(id: string) {
    const next = favorites.includes(id) ? favorites.filter(value => value !== id) : [...favorites, id];
    setFavorites(next);
    try { localStorage.setItem(favoriteKey, JSON.stringify(next)); } catch { /* Keep the session selection. */ }
  }

  return <section aria-label="添加翻译服务">
    <div className="panel-actions"><button type="button" className="btn-secondary" onClick={onBack}>返回已配置服务</button></div>
    <div className="compact-fields">
      <label className="field">搜索服务<input type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label className="field">服务类型<select aria-label="服务类型" value={category} onChange={event => setCategory(event.target.value as keyof typeof categories)}>
        {(Object.keys(categories) as (keyof typeof categories)[]).map(value => <option key={value} value={value}>{categories[value]}</option>)}
      </select></label>
    </div>
    {full && <p className="muted">已保存 12 项服务配置。删除一项后可以从预设继续添加。</p>}
    {!filtered.length && <p role="status">没有匹配的服务。</p>}
    <ul className="translation-services">
      {filtered.map(preset => <li key={preset.id}>
        <strong>{preset.name}</strong>
        <p className="muted">{categories[preset.category]}{preset.connection && ` · ${preset.id === 'libretranslate' ? '密钥视实例而定' : authLabels[preset.connection.auth]}`}
          {(preset.category === 'cloud' || preset.pending) && ' · 待实测'}</p>
        {preset.connection && <p className="muted">{preset.connection.specialized ? PROTOCOL_NAMES[preset.connection.specialized.protocol] : 'Chat Completions · 流式支持视模型而定'}</p>}
        <p>{preset.details}</p>
        {preset.connection?.baseUrl && <p className="muted">{preset.connection.baseUrl}</p>}
        <div className="panel-actions">
          {preset.connection && <button type="button" className="btn-secondary" disabled={full} onClick={() => onSelect(preset)}>选用预设</button>}
          {preset.docs && <button type="button" className="btn-secondary" onClick={() => onOpen(preset)}>
            {preset.category === 'web' ? '打开官网' : '官方文档'}
          </button>}
          <button type="button" aria-label={'收藏 ' + preset.name} aria-pressed={favorites.includes(preset.id)}
            onClick={() => toggleFavorite(preset.id)}>{favorites.includes(preset.id) ? '已收藏' : '收藏'}</button>
        </div>
      </li>)}
    </ul>
  </section>;
}
