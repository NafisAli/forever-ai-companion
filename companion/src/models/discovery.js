// Catalog-side discovery-context registry: builds the launch or API context
// each Model Catalog source needs for active model discovery. Kept above
// acp/* and config.js so models/sources/* stays circular-import-free.
import { PRESETS } from '../config.js';
import { claudeDiscoveryContext } from '../acp/claude.js';
import { antigravityDiscoveryContext } from '../acp/antigravity.js';

export const DISCOVERY_PROVIDERS = {
  'claude-code': (cfg) => claudeDiscoveryContext(cfg?.claudeCode),
  antigravity: (cfg, opts) => {
    const ctx = antigravityDiscoveryContext(cfg?.antigravity);
    return ctx && (opts?.log ? { ...ctx, log: opts.log } : ctx);
  },
  gemini: (cfg, opts) => {
    const transient = typeof opts?.apiKey === 'string' ? opts.apiKey.trim() : '';
    const saved = typeof cfg?.keys?.gemini === 'string' ? cfg.keys.gemini.trim() : '';
    const apiKey = transient || saved || null;
    if (!apiKey) return null;
    return { apiKey, baseUrl: PRESETS.gemini.baseUrl };
  },
};

export function resolveDiscoveryContext(preset, cfg, opts = {}, providers = DISCOVERY_PROVIDERS) {
  if (typeof preset !== 'string' || !providers || !Object.hasOwn(providers, preset)) return null;
  const resolve = providers[preset];
  return typeof resolve === 'function' ? resolve(cfg, opts) : null;
}
