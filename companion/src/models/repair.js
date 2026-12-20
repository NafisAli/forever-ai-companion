// Repairs a retired stored model around one turn (#72). The runners wrap their turn in
// withModelRepair(): the stored choice is resolved against the Model Catalog first; if the
// agent still rejects the model, the turn is retried ONCE with the fallback.
//
// Rule: a per-turn fallback is always fine, but the stored choice is rewritten (and the player
// told) only with proof the model is gone: the catalog is live AND the id is absent from it.
// Otherwise (seed-only catalog, or the id is still listed) the fallback serves that turn only.
// The turn path never launches a discovery: it reads whatever catalog exists, and the app
// window's own refresh (GET /api/models) catches the catalog up later.
import defaultCatalog from './catalog.js';

let repairHook = null;
let repairLog = () => {};

// fn({ preset, id, label, substitutedFrom, fromLabel, reason }) | null
export function setModelRepairHook(fn) {
  repairHook = typeof fn === 'function' ? fn : null;
}

export function setModelRepairLog(fn) {
  repairLog = typeof fn === 'function' ? fn : () => {};
}

// The one-line, English-only notice shown in the app window.
export function modelRepairNotice({ label, fromLabel, substitutedFrom, reason }) {
  const was = fromLabel || substitutedFrom;
  const now = label || "your plan's default";
  return reason === 'unknown'
    ? `${was} isn't available any more, now using ${now}.`
    : `${was} was retired, now using ${now}.`;
}

function report(preset, r, catalog, stored) {
  if (!r?.substitutedFrom) return;
  if (!catalog.isGone(preset, stored)) {
    repairLog(`Model ${r.substitutedFrom} used ${r.id} for one turn (not proven retired: the stored choice is kept).`);
    return;
  }
  try { repairHook?.({ preset, ...r }); } catch { /* a notice must never fail a turn */ }
}

// run(modelId) -> the turn's result; isRejected(error) -> true for a model-rejected error.
export async function withModelRepair({ preset, chosen, run, isRejected, catalog = defaultCatalog }) {
  const stored = String(chosen ?? '').trim();
  const first = catalog.resolve(preset, chosen);
  let result;
  try {
    result = await run(first.id);
  } catch (e) {
    if (!isRejected?.(e)) throw e;
    // What the agent rejected is replaced for this turn, even if it is still listed.
    const next = catalog.resolve(preset, first.id, { force: true });
    if (next.id === first.id) throw e;
    const second = { ...next, substitutedFrom: stored || first.id };
    if (first.substitutedFrom) second.fromLabel = first.fromLabel;
    try {
      result = await run(next.id);
    } catch (e2) {
      repairLog(`Model fallback ${next.id} for ${preset} also failed: ${String(e2?.message || e2).slice(0, 200)}`);
      throw e;
    }
    report(preset, second, catalog, stored);
    return result;
  }
  report(preset, first, catalog, stored);
  return result;
}
