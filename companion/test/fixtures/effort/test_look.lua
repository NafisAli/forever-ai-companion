-- A tiny Effort Look that exists only in the tests. It is written the way a real
-- ui/effort/<slug>.lua is, so the tests cover the whole path a new look takes.
local _, ns = ...
local E, ED = ns.Effort, ns.EffortDraw
if not (E and ED) then return end

TEST_LOOK_SEEN = { art = 0, btn = 0 } -- draw counts and the last art state

E:RegisterLook("test_look", {
  name = "Test Look",
  textures = {
    test_look_own = ED.Tex.AssetPath("test_look.tga"),
    test_look_game = { "Interface\\Icons\\INV_Misc_Gear_01", 0.08, 0.92, 0.08, 0.92 },
  },
  requiredGameTextures = { "test_look_game" },
  names = function(i, n) return ED.ColX(i, n), 87, ED.GAP[n] + 12, ED.GAP[n] end,
  art = function(c, o)
    TEST_LOOK_SEEN.art = TEST_LOOK_SEEN.art + 1
    TEST_LOOK_SEEN.o = o
    c:rect(0, 0, 0, 324, 116, "#111111")
    for i = 1, o.n do
      c:put(10, "test_look_game", ED.ColX(i, o.n), 46, 32, 32, i <= o.L and 1 or 0.4)
    end
    c:put(20, "test_look_own", 162, 40, 48, 48, 1)
  end,
  btn = function(c, o)
    TEST_LOOK_SEEN.btn = TEST_LOOK_SEEN.btn + 1
    ED.Plate(c, o.light, o.isBlizzard)
    c:put(5, "test_look_own", 12, 12, 20, 20, 1)
    ED.Pips(c, 30, o.L, o.n, o.d)
    ED.Boom(c, 40, o.boom, 12, 12)
  end,
})
