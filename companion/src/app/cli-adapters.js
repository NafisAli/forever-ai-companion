// Subscription-CLI adapter registry: encapsulates login checks, setup/auth
// HTTP actions, and teardown for each subscription CLI (Claude Code, Codex,
// Antigravity). Kept separate from the Model Catalog so controller.js and
// server.js stay free of per-CLI switches and pass-through routes.
import { authStatus, findClaudeCode, openInstall, openLogin } from '../claude-code.js';
import { claudeAcpStatus, installClaudeAcp } from '../acp/claude.js';
import {
  codexAuthStatus, codexInstallState, codexSearchState, codexVersion, findCodex, installCodex, openCodexLogin, searchCodex,
} from '../providers/legacy/codex.js';
import {
  antigravityAuthStatus, antigravityLoginState, cancelAntigravityLogin, findAntigravity, notifyAntigravityLoggedIn,
  openAntigravityInstall, resetAntigravityAuthCache, startAntigravityLogin, stopAntigravityLogin, submitAntigravityLoginCode,
} from '../acp/antigravity.js';
import { closeProviderSessions, sandboxDir } from '../providers/index.js';
import * as sys from './system.js';
import { err, t } from '../i18n.js';

export const claudeCodeCliAdapter = {
  provider: 'claude-code',
  async checkLogin(cfg) {
    const found = findClaudeCode(cfg.claudeCode.bin);
    if (!found) return false;
    const s = await authStatus(found.path);
    return s.error ? null : s.loggedIn;
  },
  actions({ getConfig, noteSignIn, log }) {
    return {
      async 'claude-status'() {
        const cfg = getConfig();
        const found = findClaudeCode(cfg.claudeCode.bin);
        const acp = claudeAcpStatus(cfg.claudeCode);
        const out = found
          ? { installed: true, source: found.source, acp, ...(await authStatus(found.path)) }
          : { installed: false, loggedIn: false, acp };
        noteSignIn('claude-code', out);
        return out;
      },
      'claude-acp-install'() {
        const cfg = getConfig();
        const acp = claudeAcpStatus(cfg.claudeCode);
        if (acp.installed) return { already: true, acp };
        installClaudeAcp({ version: cfg.claudeCode.acpVersion, log }).catch(() => { /* reported by claude-status */ });
        return { started: true, acp: claudeAcpStatus(cfg.claudeCode) };
      },
      'claude-install'() {
        openInstall();
        return {};
      },
      'claude-login'() {
        const found = findClaudeCode(getConfig().claudeCode.bin);
        if (!found) throw err('installClaudeFirst');
        openLogin(found.path);
        return {};
      },
    };
  },
};

export const codexCliAdapter = {
  provider: 'codex',
  async checkLogin(cfg) {
    const found = findCodex(cfg.codex.bin);
    if (!found) return false;
    const s = await codexAuthStatus(found.path);
    return s.error ? null : s.loggedIn;
  },
  actions({ getConfig, save, noteSignIn, log }) {
    return {
      async 'codex-status'() {
        const install = codexInstallState();
        const search = codexSearchState();
        const found = findCodex(getConfig().codex.bin);
        const out = found
          ? { installed: true, source: found.source, install, search, ...(await codexAuthStatus(found.path)) }
          : { installed: false, loggedIn: false, install, search };
        noteSignIn('codex', out);
        return out;
      },
      // Already installed (any way): nothing to do. Otherwise the app downloads
      // the official build in the background; codex-status reports the progress.
      'codex-install'() {
        const found = findCodex(getConfig().codex.bin);
        if (found) return { already: true, source: found.source };
        installCodex({ log }).catch(() => { /* reported by codex-status */ });
        return { started: true };
      },
      // Looks for Codex all over the PC (running programs, then the disks) in the
      // background; codex-status reports how it goes. What it finds is remembered.
      'codex-search'() {
        const found = findCodex(getConfig().codex.bin);
        if (found) return { already: true, source: found.source };
        searchCodex({ log }).then((file) => { if (file) save({ codex: { bin: file } }); }).catch(() => {});
        return { started: true };
      },
      // The player points at a codex.exe Codex installed some other way.
      async 'codex-pick'() {
        const file = await sys.pickFile({
          title: t(sys.isMac ? 'pickCodexMac' : 'pickCodex'),
          filter: 'Codex (codex*.exe;codex.cmd)|codex*.exe;codex.cmd',
        });
        if (!file) return { cancelled: true };
        if (!(await codexVersion(file))) throw err(sys.isMac ? 'codexPickInvalidMac' : 'codexPickInvalid');
        save({ codex: { bin: file } });
        return { path: file };
      },
      'codex-login'() {
        const found = findCodex(getConfig().codex.bin);
        if (!found) throw err('installCodexFirst');
        openCodexLogin(found.path);
        return {};
      },
    };
  },
};

export const antigravityCliAdapter = {
  provider: 'antigravity',
  async checkLogin(cfg) {
    const found = findAntigravity(cfg.antigravity.bin);
    if (!found) return false;
    const s = await antigravityAuthStatus(found.path, { useDefaultProfile: Boolean(cfg.antigravity?.useDefaultProfile) });
    return s.error ? null : s.loggedIn;
  },
  actions({ getConfig, save, noteSignIn, checkLogin, openUrl, version }) {
    return {
      async 'antigravity-status'() {
        const cfg = getConfig();
        const found = findAntigravity(cfg.antigravity.bin);
        const login = antigravityLoginState();
        const useDefaultProfile = Boolean(cfg.antigravity?.useDefaultProfile);
        if (!found) return { installed: false, loggedIn: false, useDefaultProfile, login };
        if (login.phase === 'starting' || login.phase === 'submitting') {
          return { installed: true, source: found.source, loggedIn: false, useDefaultProfile, login };
        }
        const out = {
          installed: true,
          source: found.source,
          useDefaultProfile,
          ...(await antigravityAuthStatus(found.path, { useDefaultProfile })),
        };
        if (out.loggedIn) notifyAntigravityLoggedIn();
        out.login = antigravityLoginState();
        noteSignIn('antigravity', out);
        return out;
      },
      'antigravity-profile'({ useDefaultProfile } = {}) {
        const next = Boolean(useDefaultProfile);
        save({ antigravity: { useDefaultProfile: next } });
        resetAntigravityAuthCache();
        closeProviderSessions().catch(() => {});
        return { useDefaultProfile: next };
      },
      'antigravity-install'() {
        openAntigravityInstall();
        return {};
      },
      async 'antigravity-login'({ mode } = {}) {
        const cfg = getConfig();
        const found = findAntigravity(cfg.antigravity.bin);
        if (!found) throw err('installAntigravityFirst');
        const useDefaultProfile = Boolean(cfg.antigravity?.useDefaultProfile);
        const login = await startAntigravityLogin(found.path, sandboxDir(), {
          mode: mode === 'code' ? 'code' : 'auto',
          clientVersion: version,
          useDefaultProfile,
          openUrl,
          onLoggedIn: () => checkLogin(),
        });
        if (login.phase === 'succeeded') {
          const s = await antigravityAuthStatus(found.path, { useDefaultProfile });
          if (s.loggedIn) {
            notifyAntigravityLoggedIn();
            noteSignIn('antigravity', { installed: true, ...s });
            return { loggedIn: true, login: antigravityLoginState() };
          }
        }
        return { loggedIn: false, login };
      },
      async 'antigravity-login-code'({ code } = {}) {
        const cfg = getConfig();
        const found = findAntigravity(cfg.antigravity.bin);
        if (!found) throw err('installAntigravityFirst');
        const useDefaultProfile = Boolean(cfg.antigravity?.useDefaultProfile);
        await submitAntigravityLoginCode(code);
        const s = await antigravityAuthStatus(found.path, { useDefaultProfile });
        if (s.loggedIn) notifyAntigravityLoggedIn();
        const out = { installed: true, source: found.source, ...s, login: antigravityLoginState() };
        noteSignIn('antigravity', out);
        return { loggedIn: Boolean(out.loggedIn), login: out.login };
      },
      async 'antigravity-login-cancel'() {
        await cancelAntigravityLogin();
        return { login: antigravityLoginState() };
      },
    };
  },
  stop() {
    stopAntigravityLogin();
  },
};

export const DEFAULT_CLI_ADAPTERS = [
  claudeCodeCliAdapter,
  codexCliAdapter,
  antigravityCliAdapter,
];
