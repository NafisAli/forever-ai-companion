// Character key migration (#48). WoW Forever has no realms, so addons before
// #48 keyed every character as "First-" ("Packetloss-"); the key is now
// "First-Surname". The character that claimed the old key in the addon sends
// it as `legacyCharKey` with each request, and its memory notes and cached
// context sections move to the new key here. Running it again changes nothing.

const KEY_RE = /^[^\x00-\x1f\x7f]{1,80}$/;
const validKey = (k) => typeof k === 'string' && KEY_RE.test(k) && k.trim() === k && k !== '';

// Returns how many memory notes and cached sections moved.
export function migrateCharKey(req, { contextCache = null, memory = null } = {}) {
  const none = { notes: 0, sections: 0 };
  const from = req?.legacyCharKey;
  const to = req?.charKey;
  if (!validKey(from) || !validKey(to) || from === to) return none;

  let sections = 0;
  const old = contextCache?.[from];
  if (old && typeof old === 'object') {
    const into = (contextCache[to] ||= {});
    for (const [name, entry] of Object.entries(old)) {
      if (into[name] === undefined) into[name] = entry;
      sections += 1;
    }
    delete contextCache[from];
  }
  const notes = memory ? memory.moveCharacter(from, to).moved : 0;
  return { notes, sections };
}
