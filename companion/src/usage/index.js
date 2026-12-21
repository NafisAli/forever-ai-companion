// Public entrypoint for the local Token Usage Ledger deep module.
// See docs/adr/0019-local-token-usage-ledger.md.
import { EDITION, getBuildGitSha } from '../identity.js';
import { bundledAddonVersion } from '../install.js';
import {
  USAGE_SCHEMA_VERSION,
  VALID_KINDS,
  VALID_OUTCOMES,
  extractExtendedUsage,
  normalizeUsageRecord,
  sanitizeContextTelemetry,
  sanitizeContextUsage,
  sanitizeCost,
  sanitizeExtras,
  sanitizeRawUsage,
  sanitizeRecord,
  sanitizeToolsTelemetry,
} from './schema.js';
import { createUsageLedger, listMonthlyFiles, utcMonthFile } from './store.js';

export {
  USAGE_SCHEMA_VERSION,
  VALID_KINDS,
  VALID_OUTCOMES,
  createUsageLedger,
  extractExtendedUsage,
  listMonthlyFiles,
  normalizeUsageRecord,
  sanitizeContextTelemetry,
  sanitizeContextUsage,
  sanitizeCost,
  sanitizeExtras,
  sanitizeRawUsage,
  sanitizeRecord,
  sanitizeToolsTelemetry,
  utcMonthFile,
};

let appVersionOverride = null;
let cachedAddonVer;
let defaultLedger = null;

export function setUsageAppVersion(version) {
  appVersionOverride = typeof version === 'string' && version.trim() ? version.trim() : null;
}

function getBundledAddonVersion() {
  if (cachedAddonVer !== undefined) return cachedAddonVer;
  try {
    cachedAddonVer = bundledAddonVersion() || null;
  } catch {
    cachedAddonVer = null;
  }
  return cachedAddonVer;
}

export function defaultUsageVersions() {
  const addonVersion = getBundledAddonVersion();
  return {
    appVersion: appVersionOverride || addonVersion || null,
    edition: EDITION,
    gitSha: getBuildGitSha(),
    addonVersion,
    nodeVersion: process.version,
  };
}

export function extractProviderMeta(cfg, { proactive = false, canSearchFn = null } = {}) {
  const providerId = String(cfg?.provider || 'unknown');
  const preset = cfg?.preset || null;
  let requestedModel = null;
  let effort = null;

  if (providerId === 'anthropic') {
    requestedModel = cfg?.anthropic?.model || null;
    effort = cfg?.anthropic?.effort || null;
  } else if (providerId === 'openai') {
    requestedModel = cfg?.openai?.model || null;
    effort = cfg?.openai?.params?.reasoning_effort || null;
  } else if (providerId === 'claude-code') {
    requestedModel = cfg?.claudeCode?.model || null;
    effort = cfg?.claudeCode?.effort || null;
  } else if (providerId === 'codex') {
    requestedModel = cfg?.codex?.model || null;
    effort = cfg?.codex?.effort || null;
  } else if (providerId === 'antigravity') {
    requestedModel = cfg?.antigravity?.model || null;
    effort = cfg?.antigravity?.effort || null;
  }

  const webSearchEnabled = proactive
    ? false
    : (typeof canSearchFn === 'function' ? Boolean(canSearchFn(cfg)) : Boolean(cfg?.webSearch !== false));

  return {
    id: providerId,
    preset,
    requestedModel,
    effort,
    webSearchEnabled,
  };
}

export function getUsageLedger() {
  if (!defaultLedger) {
    defaultLedger = createUsageLedger({ versions: defaultUsageVersions });
  }
  return defaultLedger;
}
