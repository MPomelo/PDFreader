export type HistoryState = {
  undo: boolean;
  redo: boolean;
};

export const EMPTY_HISTORY: HistoryState = { undo: false, redo: false };

export interface DocumentCommandHandle {
  undo?: () => void;
  redo?: () => void;
  history?: () => HistoryState;
  find?: () => void;
  zoom?: (command: 'zoom-in' | 'zoom-out' | 'zoom-reset') => void;
}
