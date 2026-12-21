// Deterministic chat topic icon classification (#57).
// Mirrors `Chats.IconKinds` in addon/ForeverAICompanion/core/Chats.lua exactly
// (same 22 gameplay kinds, narrowest-first order, English-first keywords, and
// Vanilla 1.12 / WoW Forever 1.60.1 `Interface\Icons\*` textures).

export const ICON_KINDS = Object.freeze([
  {
    id: 'fishing',
    label: 'Fishing',
    icons: ['Interface\\Icons\\Trade_Fishing', 'Interface\\Icons\\INV_Fishingpole_02', 'Interface\\Icons\\INV_Misc_Fish_02'],
    keywords: ['fishing', 'fish', 'bobber', 'lure', 'angler', 'bait', 'pole', 'deviate'],
  },
  {
    id: 'cooking',
    label: 'Cooking',
    icons: ['Interface\\Icons\\INV_Misc_Food_15', 'Interface\\Icons\\Spell_Fire_Fire', 'Interface\\Icons\\INV_Misc_Food_14'],
    keywords: ['cooking', 'cook', 'campfire', 'food', 'buff food', 'meal', 'spice'],
  },
  {
    id: 'mount',
    label: 'Mounts',
    icons: ['Interface\\Icons\\Ability_Mount_Gryphon_01', 'Interface\\Icons\\Ability_Mount_RidingHorse', 'Interface\\Icons\\Ability_Mount_JungleTiger'],
    keywords: ['mount', 'riding', 'steed', 'ram', 'saber', 'kodo', 'raptor', 'horse', 'bridle'],
  },
  {
    id: 'travel',
    label: 'Travel & Routes',
    icons: ['Interface\\Icons\\INV_Misc_Map_01', 'Interface\\Icons\\Spell_Arcane_TeleportStormwind', 'Interface\\Icons\\Ability_Mount_Gryphon_01'],
    keywords: ['flight path', 'flight', 'taxi', 'zeppelin', 'boat', 'hearthstone', 'portal', 'teleport', 'route', 'directions', 'travel', 'map'],
  },
  {
    id: 'pet',
    label: 'Pets',
    icons: ['Interface\\Icons\\Ability_Hunter_BeastTaming', 'Interface\\Icons\\Ability_Hunter_BeastCall', 'Interface\\Icons\\Ability_Hunter_MendPet'],
    keywords: ['pet', 'tame', 'beast', 'stable', 'feed pet', 'happiness', 'loyalty', 'hunter pet'],
  },
  {
    id: 'talents',
    label: 'Talents & Builds',
    icons: ['Interface\\Icons\\Ability_Marksmanship', 'Interface\\Icons\\Spell_Nature_Lightning', 'Interface\\Icons\\INV_Misc_Book_09'],
    keywords: ['talent', 'talents', 'build', 'spec', 'specialization', 'respec', 'rotation', 'bis'],
  },
  {
    id: 'macro',
    label: 'Macros & UI',
    icons: ['Interface\\Icons\\INV_Misc_Gear_01', 'Interface\\Icons\\INV_Misc_Wrench_01', 'Interface\\Icons\\Trade_Engineering'],
    keywords: ['macro', 'keybind', 'addon', 'weakauras', 'ui', 'mouseover', 'castsequence'],
  },
  {
    id: 'pvp',
    label: 'PvP',
    icons: ['Interface\\Icons\\INV_Banner_02', 'Interface\\Icons\\Ability_DualWield', 'Interface\\Icons\\INV_Sword_04'],
    keywords: ['pvp', 'battleground', 'bg', 'warsong', 'arathi', 'alterac', 'honor', 'arena', 'duel', 'gank'],
  },
  {
    id: 'dungeon',
    label: 'Dungeons & Raids',
    icons: ['Interface\\Icons\\INV_Misc_Key_03', 'Interface\\Icons\\Ability_Creature_Cursed_02', 'Interface\\Icons\\INV_Helmet_06'],
    keywords: ['dungeon', 'raid', 'boss', 'instance', 'deadmines', 'wailing caverns', 'shadowfang', 'stockade', 'scarlet', 'maraudon', 'zul', 'molten core', 'bwl', 'onyx', 'scholo', 'strath', 'attune', 'attunement', 'party'],
  },
  {
    id: 'gather',
    label: 'Gathering',
    icons: ['Interface\\Icons\\Trade_Mining', 'Interface\\Icons\\Trade_Herbalism', 'Interface\\Icons\\INV_Misc_Pelt_Wolf_01'],
    keywords: ['mining', 'mine', 'ore', 'vein', 'herbalism', 'herb', 'flower', 'skinning', 'pelt', 'hide', 'gather', 'farming node'],
  },
  {
    id: 'profession',
    label: 'Professions',
    icons: ['Interface\\Icons\\Trade_Tailoring', 'Interface\\Icons\\Trade_BlackSmithing', 'Interface\\Icons\\Trade_Alchemy', 'Interface\\Icons\\Trade_Engraving'],
    keywords: ['profession', 'craft', 'crafting', 'alchemy', 'potion', 'elixir', 'blacksmith', 'tailoring', 'leatherwork', 'enchant', 'enchanting', 'engineering', 'schematic', 'reagent', 'disenchant'],
  },
  {
    id: 'gold',
    label: 'Gold & Auction',
    icons: ['Interface\\Icons\\INV_Misc_Coin_01', 'Interface\\Icons\\INV_Misc_Coin_02', 'Interface\\Icons\\INV_Misc_Bag_08'],
    keywords: ['gold', 'silver', 'copper', 'auction', 'ah', 'vendor', 'merchant', 'sell', 'buy', 'price', 'profit', 'farm gold', 'economy'],
  },
  {
    id: 'reputation',
    label: 'Reputation',
    icons: ['Interface\\Icons\\INV_Shirt_GuildTabard_01', 'Interface\\Icons\\INV_Banner_02', 'Interface\\Icons\\INV_Misc_Gift_01'],
    keywords: ['reputation', 'rep', 'faction', 'exalted', 'revered', 'honored', 'tabard', 'quartermaster', 'guild'],
  },
  {
    id: 'gear',
    label: 'Gear & Loot',
    icons: ['Interface\\Icons\\INV_Chest_Chain_04', 'Interface\\Icons\\INV_Sword_04', 'Interface\\Icons\\INV_Shield_04'],
    keywords: ['gear', 'weapon', 'armor', 'sword', 'axe', 'staff', 'shield', 'helm', 'chest', 'ring', 'trinket', 'upgrade', 'equip', 'loot', 'drop', 'stats'],
  },
  {
    id: 'bank',
    label: 'Bags & Bank',
    icons: ['Interface\\Icons\\INV_Box_02', 'Interface\\Icons\\INV_Misc_Bag_08', 'Interface\\Icons\\INV_Misc_Bag_10'],
    keywords: ['bank', 'bag', 'bags', 'inventory', 'slot', 'slots', 'storage', 'mailbox', 'mail', 'deposit'],
  },
  {
    id: 'quest',
    label: 'Quests',
    icons: ['Interface\\Icons\\INV_Misc_Note_02', 'Interface\\Icons\\INV_Misc_Note_01', 'Interface\\Icons\\INV_Misc_Gift_01'],
    keywords: ['quest', 'quests', 'objective', 'turn in', 'turn-in', 'chain', 'escort', 'npc'],
  },
  {
    id: 'trainer',
    label: 'Class Trainer',
    icons: ['Interface\\Icons\\INV_Misc_Book_09', 'Interface\\Icons\\INV_Misc_Book_11', 'Interface\\Icons\\Spell_Holy_MagicalSentry'],
    keywords: ['trainer', 'train', 'rank', 'ability', 'abilities', 'spellbook', 'learn', 'weapon skill'],
  },
  {
    id: 'heal',
    label: 'Healing',
    icons: ['Interface\\Icons\\Spell_Holy_Heal', 'Interface\\Icons\\Spell_Nature_Rejuvenation', 'Interface\\Icons\\INV_Potion_54'],
    keywords: ['heal', 'healing', 'healer', 'bandage', 'first aid', 'hot', 'dispel', 'cleanse', 'resurrect'],
  },
  {
    id: 'magic',
    label: 'Spells & Magic',
    icons: ['Interface\\Icons\\Spell_Fire_FireBall02', 'Interface\\Icons\\Spell_Frost_FrostBolt02', 'Interface\\Icons\\Spell_Shadow_ShadowBolt'],
    keywords: ['spell', 'fireball', 'frostbolt', 'shadow', 'arcane', 'wand', 'caster', 'curse', 'totem', 'aura', 'buff'],
  },
  {
    id: 'combat',
    label: 'Combat',
    icons: ['Interface\\Icons\\Ability_DualWield', 'Interface\\Icons\\Ability_Warrior_Charge', 'Interface\\Icons\\INV_Sword_04'],
    keywords: ['combat', 'fight', 'pull', 'tank', 'dps', 'threat', 'aggro', 'interrupt', 'parry', 'dodge', 'crit', 'kill', 'solo'],
  },
  {
    id: 'leveling',
    label: 'Leveling',
    icons: ['Interface\\Icons\\Spell_Holy_FlashHeal', 'Interface\\Icons\\INV_Misc_Map_01', 'Interface\\Icons\\INV_Misc_Head_Human_01'],
    keywords: ['leveling', 'level up', 'level', 'xp', 'exp', 'grind', 'zone', 'where to go', 'next zone', 'ding'],
  },
  {
    id: 'lore',
    label: 'Lore & World',
    icons: ['Interface\\Icons\\INV_Misc_Book_09', 'Interface\\Icons\\INV_Misc_Map_01', 'Interface\\Icons\\INV_Misc_Head_Human_01'],
    keywords: ['lore', 'story', 'history', 'who is', 'why does', 'kingdom', 'azeroth', 'titan'],
  },
]);

export const ICON_KIND_IDS = Object.freeze(new Set(ICON_KINDS.map((k) => k.id)));
const ICON_KIND_BY_ID = new Map(ICON_KINDS.map((k) => [k.id, k]));

// Deterministic hash mirroring `hashSeed` in addon/ForeverAICompanion/core/Chats.lua.
function hashSeed(s) {
  let h = 5381;
  const bytes = Buffer.from(String(s ?? ''), 'utf8');
  for (let i = 0; i < bytes.length; i++) {
    h = (h * 33 + bytes[i]) % 65521;
  }
  return h;
}

export function iconForKind(kindId, chatId) {
  const entry = typeof kindId === 'string' ? ICON_KIND_BY_ID.get(kindId) : null;
  if (!entry || !entry.icons || entry.icons.length === 0) return null;
  return entry.icons[hashSeed(chatId) % entry.icons.length];
}

const SCREEN_TO_KIND = Object.freeze({
  auction: 'gold',
  merchant: 'gold',
  trainer: 'trainer',
  flightMap: 'travel',
  questOffer: 'quest',
  questReward: 'quest',
});

const TOOL_TO_KIND = Object.freeze({
  get_recipes: 'profession',
  get_storage: 'bank',
  get_abilities: 'trainer',
});

function matchKeywords(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const hay = ` ${text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim()} `;
  for (const kind of ICON_KINDS) {
    for (const kw of kind.keywords) {
      if (hay.includes(` ${kw} `) || hay.includes(` ${kw}s `)) {
        return kind.id;
      }
      // Allow prefix match on 6+ letter single-word stems (avoids "spec"->"special", "quest"->"question").
      if (kw.length >= 6 && !kw.includes(' ') && hay.includes(` ${kw}`)) {
        return kind.id;
      }
    }
  }
  return null;
}

// Deterministic metadata classifier (ACP & legacy providers alike).
// Priority: explicit question keywords -> MCP/context signals -> Almanac topic titles -> answer keywords.
export function classifyChatTopic({ question = '', answer = '', context = null, tools = null, almanacTopics = null } = {}) {
  const fromQuestion = matchKeywords(question);
  if (fromQuestion) return fromQuestion;

  const ctx = context && typeof context === 'object' ? context : null;
  const instType = ctx?.position?.instanceType;
  if (instType === 'party' || instType === 'raid') return 'dungeon';
  if (instType === 'pvp' || instType === 'arena') return 'pvp';
  if (ctx?.screen && typeof ctx.screen === 'object') {
    if (ctx.screen.trainer?.beastTraining) return 'pet';
    for (const [k, kind] of Object.entries(SCREEN_TO_KIND)) {
      if (ctx.screen[k]) return kind;
    }
  }

  if (tools?.byName && typeof tools.byName === 'object') {
    for (const toolName of Object.keys(tools.byName)) {
      if (TOOL_TO_KIND[toolName]) return TOOL_TO_KIND[toolName];
    }
  }

  if (Array.isArray(almanacTopics?.titles)) {
    const fromAlmanac = matchKeywords(almanacTopics.titles.join(' '));
    if (fromAlmanac) return fromAlmanac;
  }

  const fromAnswer = matchKeywords(answer);
  if (fromAnswer) return fromAnswer;

  return null;
}
