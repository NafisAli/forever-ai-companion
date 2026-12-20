// Reply summary (#58): the model ends an answer with one <summary>...</summary>
// line; the companion strips it from the answer text and ships it as a separate
// `summary` string on the final REPLY. Providers that skip the block get a
// first-sentence fallback, so every reply has a summary.

export const SUMMARY_MAX_CHARS = 160;
export const SUMMARY_FALLBACK_CHARS = 140;

const CLOSED = /<summary>([\s\S]*?)<\/summary>/gi;
const UNCLOSED = /<summary>([\s\S]*)$/i;
// A tag still being typed at the very end of a streaming partial: "<", "<su"...
const TAG_PREFIX_TAIL = /<(?:s(?:u(?:m(?:m(?:a(?:r(?:y)?)?)?)?)?)?)?$/i;

// Plain text for a summary: {{...}} tokens become their label, markdown goes.
function plainText(text) {
  let s = String(text || '').replace(/\r\n?/g, '\n');
  s = s.replace(/\{\{macro[^}\n]*\}\}[\s\S]*?\{\{\/macro\}\}/gi, ' ');
  // Same reading as the addon's RichText.Plain: [Name] for items/spells/quests,
  // "Label (x, y)" for waypoints, the bare text for bold and headings.
  s = s.replace(/\{\{([^{}]*)\}\}/g, (_m, inner) => {
    const kind = /^([A-Za-z]+)([:|])/.exec(inner);
    const parts = inner.split('|');
    if (kind && kind[2] === ':' && ['item', 'spell', 'quest'].includes(kind[1])) return `[${parts[parts.length - 1]}]`;
    if (kind && kind[1] === 'way' && kind[2] === ':' && parts.length >= 2) {
      const [x, y] = parts[1].split(',').map((n) => n.trim());
      const label = parts[2] || parts[0].replace(/^way:/, '');
      return `${label} (${x}, ${y})`;
    }
    if (kind && kind[2] === ':') return inner.slice(kind[0].length);
    const bar = inner.lastIndexOf('|');
    return bar >= 0 ? inner.slice(bar + 1) : inner;
  });
  s = s.replace(/\{\{|\}\}/g, '');
  s = s.replace(/```[a-zA-Z0-9_-]*/g, '');
  s = s.replace(/\*\*|__|`/g, '');
  s = s.replace(/^\s*#{1,6}\s+/gm, '');
  s = s.replace(/^\s*(?:[-*]|\d+\.)\s+/gm, '');
  return s;
}

function oneLine(s) {
  return s.replace(/\s+/g, ' ').trim();
}

// Hard cap on a word boundary, with an ASCII ellipsis when something was cut.
export function capOnWord(s, max) {
  if (s.length <= max) return s;
  const room = Math.max(1, max - 3);
  let cut = s.slice(0, room);
  const sp = cut.lastIndexOf(' ');
  if (sp > room * 0.5) cut = cut.slice(0, sp);
  return `${cut.replace(/[\s,;:.\-]+$/, '')}...`;
}

// First sentence(s) of a plain answer, up to SUMMARY_FALLBACK_CHARS.
export function deriveSummary(text) {
  const plain = plainText(text);
  const line = oneLine(plain.split('\n').find((l) => l.trim()) || '');
  if (!line) return '';
  const sentences = line.match(/[^.!?]+(?:[.!?]+|$)/g) || [line];
  let out = '';
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > SUMMARY_FALLBACK_CHARS) break;
    out = next;
  }
  return out || capOnWord(line, SUMMARY_FALLBACK_CHARS);
}

// Removes every <summary> block (also an unclosed one) from a finished answer.
// Returns { text, summary }; summary falls back to the first sentence(s).
export function splitSummary(text) {
  const src = String(text || '');
  let found = '';
  let body = src.replace(CLOSED, (_m, inner) => {
    if (oneLine(inner)) found = inner;
    return '';
  });
  body = body.replace(UNCLOSED, (_m, inner) => {
    if (!found && oneLine(inner)) found = inner;
    return '';
  });
  body = body.replace(/\s+$/, '');
  let summary = oneLine(plainText(found));
  if (summary) summary = capOnWord(summary, SUMMARY_MAX_CHARS);
  else summary = deriveSummary(body);
  return { text: body, summary };
}

// Same strip for streaming previews: never shows half a <summary> block.
// { partial: true } also hides a tag still being typed ("<", "<su"), only
// while the stream is open: a finished text keeps a legitimate trailing "<".
export function stripSummary(text, { partial = false } = {}) {
  const src = String(text || '');
  let out = src.replace(CLOSED, '').replace(UNCLOSED, '');
  if (partial) out = out.replace(TAG_PREFIX_TAIL, '');
  // Only touch trailing whitespace when a tag was cut, so plain streams stay byte-identical.
  return out === src ? src : out.replace(/\s+$/, '');
}
