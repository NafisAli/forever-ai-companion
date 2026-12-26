// A fake `ns.RuneHalo` for addon tests (Track 8). The real renderer lives in
// addon/.../transport/RuneHalo.lua; Uplink.lua only talks to it through the
// interface below, so tests install this recorder instead and drive playback
// by hand (or by frames, with `autoFrames`).
//
//   INSTALL_FAKE_RUNEHALO(opts) -> fake, also stored as ns.RuneHalo
//     opts.capacity(j, format)  usable bytes of Beat j (default 359, a real 2 px halo)
//     opts.autoFrames   finish every Play after N OnUpdate frames of a
//                       dedicated frame (for tests that already pump frames)
//
//   fake.builds   { { frame = <bytes>, j = <index>, format = ... }, ... }   BuildBeat calls
//   fake.format   what CastFormat() hands out: anything a test wants to follow
//   fake.burst    the Beat frames of the latest burst, in order
//   fake.plays    { { list = {built...}, js = {j...}, opts = ... }, ... }
//   fake.stops    { reason, ... }
//   fake:Finish(ok, reason)   ends the current Play like the renderer would
//   fake:SetMoveMode(on)      toggles Move Mode, stops playback "movemode"
//   fake.refuse = "hidden"    makes the next Plays fail to start with a reason
//
// `built` beats are `{ frame = frameBytes, j = j }`, as the interface says.
export const FAKE_RUNEHALO = `
  function INSTALL_FAKE_RUNEHALO(opts)
    opts = opts or {}
    local rh = {
      builds = {}, plays = {}, stops = {}, playing = false, moveMode = false,
      listeners = {}, warmups = 0, refuse = nil,
      capacity = opts.capacity or function() return 359 end,
    }
    rh.format = {}
    function rh:CastFormat() return self.format end
    function rh:CapacityBytes(j, format) return self.capacity(j, format) end
    function rh:BuildBeat(frame, j, step, format)
      self.builds[#self.builds + 1] = { frame = frame, j = j, format = format }
      if j == 0 then self.burst = {} end -- the Beat frames of the latest burst
      self.burst[#self.burst + 1] = frame
      if step then step() end
      return { frame = frame, j = j }
    end
    function rh:Play(list, o)
      if self.refuse then return false, self.refuse end
      if self.playing then return false, "busy" end
      self.playing = true
      self.onDone = o and o.onDone
      local js = {}
      for i, b in ipairs(list) do js[i] = b.j end
      self.plays[#self.plays + 1] = { list = list, js = js, opts = o }
      self.playedFrames = 0
      return true
    end
    function rh:Finish(ok, reason)
      if not self.playing then return end
      self.playing = false
      local cb = self.onDone
      self.onDone = nil
      if cb then cb(ok ~= false, reason) end
    end
    function rh:Stop(reason)
      self.stops[#self.stops + 1] = reason or "stopped"
      if not self.playing then return end
      self:Finish(false, reason or "stopped")
    end
    function rh:IsPlaying() return self.playing end
    function rh:IsMoveMode() return self.moveMode end
    function rh:OnMoveModeChanged(fn) self.listeners[#self.listeners + 1] = fn end
    function rh:SetMoveMode(on)
      self.moveMode = on and true or false
      if on and self.playing then self:Stop("movemode") end
      for _, fn in ipairs(self.listeners) do fn(self.moveMode) end
    end
    function rh:Warmup() self.warmups = self.warmups + 1 end
    -- Reassembles the single frame from the Beat frames of the last burst
    -- (FAIN v1 beats with a 6-byte header, or one plain frame) so tests can
    -- decode what was "drawn" without a renderer.
    function rh.Reassemble(frames)
      if #frames == 1 then return frames[1] end
      local chunks = {}
      for _, f in ipairs(frames) do
        local len = f:byte(6) * 65536 + f:byte(7) * 256 + f:byte(8)
        local payload = f:sub(9, 8 + len)
        chunks[payload:byte(5) + 1] = payload:sub(7)
      end
      return table.concat(chunks)
    end
    if opts.autoFrames then
      local driver = CreateFrame("Frame")
      driver:SetScript("OnUpdate", function()
        if not rh.playing then return end
        rh.playedFrames = (rh.playedFrames or 0) + 1
        if rh.playedFrames >= opts.autoFrames then rh:Finish(true) end
      end)
    end
    ns.RuneHalo = rh
    return rh
  end
`;
