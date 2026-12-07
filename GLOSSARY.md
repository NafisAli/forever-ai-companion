# Forever AI Companion

Addon-and-companion bridge connecting World of Warcraft Classic/Forever to an external AI companion without `/reload`.

## Language

**Uplink**:
The communication direction from the WoW addon to the companion app.
_Avoid_: Outbound, game-to-app

**Voice Uplink**:
An invisible **Uplink** path that passes requests through the operating system's speech-synthesis voice interface without producing audible speech.
_Avoid_: Silent voice, TTS channel, speech bridge

**Pixel Strip**:
A visual **Uplink** path that renders encoded request cells along the top edge of the game window for the companion app to capture from the rendered frame.
_Avoid_: On-screen line, QR strip, screen reader grid

**Downlink**:
The communication direction from the companion app to the WoW addon.
_Avoid_: Inbound, app-to-game

**Metric Font**:
A dynamically generated `.ttf` file whose glyph advance widths encode binary **Downlink** data for measurement by the WoW addon.
_Avoid_: Data font, payload TTF, font slot

**Downlink Frame**:
A single self-contained, integrity-checked binary message envelope carried inside one **Metric Font**.
_Avoid_: Packet, blob, inbox file

**Reply Chunk**:
One **Downlink Frame** carrying a sequential slice of an AI response, either standalone (`FIN`) or part of a multi-frame stream.
_Avoid_: Fragment, part, segment

**Control Frame**:
A non-reply **Downlink Frame** carrying companion status, request receipt acknowledgment, read-failure notice, or cache resynchronization over the same sequential **Downlink** stream as **Reply Chunks**.
_Avoid_: Status packet, heartbeat file, doorbell, signal

**Downlink Cursor**:
The pool-generation and next-slot position shared between the WoW addon and companion app to stay synchronized on the next unread **Downlink** **Slot** across `/reload`, character switches, and **Slot Pool** resets.
_Avoid_: Signal counter, nextSig, mailbox index

**Sentinel Font**:
A permanent static **Metric Font** installed alongside the **Slot Pool** and probed once on login to verify that WoW launched after the files existed on disk.
_Avoid_: Marker file, status wav, ok.wav, st.wav

**Slot**:
One numbered **Metric Font** file pre-created as an empty stub before WoW launches and written once with a single **Downlink Frame** during a game session.
_Avoid_: Mailbox, inbox folder, signal file

**Slot Pool**:
The fixed set of pre-created **Slots** plus the static **Sentinel Font** inside the addon's runtime folder, reset between WoW sessions under a new generation number.
_Avoid_: Inbox pool, mailbox array, sig folder
