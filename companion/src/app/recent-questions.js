// The "Recent questions" list of the app window, built from the turn events.
import { DISPLAY_NAME } from '../identity.js';
import { t } from '../i18n.js';

const MAX = 20;

// Applies one event to the list (oldest first) in place.
export function addRecentQuestion(events, e) {
  if (e.type === 'answer' || e.type === 'cancelled') {
    // Neither adds an entry: a question stopped before it ever arrived was never listed.
    const q = events.find((x) => x.id === e.id);
    if (!q) return;
    if (e.type === 'answer') Object.assign(q, { ok: e.ok, answer: e.answer, pending: false, tokens: e.tokens || null });
    else if (q.pending) Object.assign(q, { answer: t('turnCancelled'), pending: false });
    return;
  }
  const time = new Date().toISOString();
  if (e.type === 'problem') {
    events.push({ id: `p${Date.now()}`, who: DISPLAY_NAME, question: t('unreadableQuestion'), ok: false, answer: e.message, pending: false, time });
  } else {
    events.push({ ...e, pending: true, time });
  }
  while (events.length > MAX) events.shift();
}
