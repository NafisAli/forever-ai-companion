// Repairs a retired stored model around one turn (#72). The runners wrap their turn in
// withModelRepair(): the stored choice is resolved against the Model Catalog first; if the
// agent still rejects the model, the catalog is refreshed and the turn is retried ONCE with
// the fallback. Only after a turn succeeds is the substitution reported (the app then rewrites
// the stored choice and tells the player once). Reads never launch a discovery: refresh() runs
// only after a real model rejection and only while no live catalog is known.
import defaultCatalog from './catalog.js';

let repairHook = null;

// fn({ preset, id, label, substitutedFrom, fromLabel, reason }) | null
export function setModelRepairHook(fn) {
  repairHook = typeof fn === 'function' ? fn : null;
}

// The one-line, English-only notice shown in the app window.
export function modelRepairNotice({ label, fromLabel, substitutedFrom, reason }) {
  const was = fromLabel || substitutedFrom;
  const now = label || "your plan's default";
  return reason === 'unknown'
    ? `${was} isn't available any more, now using ${now}.`
    : `${was} was retired, now using ${now}.`;
}

function report(preset, r) {
  if (!r?.substitutedFrom) return;
  try { repairHook?.({ preset, ...r }); } catch { /* a notice must never fail a turn */ }
}

// run(modelId) -> the turn's result; isRejected(error) -> true for a model-rejected error.
export async function withModelRepair({ preset, chosen, run, isRejected, catalog = defaultCatalog }) {
  const first = catalog.resolve(preset, chosen);
  let result;
  try {
    result = await run(first.id);
  } catch (e) {
    if (!isRejected?.(e)) throw e;
    if (catalog.list(preset).source !== 'live') await catalog.refresh(preset);
    // What the agent rejected is retired for us, even if it is still listed.
    const next = catalog.resolve(preset, first.id, { force: true });
    if (next.id === first.id) throw e;
    const second = { ...next, substitutedFrom: String(chosen ?? '').trim() || first.id };
    if (first.substitutedFrom) second.fromLabel = first.fromLabel;
    else if (!second.fromLabel) second.fromLabel = second.substitutedFrom;
    try {
      result = await run(next.id);
    } catch { throw e; }
    report(preset, second);
    return result;
  }
  report(preset, first);
  return result;
}
