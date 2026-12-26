// What the real game refuses and a lenient mock would swallow: a nil or NaN
// handed to a layout or drawing call. Both WoW mocks check their calls with this
// Lua chunk, so that such a mistake fails a test instead of the live game.
//
// The checks run on every drawing call of every test, so the good path calls no
// function: `v - v` is 0 for a number, NaN for NaN and infinity, and raises on
// nil by itself.
export const MOCK_GUARDS = `
  do
    local function refuse(call, ...)
      local got = {}
      for i = 1, select("#", ...) do got[i] = tostring((select(i, ...))) end
      error("mock: " .. call .. "(" .. table.concat(got, ", ") .. ") is refused by the game", 4)
    end
    MOCK_GUARD = {
      -- SetPoint(point [, relativeTo [, relativePoint]] [, x, y]): offsets are
      -- left out, or both given as numbers.
      SetPoint = function(point, ...)
        if type(point) ~= "string" then refuse("SetPoint", point, ...) end
        local n = select("#", ...)
        local first, second = ...
        local from = 1
        if type(first) ~= "number" and n >= 1 then
          from = (type(second) == "string" or (second == nil and n >= 4)) and 3 or 2
        end
        if n >= from then
          local x, y = select(from, ...)
          if n - from ~= 1 or type(x) ~= "number" or type(y) ~= "number" or x - x ~= 0 or y - y ~= 0 then
            refuse("SetPoint", point, ...)
          end
        end
      end,
      SetSize = function(w, h) if w - w ~= 0 or h - h ~= 0 then refuse("SetSize", w, h) end end,
      SetWidth = function(w) if w - w ~= 0 then refuse("SetWidth", w) end end,
      SetHeight = function(h) if h - h ~= 0 then refuse("SetHeight", h) end end,
      SetAlpha = function(a) if a - a ~= 0 then refuse("SetAlpha", a) end end,
      SetVertexColor = function(r, g, b, a)
        if r - r ~= 0 or g - g ~= 0 or b - b ~= 0 or (a ~= nil and a - a ~= 0) then refuse("SetVertexColor", r, g, b, a) end
      end,
      SetVertexOffset = function(v, x, y)
        if v - v ~= 0 or x - x ~= 0 or y - y ~= 0 then refuse("SetVertexOffset", v, x, y) end
      end,
      SetTexCoord = function(...)
        local a, b, c, d, e, f, g, h = ...
        local n = select("#", ...)
        if (n ~= 4 and n ~= 8) or a - a ~= 0 or b - b ~= 0 or c - c ~= 0 or d - d ~= 0
          or (n == 8 and (e - e ~= 0 or f - f ~= 0 or g - g ~= 0 or h - h ~= 0)) then
          refuse("SetTexCoord", ...)
        end
      end,
    }
  end
`;
