// Tests for deterministic entity auto-linking and GFM markdown table flattening.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractEntityIndex,
  flattenMarkdownTables,
} from '../src/context/autolink.js';
import { cleanAnswer, plainAnswer } from '../src/context/prompt.js';
import { createTurnDispatcher } from '../src/turns/dispatcher.js';
import { DEFAULTS } from '../src/config.js';

test('extractEntityIndex gathers verified item/spell/quest IDs from live state and cached Tier-3 sections', () => {
  const context = {
    linkedItems: [
      { itemId: 19019, name: 'Thunderfury' },
      { spellId: 3044, name: 'Arcane Shot' },
    ],
    gear: [
      { slot: 'mainHand', itemId: 1234, name: 'Forged Warhammer' },
      { slot: 'head', name: 'No ID Helm' }, // skipped: missing itemId
    ],
    quests: [
      {
        id: 2928,
        title: 'Gyrodrillmatic Excavationators',
        rewardItems: [{ itemId: 9600, name: 'Lace Pants' }],
        rewardChoices: [{ itemId: 9601, name: 'Cinderplate Leggings' }],
      },
    ],
    screen: {
      merchant: { items: [{ itemId: 858, name: 'Lesser Healing Potion' }] },
      trainer: { services: [{ spellId: 1978, name: 'Serpent Sting' }] },
      loot: [{ itemId: 2589, name: 'Linen Cloth' }],
    },
    pet: { abilities: [{ spellId: 2649, name: 'Growl' }] },
  };
  const contextCache = {
    'Sharp-Forever': {
      bank: { value: [{ itemId: 1710, name: 'Greater Healing Potion' }] },
      spells: {
        value: [
          {
            tab: 'Holy',
            spells: [{ spellId: 2054, name: 'Heal' }],
            notLearned: [{ spellId: 2060, name: 'Greater Heal' }],
          },
        ],
      },
    },
  };

  const index = extractEntityIndex(context, { charKey: 'Sharp-Forever', contextCache });
  const byName = new Map(index.map((e) => [e.name, e]));
  assert.deepEqual(byName.get('Thunderfury'), { kind: 'item', id: '19019', name: 'Thunderfury', key: 'item:19019' });
  assert.deepEqual(byName.get('Arcane Shot'), { kind: 'spell', id: '3044', name: 'Arcane Shot', key: 'spell:3044' });
  assert.deepEqual(byName.get('Forged Warhammer'), { kind: 'item', id: '1234', name: 'Forged Warhammer', key: 'item:1234' });
  assert.deepEqual(byName.get('Gyrodrillmatic Excavationators'), { kind: 'quest', id: '2928', name: 'Gyrodrillmatic Excavationators', key: 'quest:2928' });
  assert.deepEqual(byName.get('Cinderplate Leggings'), { kind: 'item', id: '9601', name: 'Cinderplate Leggings', key: 'item:9601' });
  assert.deepEqual(byName.get('Lesser Healing Potion'), { kind: 'item', id: '858', name: 'Lesser Healing Potion', key: 'item:858' });
  assert.deepEqual(byName.get('Serpent Sting'), { kind: 'spell', id: '1978', name: 'Serpent Sting', key: 'spell:1978' });
  assert.deepEqual(byName.get('Greater Healing Potion'), { kind: 'item', id: '1710', name: 'Greater Healing Potion', key: 'item:1710' });
  assert.deepEqual(byName.get('Heal'), { kind: 'spell', id: '2054', name: 'Heal', key: 'spell:2054' });
  assert.deepEqual(byName.get('Greater Heal'), { kind: 'spell', id: '2060', name: 'Greater Heal', key: 'spell:2060' });
  assert.equal(byName.has('No ID Helm'), false, 'entries without numeric ID are ignored');
  // Longest-first ordering prevents partial matches.
  assert.ok(
    index.findIndex((e) => e.name === 'Greater Healing Potion') < index.findIndex((e) => e.name === 'Lesser Healing Potion')
      || index.findIndex((e) => e.name === 'Greater Heal') < index.findIndex((e) => e.name === 'Heal'),
  );
});

test('cleanAnswer auto-links verified entities once, handles [Brackets] & **bold**, respects existing links/macros/headings', () => {
  const context = {
    gear: [{ itemId: 1234, name: 'Forged Warhammer' }],
    inventory: [
      { itemId: 1710, name: 'Greater Healing Potion' },
      { itemId: 929, name: 'Healing Potion' },
    ],
    quests: [{ id: 166, title: 'The Defias Brotherhood' }],
    spells: [{ spellId: 2054, name: 'Heal' }, { spellId: 20271, name: 'Judgement' }],
  };

  const raw = [
    '## Forged Warhammer Prep',
    'Equip **Forged Warhammer** and keep [Forged Warhammer] repaired.',
    'Drink a Greater Healing Potion before a Healing Potion.',
    'Finish the defias brotherhood first, then heal up with Heal and Judgement.',
    '```macro',
    '#showtooltip Heal',
    '/cast Judgement',
    '```',
  ].join('\n');

  const out = cleanAnswer(raw, { context });
  assert.equal(
    out,
    [
      '{{h:Forged Warhammer Prep}}',
      'Equip {{item:1234|Forged Warhammer}} and keep [Forged Warhammer] repaired.',
      'Drink a {{item:1710|Greater Healing Potion}} before a {{item:929|Healing Potion}}.',
      'Finish {{quest:166|The Defias Brotherhood}} first, then heal up with {{spell:2054|Heal}} and {{spell:20271|Judgement}}.',
      '{{macro}}',
      '#showtooltip Heal',
      '/cast Judgement',
      '{{/macro}}',
    ].join('\n'),
  );

  // Already-linked entities are not duplicated on later mentions.
  const preLinked = cleanAnswer('Keep {{item:1234|Forged Warhammer}}, because Forged Warhammer hits hard.', { context });
  assert.equal(preLinked, 'Keep {{item:1234|Forged Warhammer}}, because Forged Warhammer hits hard.');

  // Bracketed single-word names replace brackets cleanly (no double brackets in plainAnswer).
  const bracketed = cleanAnswer('Cast [Heal] now.', { context });
  assert.equal(bracketed, 'Cast {{spell:2054|Heal}} now.');
  assert.equal(plainAnswer(bracketed), 'Cast [Heal] now.');
});

test('flattenMarkdownTables turns GFM tables into clean bullets and leaves ordinary pipes untouched', () => {
  const twoCol = [
    '| Stat | Value |',
    '| --- | ---: |',
    '| Strength | +12 |',
    '| Stamina | +8 |',
  ].join('\n');
  assert.equal(flattenMarkdownTables(twoCol), '- **Strength**: +12\n- **Stamina**: +8');

  const threeCol = [
    '| Dungeon | Level | Location |',
    '| :--- | :---: | :--- |',
    '| The Drowned City | 35-40 | Stranglethorn |',
    '| Alcaz Prison | 48-53 | Dustwallow Marsh |',
  ].join('\n');
  assert.equal(
    flattenMarkdownTables(threeCol),
    '- **The Drowned City** — Level: 35-40; Location: Stranglethorn\n- **Alcaz Prison** — Level: 48-53; Location: Dustwallow Marsh',
  );

  // Non-table lines containing pipes stay untouched.
  assert.equal(flattenMarkdownTables('50|50 odds here'), '50|50 odds here');

  // Integrated with cleanAnswer + autoLinkEntities.
  const ctx = { gear: [{ itemId: 1234, name: 'Forged Warhammer' }] };
  const cleaned = cleanAnswer('| Item | Note |\n|---|---|\n| Forged Warhammer | Keep it |', { context: ctx });
  assert.equal(cleaned, '- {{item:1234|Forged Warhammer}}: Keep it');
});

test('dispatcher deterministically auto-links plain-text LLM replies before Downlink delivery', async () => {
  const replies = [];
  const processed = new Set();
  const mockDownlink = {
    isProcessed: (id) => processed.has(id),
    markProcessed: (id) => processed.add(id),
    syncCursor: () => {},
    sendControl: () => ({ ok: true }),
    sendReply: (r) => { replies.push(r); return { ok: true }; },
    getBudgetTier: () => 'full',
  };

  const dispatcher = createTurnDispatcher({
    cfg: { ...DEFAULTS, provider: 'openai', webSearch: false },
    downlink: mockDownlink,
    contextCache: {},
    transcripts: null,
    usageLedger: null,
    askFn: async () => ({
      text: 'Equip **Forged Warhammer** and finish The Defias Brotherhood.\n<summary>Grab your hammer and go.</summary>',
      model: 'mock',
    }),
    log: () => {},
  });

  await dispatcher.submit({
    id: 'al-1',
    assistant: 'fizzi',
    question: 'What next?',
    context: {
      character: { name: 'Thoradin', realm: 'Forever', level: 24 },
      gear: [{ slot: 'mainHand', itemId: 1234, name: 'Forged Warhammer' }],
      quests: [{ id: 166, title: 'The Defias Brotherhood' }],
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, 'Equip {{item:1234|Forged Warhammer}} and finish {{quest:166|The Defias Brotherhood}}.');
  assert.equal(replies[0].summary, 'Grab your hammer and go.');
});
