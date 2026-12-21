# One-Click Macro Creation

Forever AI Companion renders macros in replies as copy-only blocks (`Window:ShowCopy`) and does not call `CreateMacro`, `EditMacro`, `DeleteMacro`, or `PickupMacro` to write into the player's macro book.

## Why this is out of scope

The companion is a read-only advisor, not an addon that mutates player combat or action-bar state from model output. Letting AI-generated replies write directly to macro slots—even behind an explicit click—introduces safety and trust risks we intentionally avoid:

- **Untrusted model output near executable commands:** Macros can invoke arbitrary slash commands and Lua (`/run`, `/script`, `/click`, `/use`, `/cast`). Keeping macros copy-only forces the player to paste them into Blizzard's `/macro` editor themselves, creating a deliberate review step before anything lands on an action bar.
- **Destructive state mutation and slot pressure:** WoW caps account and per-character macro slots tightly. Writing macros safely would require name-collision handling, slot-selection rules, brittle risky-command heuristics, undo tracking, and combat-lockdown/taint guards—significant complexity to only partially mitigate a risk that copy-only eliminates completely.
- **Clear trust contract:** The in-game copy tooltip explicitly promises *"Macros are never created or run automatically."* Preserving a strict no-write boundary for macros (first scoped in #24 and #27) keeps that promise simple and unambiguous.

Players who ask for a macro continue to get validated `{{macro|Label}} ... {{/macro}}` blocks with a dedicated **Copy macro** button and inline link that open the pre-highlighted copy box ready for Ctrl+C.

## Prior requests

- #55: "Create macros in one click from a reply instead of copy-only"
