// The game runs Lua 5.1; the tests run fengari, which is Lua 5.3. This is what 5.1 refuses
// (or reads differently) and fengari lets through, checked for every file the .toc loads. A
// file the game refuses doesn't load at all, so nothing else here would notice.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ADDON_SRC } from '../src/config.js';
import { lua51Problems } from './lua51.js';
import { tocFiles } from './rune-halo-harness.js';

// A function that reads `n` local variables of the file around it.
const outer = (n) => {
  const names = Array.from({ length: n }, (_, i) => `v${i}`);
  return `${names.map((v) => `local ${v} = 1`).join('\n')}\nlocal function f()\n  return ${names.join(' + ')}\nend`;
};

test('a function with more than 60 upvalues is reported with its file, line and count', () => {
  assert.deepEqual(lua51Problems(outer(60), 'ui/x.lua'), []);
  assert.deepEqual(lua51Problems(outer(61), 'ui/x.lua'), ['ui/x.lua:62: 61 upvalues (5.1 allows 60)']);
  // Globals go through _ENV here; 5.1 has no such upvalue.
  assert.deepEqual(lua51Problems(outer(60).replace('return ', 'return print, '), 'ui/x.lua'), []);
});

test('the other limits of 5.1: 200 local variables, 250 registers', () => {
  const locals = (n) => Array.from({ length: n }, (_, i) => `local v${i}`).join('\n');
  assert.deepEqual(lua51Problems(locals(200), 'x.lua'), []);
  assert.match(lua51Problems(locals(201), 'x.lua')[0], /^x\.lua:201: too many local variables/);
  const call = (n) => `local f\nf(${Array(n).fill('1').join(', ')})`;
  assert.deepEqual(lua51Problems(call(240), 'x.lua'), []);
  assert.match(lua51Problems(call(251), 'x.lua')[0], /^x\.lua:0: 25\d registers \(5\.1 allows 250\)$/);
});

test('syntax that only a newer Lua accepts is reported', () => {
  for (const [code, why] of [
    ['local a = 1;;', 'empty statement'],
    [';local a = 1', 'empty statement'],
    ['for i = 1, 2 do ; end', 'empty statement'],
    ['local function f(a) ; end', 'empty statement'],
    ['for i = 1, 2 do break; local a end', 'break must end its block'],
    ['local f, g = print\ng = f\n(g)(1)', 'ambiguous call'],
    ['local t = { print }\nlocal x = t[1]\n(x)()', 'ambiguous call'],
    ['local a = 7 // 2', '//'],
    ['local a = 7 & 2', '&'],
    ['local a = 7 | 2', '|'],
    ['local a = 1 << 2', '<<'],
    ['local a = ~7', '~'],
    ['for i = 1, 2 do goto done end ::done::', 'goto'],
    ['local s = "\\x41"', 'escape \\x'],
    ["local s = 'a\\z b'", 'escape \\z'],
    ['local s = "\\u{41}"', 'escape \\u'],
    ['local s = [[ a [[ b ]]', 'nested [['],
    ['--[[ a [[ b ]]\nlocal a', 'nested [['],
  ]) {
    const found = lua51Problems(code, 'x.lua');
    assert.ok(found.some((p) => p.startsWith('x.lua:') && p.includes(why)), `${JSON.stringify(code)} -> ${JSON.stringify(found)}`);
  }
});

test('ordinary 5.1 code is not reported', () => {
  for (const code of [
    'local a = 1; local t = { 1; 2 }; print(a ~= 2, #t)',
    'for i = 1, 2 do if i > 1 then break end end',
    'while true do break; end',
    'local function f()\n  return\nend\nlocal g = function ()\n  (f)()\nend',
    'local s = "a//b ~ c \\" \\\\ \\n \\65 goto & |" -- x // y ;;\n--[==[ [[ ;; ]==]\nlocal l = [==[ [[ \\x ]==]',
    'print(\n  1,\n  (2 + 3))',
    'local t = {}\nt.a = {\n  ["b"] = 1,\n}',
  ]) assert.deepEqual(lua51Problems(code, 'x.lua'), [], code);
});

test('every Lua file of the .toc loads in Lua 5.1', () => {
  const files = tocFiles();
  assert.ok(files.includes('ui/effort/uldaman_rune_circle.lua') && files.length > 20, `${files.length} files`);
  assert.deepEqual(files.flatMap((f) => lua51Problems(fs.readFileSync(path.join(ADDON_SRC, f), 'utf8'), f)), []);
});
