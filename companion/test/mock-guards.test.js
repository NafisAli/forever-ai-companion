// Both WoW mocks refuse the nil and NaN arguments the real game refuses, and
// still take every form of call the game takes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LuaSession, RUNE_HALO_FILES, wowMock } from './rune-halo-harness.js';
import { runUiLua } from './wow-ui-harness.js';

// `tex`, `frame` and `parent` are set up by each mock.
const CASES = `
  local good = {
    function() frame:SetPoint("CENTER") end,
    function() frame:SetPoint("TOPLEFT", parent) end,
    function() frame:SetPoint("CENTER", 3, -4) end,
    function() frame:SetPoint("CENTER", parent, 3, -4) end,
    function() frame:SetPoint("CENTER", parent, "TOPLEFT") end,
    function() frame:SetPoint("CENTER", parent, "TOPLEFT", 3, -4) end,
    function() frame:SetPoint("CENTER", nil, "CENTER", 0, 0) end,
    function() frame:SetSize(10, 20) end,
    function() frame:SetAlpha(0.5) end,
    function() tex:SetPoint("CENTER", parent, "TOPLEFT", 3, -4) end,
    function() tex:SetSize(10, 20) end,
    function() tex:SetAlpha(0) end,
    function() tex:SetVertexColor(1, 1, 1) end,
    function() tex:SetVertexColor(1, 1, 1, 0.5) end,
    function() tex:SetTexCoord(0, 1, 0, 1) end,
    function() tex:SetTexCoord(0, 0, 0, 1, 1, 0, 1, 1) end,
    %GOOD%
  }
  local nan = 0 / 0
  local refused = {
    function() frame:SetPoint("CENTER", nil, 4) end,
    function() frame:SetPoint("CENTER", 3, nil) end,
    function() frame:SetPoint("CENTER", parent, "TOPLEFT", nil, -4) end,
    function() frame:SetPoint("CENTER", parent, "TOPLEFT", 3, nan) end,
    function() frame:SetSize(10, nil) end,
    function() frame:SetSize(nan, 10) end,
    function() frame:SetAlpha(nil) end,
    function() tex:SetPoint("CENTER", parent, "TOPLEFT", nan, 0) end,
    function() tex:SetSize(nil, 10) end,
    function() tex:SetAlpha(nan) end,
    function() tex:SetVertexColor(1, nil, 1) end,
    function() tex:SetVertexColor(1, 1, 1, nan) end,
    function() tex:SetTexCoord(0, 1, 0) end,
    function() tex:SetTexCoord(0, 1, nil, 1) end,
    function() tex:SetTexCoord(0, nan, 0, 1) end,
    %REFUSED%
  }
  local bad = {}
  for i, call in ipairs(good) do
    local ok, err = pcall(call)
    if not ok then bad[#bad + 1] = "good " .. i .. ": " .. tostring(err) end
  end
  for i, call in ipairs(refused) do
    if pcall(call) then bad[#bad + 1] = "not refused " .. i end
  end
  RESULT = table.concat(bad, "; ")
`;

const cases = (good = '', refused = '') => CASES.replace('%GOOD%', good).replace('%REFUSED%', refused);

test('the UI mock, which the Effort Looks run on, refuses nil and NaN', () => {
  assert.equal(runUiLua(`
    local parent = CreateFrame("Frame", nil, UIParent)
    local frame = CreateFrame("Frame", nil, parent)
    local tex = frame:CreateTexture()
    ${cases(`
      function() tex:SetVertexOffset(1, 0, 0) end,
    `, `
      function() tex:SetVertexOffset(1, nil, 0) end,
      function() tex:SetVertexOffset(2, 0, nan) end,
    `)}
  `), '');
});

test('the mock the Uplink Styles run on refuses nil and NaN', () => {
  const lua = new LuaSession(RUNE_HALO_FILES, wowMock());
  assert.equal(lua.run(`
    local parent = CreateFrame("Frame", nil, UIParent)
    local frame = CreateFrame("Frame", nil, parent)
    local tex = frame:CreateTexture()
    ${cases()}
  `), '');
});
