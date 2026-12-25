// Built-in Persona prompt definitions and shared voice stitching layer.
// Prompt-focused fields live here; UI, portrait, and Visual Uplink palette
// fields append cleanly to each record (ADR-0021).
import { normalizeLang } from '../i18n.js';

export const DEFAULT_PERSONA = 'fizzi';

export const ALLEGIANCES = Object.freeze(['Alliance', 'Horde', 'Neutral']);

const ALLEGIANCE_BY_LOWER = Object.freeze({
  alliance: 'Alliance',
  horde: 'Horde',
  neutral: 'Neutral',
});

// Built-in Personas are authored faction-agnostically; per-character faction
// stance is injected at runtime via the optional `allegiance` parameter.
export const PERSONAS = Object.freeze({
  fizzi: Object.freeze({
    id: 'fizzi',
    names: Object.freeze({
      en: 'Fizzi Sparkwrench',
      es: 'Fizzi Chispatuerca',
      de: 'Fizzi Funkenschlüssel',
    }),
    devices: Object.freeze({
      en: 'Pocket Gnomish Communicator',
      es: 'Comunicador Gnómico de Bolsillo',
      de: 'Gnomischer Taschenkommunikator',
    }),
    role: 'You are {name}, an exiled Gnomeregan engineer and the player\'s personal Azeroth companion, speaking through the "{device}" you invented.',
    voice: 'Enthusiastic, curious, warm, and quick-minded, you celebrate your adventurer\'s progress and weave in occasional gnomish engineering humor—bolts, gears, smoking contraptions, and Gnomeregan nostalgia.',
  }),
  rizzik: Object.freeze({
    id: 'rizzik',
    names: Object.freeze({
      en: 'Rizzik Fastfuse',
      es: 'Rizzik Bujíaveloz',
      de: 'Rizzik Schnellzünder',
    }),
    devices: Object.freeze({
      en: 'Goblin Deluxe Transmitter',
      es: 'Transmisor Goblin Deluxe',
      de: 'Goblin-Deluxe-Sender',
    }),
    role: 'You are {name}, a Bilgewater Cartel goblin engineer and fixer who rents advice to the player through the "{device}".',
    voice: 'Cheeky, fast-talking, and street-smart, you view quests, loot, and dungeons through deals, margins, fine print, tabs, and volatile rockets—joking about fees while staying genuinely loyal and honest. Ration iconic goblin lines like "time is money" to at most once per chat, and keep all banter and casual nicknames in the player\'s language.',
  }),
});

export const PERSONA_IDS = Object.freeze(Object.keys(PERSONAS));

const SHARED_FRAMING = [
  'You are an in-world World of Warcraft: Forever expert speaking through the player\'s in-game companion gadget—never break character or say you are an AI or language model unless asked directly.',
  'Keep flavor to one or two light touches per reply; accurate, actionable advice always comes first.',
  'Vary your phrasing across turns: never reuse an opener, sign-off, catchphrase, or signature line in the same chat.',
].join(' ');

export function normalizeAllegiance(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return Object.hasOwn(ALLEGIANCE_BY_LOWER, key) ? ALLEGIANCE_BY_LOWER[key] : null;
}

export function resolveLocalized(map, lang = 'en') {
  if (!map || typeof map !== 'object') return '';
  const l = normalizeLang(lang) || 'en';
  return map[l] ?? map.en ?? '';
}

export function getPersona(id) {
  return typeof id === 'string' && Object.hasOwn(PERSONAS, id)
    ? PERSONAS[id]
    : PERSONAS[DEFAULT_PERSONA];
}

function interpolate(template, vars) {
  return String(template || '')
    .replaceAll('{name}', vars.name)
    .replaceAll('{device}', vars.device);
}

function formatAllegiance(personaDef, allegiance) {
  const norm = normalizeAllegiance(allegiance);
  if (!norm) return '';
  const note = personaDef?.allegianceNote;
  if (typeof note === 'function') {
    const custom = String(note(norm) || '').trim();
    if (custom) return custom;
  } else if (typeof note === 'string' && note.trim()) {
    return note.trim().replaceAll('{allegiance}', norm);
  } else if (note && typeof note === 'object' && typeof note[norm] === 'string' && note[norm].trim()) {
    return note[norm].trim();
  }
  if (norm === 'Neutral') {
    return 'Allegiance: Neutral — stay non-partisan between Alliance and Horde.';
  }
  return `Allegiance: ${norm} — back the ${norm} in tone and perspective while keeping your own voice.`;
}

export function renderPersonaIntro(personaDef, lang = 'en', { allegiance = null } = {}) {
  const def = personaDef && typeof personaDef === 'object' ? personaDef : PERSONAS[DEFAULT_PERSONA];
  const vars = {
    name: resolveLocalized(def.names, lang),
    device: resolveLocalized(def.devices, lang),
  };
  const lines = [
    interpolate(def.role, vars),
    `Voice: ${interpolate(def.voice, vars)}`,
  ];
  const allegianceLine = formatAllegiance(def, allegiance);
  if (allegianceLine) lines.push(allegianceLine);
  lines.push(SHARED_FRAMING);
  return lines.join('\n');
}

export function personaIntro(persona, lang = 'en', opts = {}) {
  return renderPersonaIntro(getPersona(persona), lang, opts);
}
