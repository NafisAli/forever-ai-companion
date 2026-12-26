// What the game's Lua 5.1 would refuse in an addon file, see lua51.test.js. fengari compiles
// it (that catches all syntax errors and the limit of 200 local variables, which both share);
// the compiled functions are then held against 5.1's tighter limits, and the tokens against
// what newer Lua versions added.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const UPVALUES = 60; // LUAI_MAXUPVALUES; 5.3 allows 255
const REGISTERS = 250; // MAXSTACK; 5.3 allows 255

const text = (s) => Buffer.from(s.realstring).toString();

// "line: what" for every function of the compiled chunk that is over a limit.
function limits(source) {
  const { lua, lauxlib, to_luastring } = require('fengari');
  const L = lauxlib.luaL_newstate();
  if (lauxlib.luaL_loadbuffer(L, to_luastring(source), null, to_luastring('=chunk')) !== 0) {
    return [lua.lua_tojsstring(L, -1).replace(/^chunk:(\d+):/, '$1:')];
  }
  const out = [];
  const walk = (proto) => {
    // 5.3 reaches globals through the upvalue _ENV, which 5.1 doesn't have.
    const ups = proto.upvalues.filter((u) => text(u.name) !== '_ENV').length;
    if (ups > UPVALUES) out.push(`${proto.linedefined}: ${ups} upvalues (5.1 allows ${UPVALUES})`);
    if (proto.maxstacksize > REGISTERS) out.push(`${proto.linedefined}: ${proto.maxstacksize} registers (5.1 allows ${REGISTERS})`);
    proto.p.forEach(walk);
  };
  walk(L.stack[L.top - 1].value.p);
  return out;
}

const KEYWORDS = new Set(['and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'if', 'in',
  'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while']);

// Splits the source into { kind, text, line } and reports what 5.1's lexer reads differently.
function tokens(source, problem) {
  const out = [];
  const re = /(--)?\[(=*)\[([\s\S]*?)\]\2\]|--[^\n]*|"((?:\\[\s\S]|[^"\\\n])*)"|'((?:\\[\s\S]|[^'\\\n])*)'|([A-Za-z_]\w*)|(\.?\d(?:[eE][+-]?|[\w.])*)|(\.\.\.|\.\.|==|~=|<=|>=|::|\/\/|<<|>>|\S)/g;
  let line = 1, seen = 0;
  for (const m of source.matchAll(re)) {
    line += source.slice(seen, m.index).split('\n').length - 1;
    seen = m.index;
    const [all, comment, level, long, double, single, name, number, symbol] = m;
    if (long !== undefined) {
      if (level === '' && long.includes('[[')) problem(line, 'nested [[ in a long string or comment');
      if (!comment) out.push({ kind: 'string', text: all, line });
    } else if (double !== undefined || single !== undefined) {
      for (const [, c] of (double ?? single).matchAll(/\\([\s\S])/g)) {
        if (!/[abfnrtv\\"'\r\n\d]/.test(c)) problem(line, `escape \\${c}`);
      }
      out.push({ kind: 'string', text: all, line });
    } else if (name) out.push({ kind: KEYWORDS.has(name) ? 'keyword' : 'name', text: name, line });
    else if (number) out.push({ kind: 'number', text: number, line });
    else if (symbol) out.push({ kind: 'symbol', text: symbol, line });
  }
  return out;
}

function syntax(source) {
  const out = [];
  const problem = (line, what) => out.push(`${line}: ${what}`);
  const list = tokens(source, problem);
  // Parameter lists end where a statement begins: their ")" is followed by no call and no ";".
  const paramsEnd = new Set();
  list.forEach((t, i) => {
    if (t.text !== 'function') return;
    let k = i + 1;
    while (k < list.length && list[k].text !== ')') k++;
    paramsEnd.add(k);
  });
  list.forEach((t, i) => {
    const before = list[i - 1], after = list[i + 1];
    if (['//', '<<', '>>', '&', '|', '~', '::'].includes(t.text)) problem(t.line, `${t.text} is not 5.1`);
    if (t.kind === 'name' && t.text === 'goto') problem(t.line, 'goto is not 5.1');
    if (t.text === ';' && (!before || ['do', 'then', 'else', 'repeat', ';'].includes(before.text) || paramsEnd.has(i - 1))) {
      problem(t.line, 'empty statement');
    }
    if (t.text === 'break') {
      const next = after?.text === ';' ? list[i + 2] : after;
      if (next && !['end', 'else', 'elseif', 'until'].includes(next.text)) problem(t.line, 'break must end its block');
    }
    if (t.text === '(' && before && before.line < t.line
      && (before.kind === 'name' || before.text === ']' || (before.text === ')' && !paramsEnd.has(i - 1)))) {
      problem(t.line, 'ambiguous call: "(" starts a line');
    }
  });
  return out;
}

export function lua51Problems(source, file) {
  return [...limits(source), ...syntax(source)].map((p) => `${file}:${p}`);
}
