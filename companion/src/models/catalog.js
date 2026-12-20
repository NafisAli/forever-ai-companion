// Model Catalog: what models each provider offers. Callers only use list() and
// observe(); how a provider reports its models lives in models/sources/.
import { SOURCES } from './sources/index.js';

export function createCatalog(sources = SOURCES) {
  const byPreset = new Map(sources.map((s) => [s.preset, s]));
  const live = new Map(); // preset -> { models, fetchedAt }

  return {
    // -> { models: ModelEntry[], source: 'live'|'seed', fetchedAt }
    list(preset) {
      const src = byPreset.get(preset);
      if (!src) return { models: [], source: 'seed', fetchedAt: null };
      const hit = live.get(preset);
      if (hit) return { models: hit.models.map((m) => ({ ...m })), source: 'live', fetchedAt: hit.fetchedAt };
      return { models: src.seed.map((m) => ({ ...m })), source: 'seed', fetchedAt: null };
    },
    // Feed a catalog seen during a normal session (free refresh).
    observe(preset, raw, extra) {
      const src = byPreset.get(preset);
      if (!src) return;
      let models;
      try { models = src.normalize(raw, extra); } catch { return; }
      if (!Array.isArray(models) || !models.length) return;
      live.set(preset, { models, fetchedAt: Date.now() });
    },
  };
}

const catalog = createCatalog();
export default catalog;
export const { list, observe } = catalog;
