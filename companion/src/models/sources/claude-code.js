// ModelSource for the Claude subscription (claude-agent-acp). The agent reports
// its live catalog as the `model` select in the session's configOptions.
import { findConfigOption, flattenConfigOptions } from '../../acp/rpc.js';
import { DEFAULT_CHOICE } from './defaults.js';
import { discoverViaSession } from './session-discovery.js';

// A tiny heuristic, kept here on purpose (the providers do not report a tier).
function tierOf(...texts) {
  const s = texts.join(' ').toLowerCase();
  if (s.includes('haiku')) return 'fastest';
  if (s.includes('opus')) return 'smartest';
  if (s.includes('sonnet')) return 'balanced';
  return undefined;
}

// HEURISTIC: the agent does not flag aliases, so this is inferred. Family aliases (`sonnet`, `opus`, `default`...) have no `claude-` prefix;
// concrete versioned ids (`claude-opus-4-8`) do.
const isAlias = (id) => !/^claude-/i.test(id);

export function normalize(configOptions) {
  const opt = findConfigOption(configOptions, 'model');
  const entries = flattenConfigOptions(opt?.options).map((o) => {
    const id = String(o.value).trim();
    const label = String(o.name || id).trim();
    const entry = { id, label };
    if (typeof o.description === 'string' && o.description.trim()) entry.description = o.description.trim();
    const tier = id === 'default' ? undefined : tierOf(id, label);
    if (tier) entry.tier = tier;
    if (id === 'default') entry.isDefault = true;
    if (isAlias(id)) entry.alias = true;
    return entry;
  });
  // Aliases and the plan default stay first-class; concrete ids follow.
  return [...entries.filter((e) => e.alias), ...entries.filter((e) => !e.alias)];
}

// A name for an id the catalog has no entry for: "claude-sonnet-5-5" -> "Claude Sonnet 5.5", "sonnet" -> "Claude Sonnet".
export function fallbackLabel(id) {
  const s = String(id || '').trim();
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(s);
  if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}`;
  if (/^(?:sonnet|opus|haiku)$/i.test(s)) return `Claude ${s[0].toUpperCase()}${s.slice(1).toLowerCase()}`;
  return null;
}

export default {
  preset: 'claude-code',
  discoverOnStartup: true,
  // What a fresh install stores: the recommended family alias.
  defaultChoice: DEFAULT_CHOICE['claude-code'],
  // The agent's session options may list only versioned ids (`claude-sonnet-5-5`) for a stored family
  // alias (`sonnet`): the engine then matches the alias against them (see engine selectModelTarget).
  matchAlias: true,
  fallbackLabel,
  normalize,
  isSecondary: (entry) => !entry.alias,
  // ctx comes from the app (models/discovery.js): the claude-agent-acp launch, never a prompt.
  discover: (ctx) => discoverViaSession(ctx, { normalize }),
  // The last-known list: used until a session reports the live one (`hintKey` = the app window's i18n hint).
  seed: [
    { id: 'sonnet', label: 'Sonnet', tier: 'balanced', alias: true, hintKey: 'p.claudeCode.sonnet' },
    { id: 'opus', label: 'Opus', tier: 'smartest', alias: true },
    { id: 'haiku', label: 'Haiku', tier: 'fastest', alias: true },
    { id: 'default', label: "Your plan's default", isDefault: true, alias: true },
  ],
};
