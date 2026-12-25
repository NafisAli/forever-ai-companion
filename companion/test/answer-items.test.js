// Items in the AI's answers: {{item:ID|Name}} marks, made into links in the game.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystem, cleanAnswer, plainAnswer } from '../src/context/prompt.js';

test('exact in-game item names are linked deterministically from verified character state', () => {
  const system = buildSystem('', 'fizzi', { lang: 'es' });
  assert.match(system, /Use exact in-game names for items, spells, and quests \(linked automatically\)/);
  const ctx = {
    inventory: [
      { itemId: 9999, name: 'Anillo del alba' },
      { itemId: 858, name: 'Poción de sanación inferior' },
    ],
  };
  const answer = cleanAnswer('**Equípate** Anillo del alba y vende Poción de sanación inferior, pero guarda Piedra desconocida.', { context: ctx });
  assert.equal(answer, '{{b:Equípate}} {{item:9999|Anillo del alba}} y vende {{item:858|Poción de sanación inferior}}, pero guarda Piedra desconocida.');
});

test('item marks survive the answer cleanup and read as [Name] outside the game', () => {
  const answer = cleanAnswer('**Equípate** {{item:9999|Anillo del alba}} y vende {{item:858|Poción de sanación inferior}}.');
  assert.equal(answer, '{{b:Equípate}} {{item:9999|Anillo del alba}} y vende {{item:858|Poción de sanación inferior}}.');
  assert.equal(plainAnswer(answer), 'Equípate [Anillo del alba] y vende [Poción de sanación inferior].');
  assert.equal(plainAnswer('sin objetos {llaves}'), 'sin objetos {llaves}');
});
