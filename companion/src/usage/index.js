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

export function getUsageLedger() {
  if (!defaultLedger) {
    defaultLedger = createUsageLedger({ versions: defaultUsageVersions });
  }
  return defaultLedger;
}
