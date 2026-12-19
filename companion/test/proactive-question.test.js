import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proactiveQuestion, withProactiveQuestion } from '../src/context/proactive.js';

test('synthesizes an English question for every structured tip kind', () => {
  assert.match(proactiveQuestion({ kind: 'level', key: 'level:18', level: 18 }), /^We've hit level 18\./);
  assert.match(proactiveQuestion({ kind: 'zone', key: 'zone:Westfall', zone: 'Westfall', level: 14 }), /^We've entered Westfall at level 14\./);
  assert.match(proactiveQuestion({ kind: 'dungeon', key: 'dungeon:The Deadmines', instance: 'The Deadmines', level: 18 }), /^We've entered The Deadmines at level 18\. Give me tips/);
  assert.match(proactiveQuestion({ kind: 'profession', key: 'profession:Tailoring:150', skill: 'Tailoring', rank: 150, level: 22 }), /^My Tailoring skill just reached 150\./);
  assert.match(proactiveQuestion({ kind: 'profession', key: 'profession:Mining:new', skill: 'Mining', isNew: true, level: 5 }), /^I just learned Mining\./);
  assert.match(proactiveQuestion({ kind: 'talents', key: 'talents:20', points: 3, level: 20 }), /^I have 3 unspent talent point\(s\) at level 20,/);
});

test('falls back to the key when an older addon sends no structured fields', () => {
  assert.match(proactiveQuestion({ kind: 'level', key: 'level:30' }), /level 30/);
  assert.match(proactiveQuestion({ kind: 'zone', key: 'zone:Duskwood' }), /^We've entered Duskwood\./);
  assert.match(proactiveQuestion({ kind: 'profession', key: 'profession:Alchemy:new', isNew: true }), /I just learned Alchemy/);
});

test('an unknown kind gives no question', () => {
  assert.equal(proactiveQuestion({ kind: 'weather', key: 'weather:rain' }), '');
  assert.equal(proactiveQuestion(null), '');
});

test('withProactiveQuestion fills only a blank question on a tip', () => {
  assert.match(withProactiveQuestion({ question: '', proactive: { kind: 'level', key: 'level:2', level: 2 } }).question, /level 2/);
  assert.equal(withProactiveQuestion({ question: 'old prose', proactive: { kind: 'level', key: 'level:2' } }).question, 'old prose');
  assert.equal(withProactiveQuestion({ question: 'manual' }).question, 'manual');
});
