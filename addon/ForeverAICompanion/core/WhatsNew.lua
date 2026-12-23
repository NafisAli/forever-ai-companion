-- What's new: one plain line per change a player would notice, newest version
-- first. Written by hand at release time. The top entry may be the version
-- being released (it shows once ns.ADDON_VERSION reaches it). Shown by
-- Window:ShowWhatsNew (auto-opens once per update, and from Tinker...).
-- English-only on next.
local _, ns = ...

ns.WhatsNew = {
  {
    version = "2.2.1",
    lines = {
      "The chat list is wider, its scrollbar no longer covers the chats, and you can drag its edge to resize it.",
      "The Companion Window is fully opaque with DaylightUI, so the game no longer shows through your chats.",
      "Esc closes an open popup first (icon picker, What's new, copy box) and the Companion Window only after that.",
      "A background update interrupted by combat or Alt+Z no longer shows up as a lost question.",
      "In the companion app, a stopped question now shows once as cancelled instead of staying on Thinking.",
      "Claude subscription: the newest models, such as Opus 5.6 and Sonnet 5.6, appear when your own Claude Code is up to date.",
    },
  },
  {
    version = "2.2.0",
    lines = {
      "Thought whispers now appear in a collapsible Thoughts entry above the reply and stay in place once it lands; Consulted stays at the bottom.",
      "Compact HUD drops the redundant combat health bar and collapses the composer row in combat for a slimmer look while keeping reply peek clickable.",
      "Each chat row gets a topic icon (guessed on send, refined on first reply), plus a right-click 6x4 icon picker and Reset to automatic.",
      "Recent chats, Field Notes, topic icons, and your chosen assistant restore automatically if WoW wipes saved data, while respecting deleted chats.",
      "The companion Dashboard adds a local, prose-free Token usage panel with KPI totals, provider/model breakdown, trend bars, and filters.",
      "The Gemini API preset now uses the runtime Model Catalog with live model discovery when an API key is configured.",
      "README.md is now rewritten for Forever AI Companion Next.",
    },
  },
  {
    version = "2.1.0",
    lines = {
      "Replies now carry a short summary, whispered back as a thought bubble with [open] and [reply] links.",
      "The Compact HUD can show the whole reply, in and out of combat.",
      "The question box grows as you type or paste, then shrinks after Send.",
      "Each chat keeps its own unsent draft, even across chat switches and /reload.",
      "Chat-list rows show the latest reply and how long ago the chat changed.",
      "Thought whispers can be read again after a reply lands.",
      "The Rune Halo resizes in whole-pixel steps, so every size decodes cleanly.",
      "The AI model picker now lists the models your provider offers today.",
      "The assistant tells you in chat when the addon and companion app versions differ.",
      "This page: Tinker... > What's new brings it back any time.",
    },
  },
  {
    version = "2.0.0",
    lines = {
      "Field Notes: your companion keeps proactive tips and notes per character.",
      "Quick-Ask chips and Thought whispers in the Companion Window and Compact HUD.",
      "The Visual Uplink Rune Halo, with multi-Beat bursts and selective retransmit.",
      "Two Theme Modes: Blizzard and DaylightUI.",
    },
  },
}
