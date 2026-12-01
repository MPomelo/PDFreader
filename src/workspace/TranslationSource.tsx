import { Checkmark16Regular, Pin16Regular } from '@fluentui/react-icons';
import { CommandMenu } from '../ui/CommandMenu';
import { columns, columnName, type Column } from './layout';

export function TranslationSource({ source, canPin, available, onFollow, onPin, disabled }: {
  source: string; available: boolean; canPin: boolean; disabled: boolean; onFollow: (column: Column) => void; onPin: () => void;
}) {
  const followed = columns.find(column => column === source);
  const description = (followed ? '跟随' + columnName[followed] : '固定来源') + (available ? '' : ' · 来源暂不可用');
  return <CommandMenu className="translation-source-menu" disabled={disabled}
    label={'译文来源 · ' + description} title={description} trigger={followed ?
      <span className="translation-source-icon" aria-hidden="true" data-follow={followed}>
        {columns.map(column => <span key={column} data-region={column} />)}
      </span> : <Pin16Regular />}>
      {columns.map(column => <button key={column} aria-pressed={column === followed} onClick={() => onFollow(column)}>
        跟随{columnName[column]}{column === followed && <Checkmark16Regular />}
      </button>)}
      <button disabled={!canPin} aria-pressed={!followed} onClick={onPin}>固定当前 PDF{!followed && <Checkmark16Regular />}</button>
  </CommandMenu>;
}
