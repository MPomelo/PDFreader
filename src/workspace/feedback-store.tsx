import { useSyncExternalStore } from 'react';
import { Dismiss20Regular } from '@fluentui/react-icons';

type FeedbackState = { error: string; notice: string };

let state: FeedbackState = { error: '', notice: '' };
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export const feedbackStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  getSnapshot: () => state,
  setError(error: string) {
    if (state.error === error) return;
    state = { ...state, error };
    emit();
  },
  setNotice(notice: string) {
    if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
    if (notice) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        if (state.notice) {
          state = { ...state, notice: '' };
          emit();
        }
      }, 3500);
    }
    if (state.notice === notice) return;
    state = { ...state, notice };
    emit();
  },
};

export function FeedbackBanners() {
  const { error, notice } = useSyncExternalStore(feedbackStore.subscribe, feedbackStore.getSnapshot);
  return (
    <>
      {error && (
        <div className="error" role="alert">
          {error}
          <button aria-label="关闭错误提示" onClick={() => feedbackStore.setError('')}>
            <Dismiss20Regular />
          </button>
        </div>
      )}
      {notice && (
        <div className="notice" role="status">
          {notice}
          <button aria-label="关闭通知" onClick={() => feedbackStore.setNotice('')}>
            <Dismiss20Regular />
          </button>
        </div>
      )}
    </>
  );
}
