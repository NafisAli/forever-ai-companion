// What a fresh install stores as the model choice for each catalog-backed preset. A leaf module
// (no imports) on purpose: config.js reads it at load time, and the adapters themselves reach
// config.js through the ACP code, so importing the adapters from config.js would be a cycle.
// Each adapter exposes its entry as `defaultChoice`; callers outside config.js ask the catalog.
export const DEFAULT_CHOICE = {
  // The recommended family alias.
  'claude-code': 'sonnet',
  // The plan's own pick.
  antigravity: 'default',
  // The current fast default for the Gemini API key preset.
  gemini: 'gemini-4-hydrogen',
};
