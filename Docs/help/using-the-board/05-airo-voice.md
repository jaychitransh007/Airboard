---
title: Airo voice
description: Start a voice session, address Airo safely, edit selected objects, and recover from misheard speech.
category: using-the-board
categoryLabel: Using the board
order: 5
status: shipped
audiences: ["everyone"]
lastVerified: 2026-12-25
sources: ["apps/web/src/features/board/microphoneStatus.ts", "apps/web/src/features/board/microphoneMute.ts", "apps/web/src/features/board/voiceCommandRouter.ts", "apps/web/src/features/board/palmVoiceGestureTracker.ts", "apps/web/src/features/board/holdToEditTracker.ts", "apps/web/src/features/board/realtimeSpeech.ts", "apps/web/src/features/board/semanticBoardObjects.ts", "packages/core/src/sceneDiagramCommands.ts"]
---

Speak to Airo the way you would type to it: both run the same commands.
Airo starts listening as soon as a board opens; there is nothing to turn on.
The first time, the browser asks once for the camera and microphone. To keep
the microphone off on every board, turn off **Airboard audio input** in
**Settings → Preferences**.

The Airo panel starts hidden at the right edge of the board, so the board
stays clear. Choose **✦ Airo** there to show it: it lists what Airo heard and
did, says when voice isn't available, and has a box for typing a command.
Choose **›** to hide it again. Airboard remembers your choice.

## Mute Airo, and see whether it can hear you

The microphone button at the top of the board always says whether Airo can
hear you, and a ring around it shows sound arriving.

- **Listening:** click it to mute. You can also say “Airo, mute” or type
  `mute`.
- **Muted:** Airo hears nothing. Mute covers every board in this browser and
  stays on after a reload, until you click the button again or type
  `unmute`. A studio recording still includes your microphone.
- **Click to talk:** your browser is waiting for a click before it starts the
  microphone. Click anywhere on the board.
- **Mic is off:** your computer has muted the microphone. Turn it on with its
  key or switch, or in your computer's sound settings.
- **Mic blocked**, **Allow mic**, **Not listening** or **Voice off:** click it
  to try again, or to see why. Typed commands keep working.

Muting yourself in Google Meet doesn't mute Airo, and muting Airo doesn't
mute you in Meet.

## Voice through a long meeting

Voice stays on for the whole meeting. If the connection drops, for example on
a network blip, the board says so, and Airo reconnects on its own and says
when it is listening again. If nobody has spoken for about 20 minutes, voice
pauses so a forgotten tab doesn't keep streaming; hold an open palm, or click
the board, to wake it.

If you have Airboard open in more than one tab, only the tab you are using
listens. Going back to another tab moves Airo's voice there.

## Address Airo

Use either method, whichever suits the moment:

- Say `Airo` with your command, at the start of a sentence or in the middle
  of one: “Airo, add a database” and “and now Airo, add a database” both work.
- With a camera, hold one open palm still for about 0.4 seconds and speak.
  Airo keeps listening for as long as you hold it, so you can say several
  commands in a row; lower your hand when you're done.

For about 8 seconds after a command, you can carry on without saying `Airo`
again: “add a cache”, “and connect it to the API”, “make it red”. Anything
that isn't a board command, such as ordinary talk with the room, ends that
window and is ignored.

You can pause to think in the middle of a command: “Airo, add a database…
called Orders” is one command. Short edits to a shape you point at or have
selected, such as “make it red” or “delete this”, apply as soon as you stop
speaking.

Holding your palm flat to aim at a shape or a tool in the dock doesn't turn
the microphone on; only an open palm held still in empty space does.

Ordinary meeting conversation doesn't change the board, and it isn't shown on
screen: the Airo panel only shows what you said to Airo. Pause after a
command, because words that run straight on from it are heard as part of it.

Without a camera, use the wake word or type the command.

## Describe it, and Airo draws it

You can describe a system in plain words and Airo draws the whole diagram:
“Airo, users sign in through the auth service, which checks the user
database.” A description can run to a minute or so. If one part can't be
matched, Airo draws the rest and says what it skipped.

## Point while you talk

“Here”, “this” and “that” mean what your hand (or mouse) points at when you
start speaking:

- `Airo, add a database here`
- `Airo, connect this to that`: point at one shape as you start, and at the
  other as you finish.
- `Airo, make it red`, `delete it`, `call it Payments`: “it” is what you
  pointed at, or else what's selected, or else the shape you added last.

## Edit one object

With a camera, close one hand over a shape and hold it still for about 0.6
seconds, then speak: `rename to Payments`, `delete`, `connect to the
database`. Without one, select the shape and hold `V` while speaking.

## Shapes already on the board

Airo sees every shape on the board, whether it drew it, you added it from
the toolbar, or you placed it by hand. Ask it to connect, rename, recolour,
move, resize, change the type of, line up, spread out, group or delete them
by name, and it reuses them rather than drawing a second copy.

When a name matches more than one shape, Airo picks the selected one, else
the newest. When you mention a shape that isn't there yet (“connect the user
to the cache”), Airo adds it. Airo only asks a question when it truly can't
tell what you mean; answer it out loud within about 10 seconds, without
saying `Airo` first.

## Undo, redo and the view

- `Airo, undo`, `scratch that`, `undo twice`
- `Airo, redo`
- `No, I meant a database` swaps the last change for what you meant.
- `Airo, zoom to fit`, `focus on payments`
- `Airo, bring it to the front`, `send it to the back`

## How you know what happened

Every change applies at once, and a short **Undo** appears on the board.
When Airo can't apply something, or asks a question, a short note appears on
the board itself, so you see it even with the Airo panel hidden. Airo also
plays quiet sounds: a tick when it hears a command, a rising note when it
applies one, a falling note when it can't, and three notes for a question.
Turn the sounds off in the board's settings under **Appearance**. If you
present the tab in Meet with tab audio shared, the audience may hear them.

If you leave out Airo's name, or it is misheard, the board may remind you to
start with `Airo`. The reminder never shows the words it heard.

Voice commands never go into the typing box. If Airo misses one, say it
again, in other words if you can.

## Privacy

While Airo is listening, the sound from your microphone goes to Deepgram, a
speech service in the US, to become text. Airboard doesn't record it. While
Airo is muted, no sound is sent. Sanitized, content-free voice
diagnostic events can persist for up to 14 days.
