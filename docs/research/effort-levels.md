# Effort levels and defaults per model: Claude subscription and Antigravity

Research for issue #101. Measured 2026-12-24 on Windows with `agy` 1.6.3, `claude` 2.1.357 and `claude-agent-acp` 0.117.1 (SDK 0.3.341), on one Claude account and one Google account.

Claims are marked **[observed]** (a probe showed it), **[source]** (read in installed code or T3 Code) or **[documented]** (vendor docs or changelog).

## Short answers

**1. Can one discovery session walk the models?**

- **Antigravity: yes, but a plain walk records wrong defaults.** Levels are right. The level shown after a switch is carried over from the previous model, even when nobody picked one. Selecting an Orchestrator (which has no level) before each model clears it, and the model then shows its own default. The whole job takes about 3 s, nearly all of it start-up; each switch takes 3 to 8 ms. **[observed]**
- **Claude: do not walk through the adapter.** It works, but takes about 12 s, never names a default, and each full model id (`claude-opus-5-5`) makes Claude Code send a real one-token request to that model. One SDK session, using only control requests, gives levels and defaults for all 16 models in 1.3 s with no model request. **[observed]**
- **Left behind:** Antigravity leaves the known stub, plus a row in `conversation_summaries.db` and a log file that `removeSessionStub` does not remove. Claude leaves no transcript. **[observed]**

**2. What is Claude's real default?** The companion can name it. Claude Code reports the level it will use as `applied.effort` in its `get_settings` answer. It is `medium` for Opus 5.5 and 5.6, Sonnet 5.5 and 5.6, Fable 5.2 and Haiku 5.5; `xhigh` for Opus 4.7; `high` for the other models with effort. **[observed]**, and it matches the Claude Code docs **[documented]**. The API's defaults differ for three models, so the API page is the wrong source for the subscription.

**3. Does going back to the default work mid-session?**

- **Claude: yes.** Set the effort option to `default`. Claude Code returns to the current model's own default. **[observed]**
- **Antigravity: only by naming the level.** There is no `default` value (error -32602), so the companion must store each model's default and send it. **[observed]**

**4. What do models without effort report?** Both leave out the `thought_level` option completely. Setting one anyway returns error -32602. In Claude's model list, `supportsEffort` and `supportedEffortLevels` are absent and `applied.effort` is `null`. Affected: Claude Haiku 4.5 and both Antigravity Orchestrators. **[observed]**

## Claude subscription

Levels, names and defaults are **[observed]**. "API default" is **[documented]**.

| Model id | Name | Levels, in order | Claude Code default | API default |
| --- | --- | --- | --- | --- |
| `default` | Default (recommended), now Sonnet 5.6 | low, medium, high, xhigh, max | medium | medium |
| `opus` | Opus 5.6 | low, medium, high, xhigh, max | medium | medium |
| `fable` | Fable 5.2 | low, medium, high, xhigh, max | medium | **high** |
| `sonnet` | Sonnet 5.6 | low, medium, high, xhigh, max | medium | medium |
| `haiku` | Haiku 5.5 | low, medium, high, xhigh, max | medium | medium |
| `claude-opus-5-5` | Opus 5.5 | low, medium, high, xhigh, max | medium | medium |
| `claude-sonnet-5-5` | Sonnet 5.5 | low, medium, high, xhigh, max | medium | **high** |
| `claude-fable-5-1` | Fable 5.1 | low, medium, high, xhigh, max | high | high |
| `claude-haiku-4-5-20251001` | Haiku 4.5 | none | none | none |
| `claude-sonnet-5` | Sonnet 5 | low, medium, high, xhigh, max | high | high |
| `claude-opus-5` | Opus 5 | low, medium, high, xhigh, max | high | high |
| `claude-fable-5` | Fable 5 | low, medium, high, xhigh, max | high | high |
| `claude-opus-4-8` | Opus 4.8 | low, medium, high, xhigh, max | high | high |
| `claude-opus-4-7` | Opus 4.7 | low, medium, high, xhigh, max | xhigh | **high** |
| `claude-opus-4-6` | Opus 4.6 | low, medium, high, max | high | high |
| `claude-sonnet-4-6` | Sonnet 4.6 | low, medium, high, max | high | high |

- **Display names:** the adapter sends Default, Low, Medium, High, Xhigh and Max. It builds them by capitalising the id, so "Xhigh" is not Anthropic's wording. **[observed, source]**
- **Descriptions:** none are sent per level. The option only says "Available effort levels for this model". **[observed]** The docs have two sets **[documented]**:

| Level | Effort page (API) | Claude Code page, "When to use it" |
| --- | --- | --- |
| low | Most efficient. Significant token savings with some capability reduction. | Quick exchanges where you review each result |
| medium | Balanced approach with moderate token savings. | Day-to-day engineering work with a clear scope |
| high | Spends as many tokens as the task needs for excellent results. | Work where verification matters or edge cases are likely |
| xhigh | Extended capability for long-horizon work. | Deeper reasoning at higher token spend |
| max | Absolute maximum capability with no constraints on token spending other than the output token limit. | Hard problems you want Claude to work through without you |

The Claude Code column is shortened. Both sets are written for coding work, so in-game text needs its own wording.

## Antigravity

Everything here is **[observed]** unless marked. "Default" is the level shown when the model is entered with no level to carry over.

| Model id | Name | Levels, in order | Default | Google's docs |
| --- | --- | --- | --- | --- |
| `gemini-4-neon` (plan default) | Gemini Neon | low, medium, high, xhigh | high | High |
| `gemini-4-carbon` | Gemini Carbon | low, medium, high | medium | not named; "most" are Medium |
| `gemini-helium` | Gemini Helium | low, medium, high, xhigh | medium | **High** (conflict) |
| `gemini-4-hydrogen` | Gemini Hydrogen | low, medium, high, xhigh | medium | not named; "most" are Medium |
| `gemini-pro-orchestrator-neon` | Orchestrator (Neon) | none | none | effort does not apply |
| `gemini-pro-orchestrator` | Orchestrator (Carbon) | none | none | effort does not apply |
| `claude-opus-5-5` | Claude Opus 5.5 | low, medium, high | medium | not found |
| `claude-sonnet-5-5` | Claude Sonnet 5.5 | low, medium, high | medium | not found |

- **Display names:** Low, Medium, High and **Extra** (for `xhigh`).
- **Descriptions:** none, for models or levels.

### How the level carries over

- A level the next model offers is kept: Neon at `low`, then Carbon, shows `low`.
- `xhigh` becomes `high` on a model without `xhigh`.
- A model without levels clears it. The next model shows its own default.
- This also happens in a fresh session. It starts on Neon at `high`, so switching to Carbon shows `high`, not Carbon's `medium`.
- The old `session/set_model` call carries the level over too.
- Nothing is saved between sessions: every new session started on Neon at `high`.

## Recommended way to discover this

### Claude

1. Start one session with the SDK that ships inside the installed adapter, using the environment from `claudeDiscoveryContext`, `settingSources: []`, `tools: []`, `persistSession: false` and an input stream that never yields.
2. Read `initializationResult().models` for ids, names and `supportedEffortLevels`.
3. For each model, call `applyFlagSettings({ model })`, then read `getSettings().applied.effort`.
4. Do not use `setModel` or the adapter's model option for this.

Cost: 333 ms to start, 92 ms for 16 models, 1.3 s in total. No model request.

Risks:

- `getSettings` works but is missing from the SDK's `Query` type, and `applied` is not a typed field. Treat a missing value as "unknown" and show `Default` without a name.
- `applied.effort` reflects environment variables and organisation limits. That is right for "what will run", but an inherited `CLAUDE_CODE_EFFORT_LEVEL` would be read as the default.
- An unknown model id still returns a level (`high`), so only ask about ids in the list.

If only levels are needed, a single `session/new` is enough: declare `_meta.jetbrains.air` in the client capabilities and the adapter attaches `reasoningEfforts` to every model row. Ignore its `recommended` value. It is `medium` whenever offered, which is wrong for the models that default to `high` or `xhigh`.

### Antigravity

1. Use the existing discovery session.
2. Record the level of the starting model from `session/new`.
3. For every other model, select an Orchestrator first, then the model, and record the level.
4. Close, let the process exit, and run `removeSessionStub`.

Cost: about 2 to 2.7 s for `session/new`, then under 0.1 s for the walk. No prompt.

If the plan has no Orchestrator, no way to clear the level was found. Record the levels and mark the default unknown for all models except the starting one.

### Sending the level in chat

- **Antigravity: always send a level.** `configureSession` skips the effort step when no effort is set (`companion/src/acp/engine.js:441`), so "use the default" on Carbon would run `high`.
- **Claude: send `default` when the player returns to it.** The same skip would leave the earlier level in place.
- **Resend the level after every model change.** Claude's adapter keeps a picked level across models, but drops it when it passes through Haiku 4.5.

## Evidence

Scripts and raw output: kept locally, not in the repo.

| Command | What it shows | Output |
| --- | --- | --- |
| `node walk.mjs antigravity` | Plain walk, picks, leaks. 3.7 s in total | `antigravity-walk.json` |
| `node agy2.mjs` | Orchestrator reset and every carry-over case | `antigravity-carry.json` |
| `node agy3.mjs` | `session/set_model`, second session in one process (39 ms), clean-up | `antigravity-setmodel.json` |
| `node walk.mjs claude` | Adapter walk: 11.3 s for the models, 12.4 s in total | `claude-walk.json` |
| `node claude-sdk.mjs` | Levels and defaults for 16 models on the real account | `claude-sdk.json` |
| `node mock.mjs`, `mock2.mjs`, `mock3.mjs` | Requests Claude Code makes, against a local server with a dummy key | console only |
| `node mock-adapter.mjs` | The same through the adapter, plus `reasoningEfforts` | console only |

**The one-token request [observed on the local server].** `setModel` with a full id sent `POST /v1/messages?beta=true` with that model, `max_tokens: 1` and the message "Hi", once per model per process. Family names (`opus`, `sonnet`) and `applyFlagSettings({ model })` sent none. In the real walk the 11 full ids took 487 to 2,275 ms on first use and about 2 ms afterwards, while family names took 3 to 7 ms, which fits the same behaviour.

Source:

- `claude-agent-acp/dist/session-effort.js`: `recommendedEffortLevel` (medium, else first), `buildEffortConfigOption` (`default` row), `effortForModelSwitch` (carry-over), `toSdkEffortLevel` (`default` becomes `null`).
- `claude-agent-acp/dist/session-config-options.js:256`: the model option calls `query.setModel`.
- `claude-agent-sdk/sdk.d.ts:1573-1613`: `ModelInfo` has no default level. Line 3373: `effortLevel: null` "goes to the model's default effort". Line 7033: `applied.effort` is the level for the next message.
- T3 Code `67f3aacf`, `Drivers/AntigravityDriver.ts:968-985`: it does walk every model in its catalog probe and trusts each value as the default, so the carry-over problem would affect it too. This corrects the ticket's note.
- T3 Code `model-manifest.json`: T3 also ships hand-written Claude defaults. They match the table above except Sonnet 5.5, which it lists as `high`.

Documentation:

- Claude Code defaults and levels: https://code.claude.com/docs/en/model-config
- API defaults and level descriptions: https://platform.claude.com/docs/en/build-with-claude/effort
- Antigravity levels and defaults: https://antigravity.google/docs/models
- Antigravity changelog: https://raw.githubusercontent.com/google-antigravity/antigravity-cli/main/CHANGELOG.md. 1.3.4: a model without a level gets "the server's default for that model, otherwise medium, otherwise the lowest available". 1.5.31: `agy acp` honours "each model family's server-configured default reasoning effort when selecting a non-default model family".

## What the probes left behind

- **Plan use:** the real Claude adapter walk ran before the one-token request was known. It selected 11 full model ids, so it very probably sent 11 one-token requests on the user's plan. No `session/prompt` was sent. No later probe on the real account selected a full id that way.
- **Antigravity:** four sessions were opened, more than the one planned, to separate defaults from carry-over. All four stubs were removed with `removeSessionStub`. Four rows in `conversation_summaries.db` and three files in `antigravity-acp/log/` and an empty crash log remain. `agy` also refreshed its own `builtin/` and `cache/` files.
- **Claude:** no transcript. Claude Code refreshed its own caches in `~/.claude.json` and `~/.claude` and rotated one backup.
- No tracked file changed, and no process started by the probes is still running.

## Unverified

- Whether Helium's default is really `medium`. `agy acp` shows `medium`; Google's docs say High. If the server sends no default for Helium, `medium` may only be the fallback. The same doubt applies to every `medium` in the Antigravity table.
- Other plans and accounts. Free Antigravity plans may list different models and no Orchestrator.
- The level the vendor finally applied to an answer. No prompt was sent, so this rests on what each tool reports.
- Whether the one-token request counts visibly against plan limits.
- macOS, and Claude Code versions other than 2.1.357.
