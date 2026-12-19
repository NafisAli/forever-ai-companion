// Structured proactive tips (ADR-0016; wire contract in
// test/fixtures/context-sync/README.md §4 and §8).
//
// The addon no longer puts the tip's prose on the wire: it sends
// `req.proactive = { kind, key, level?, zone?, instance?, skill?, rank?,
// isNew?, points? }` with an empty question. The internal question is written
// here, in English. The reply still follows `req.lang`, like every turn.

const text = (v) => (typeof v === 'string' ? v.trim() : '');
const int = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};

// Older addons put the subject only in the key ("level:18", "zone:Westfall").
const fromKey = (key) => {
  const s = text(key);
  const i = s.indexOf(':');
  return i >= 0 ? s.slice(i + 1) : '';
};

export function proactiveQuestion(p) {
  if (!p || typeof p !== 'object') return '';
  const level = int(p.level) ?? (p.kind === 'level' || p.kind === 'talents' ? int(fromKey(p.key)) : null);
  const atLevel = level != null ? ` at level ${level}` : '';
  switch (p.kind) {
    case 'level':
      return `We've hit level ${level ?? '?'}. What are the crucial things to do at this level? A class quest, an important class ability to learn, a new dungeon to run, or an item that significantly boosts my attributes.`;
    case 'zone': {
      const zone = text(p.zone) || fromKey(p.key) || 'a new zone';
      return `We've entered ${zone}${atLevel}. What are the important quests to pick up here, especially ones that reward an upgrade?`;
    }
    case 'dungeon': {
      const instance = text(p.instance) || fromKey(p.key) || 'a dungeon';
      return `We've entered ${instance}${atLevel}. Give me tips for its bosses, the notable drops for my class and any quests tied to this dungeon.`;
    }
    case 'profession': {
      const skill = text(p.skill) || fromKey(p.key).split(':')[0] || 'a profession';
      if (p.isNew === true) return `I just learned ${skill}. What should I know to level it up efficiently?`;
      const rank = int(p.rank);
      return `My ${skill} skill just reached ${rank ?? '?'}. What should I craft, train or farm next?`;
    }
    case 'talents': {
      const points = int(p.points);
      return `I have ${points ?? 'some'} unspent talent point(s)${atLevel}, and maybe new skills to learn from my class trainer. What do you recommend for my class?`;
    }
    default:
      return '';
  }
}

export function withProactiveQuestion(req) {
  if (req && req.proactive !== undefined && !text(req.question)) {
    req.question = proactiveQuestion(req.proactive);
  }
  return req;
}
