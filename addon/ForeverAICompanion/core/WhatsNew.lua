-- What's new: one plain line per change a player would notice, newest version
-- first. Written by hand at release time. The top entry may be the version
-- being released (it shows once ns.ADDON_VERSION reaches it). Shown by
-- Window:ShowWhatsNew (auto-opens once per update, and from Tinker...).
-- English-only on next.
local _, ns = ...

ns.WhatsNew = {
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
