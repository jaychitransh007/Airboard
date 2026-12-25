# Real-Time Voice Plan

Status: steps 1-3 were built on 25 December 2026 and are not deployed ([section 12](#12-what-is-built)). Steps 4-7 are still proposals.

"Typical" is the median. "Slow case" means 1 in 20 is slower. All times count from the end of the person's last word.

## 1. The plan in short

Airboard feels slow because it waits for the person to finish. It is not slow because the AI model is too big. "Airo, add a database called Orders" takes 2.5 s today and uses no AI at all: about 1.3 s goes on the speech service deciding the sentence is over, and 1.2 s is a fixed pause in our own code.

The fix is to **draw from the words as they arrive**, and correct the drawing in place if later words change it. Skydive gets its speed the same way.

- Simple commands would be right about **0.15 s** after the person stops, 0.5 s in the slow case.
- Free-form requests would be right in about **0.6-1.0 s**, 1.5-2 s in the slow case.
- Long descriptions would start drawing **up to a second before the person finishes**.

The simple-command numbers come from a working prototype. The free-form numbers are estimates until a model is tested from India.

## 2. How fast is Skydive?

| What was timed | Result | Source |
| --- | --- | --- |
| One-word commands in [OpenAI's own livestream](https://www.youtube.com/watch?v=suIHOhNhgao) | Screen changes about 0.3 s after the word (range 0.1-0.55) | Timed from the video twice, separately: 0.31 s and 0.28 s |
| Short requests, outside tester | First change 0.88 s, finished 1.09 s | [OpenDive experiments](https://github.com/phnx-labs/OpenDive/blob/main/experiments/README.md): six runs with a computer voice, by the maker of a rival tool |
| Longer requests | Starts about 2 s before the sentence ends | Livestream, and a second tester |
| Drawing a diagram while someone explains it | Each item appears about 7.7 s after it is said | Our timing of the video. The speaker was explaining, not giving commands. |

[NOCA](https://arxiv.org/abs/2612.29645) is not a speed reference. It works in turns, publishes no delays, and its demo videos are sped up.

So the bar is about 0.3 s for short commands, and starting early on long ones. A whiteboard can beat Skydive at diagrams, because we change our own data directly instead of looking at a screen and clicking.

## 3. The design

I compared the options from a blank page. Three designers worked from a facts sheet without seeing our code, and two critics then attacked their numbers. All three designs chose the same core.

**What happens with "Airo, add a database called Orders":**

1. "Airo" opens the gate. A raised palm does the same.
2. At "add a database", a light database shape appears while the person is still talking.
3. At "called", the shape waits for its name. Nothing jumps.
4. "Orders" is written in about 0.15 s after the word ends.
5. About a second later the sentence is closed off, invisibly, as one undo step.

| Part | Choice | Why |
| --- | --- | --- |
| Hearing | One open stream to Deepgram Flux on its **India** servers | New words arrive every 0.24 s, and the last word 0.08 s after it is spoken (0.43 s in the slow case). It is weaker than its rivals on Indian-accented names, so we keep the service easy to swap and test rivals in step 6. |
| Who is being addressed | A small name detector in the browser, the raised palm, and a short follow-up window | The transcript alone misses "Airo" in about 1 of 5 commands. |
| First reader | Our command rules, run in the browser on every word update | 0.03 ms each time. Nothing on a server can match it. |
| Second reader | A small, fast hosted model with a short prompt and one short line per edit | Handles free-form requests and misheard words. Starts while the person is still talking. |
| Live draft | One draft per command. The whole sentence is re-read on every update and the same shapes change in place. | Later words correct the drawing instead of adding a second one. |
| Camera | Hand tracking moves to its own background thread | Today it shares the main thread. That delays each drawing by about 0.03 s on a fast Mac, and by 0.07-0.35 s with the processor slowed four times. In its own thread: under 0.01 s. |
| Connection | Keep the one WebSocket | With servers in India, one lost packet costs an estimated 0.03-0.11 s. WebRTC mainly helps on long routes, and Deepgram takes WebSocket, so it would need a media server of our own. |
| Servers | Keep our relay and board server in Mumbai | The relay protects our keys and spending limits. Going straight from the browser to the speech service could later save up to about 0.05 s. Cloudflare's live rooms, a common choice for shared boards, run from Singapore for Indian users. |
| Board, live sharing, undo | Keep what we have | Drawing takes 0.2-1.8 ms. None of this is the bottleneck. |

## 4. Expected delay

| Command | Today: typical / slow | Plan: first visible | Plan: right result, typical / slow | Confidence |
| --- | --- | --- | --- | --- |
| "Add a database called Orders" | 2.5 / 3.1 s | As they finish speaking | **0.15 / 0.5 s** | Medium: prototype |
| "Make it red" (the last word decides) | 1.3 / 1.9 s | 0.2 s | **0.2 / 0.6 s** | Medium: prototype |
| Pause in the middle of a command | Often splits in two | About 1 s before they finish | **0.2 / 0.6 s** | Medium: 32 commands |
| Free-form, one or two shapes | 2.9 / up to 4.7 s | 0.6-1.0 s | **0.6-1.0 / 1.5-2 s** | Low: model not tested |
| "Draw a sign-in flow: ..." (five steps) | About 3.5 s | 0.7-1 s before they finish | **0.7-1.2 / 2 s** | Low: model not tested |
| Delete | 2.5 / 3.1 s | Fades at 0.2 s | Removed after about 1.5 s, on purpose | Medium |

- **How today was measured.** 100 simple commands with the live app's settings, then replayed through the app's own command router. The India servers were faster on 93 of the 100, by about 0.18 s.
- **What the prototype showed.** It played 92 spoken commands through the India servers, our rules and a real Chrome page. 78 came out exactly as said. For those, the right drawing appeared typically 0.06 s after speech and 0.23 s in the slow case, and in 48 the first drawing appeared before the person finished. These were commands the rules can already read, so this shows speed, not accuracy. The table adds about 0.1 s (0.25 s in the slow case) for what the prototype left out: real voices and microphones, Wi-Fi, and our own relay in Mumbai.
- **How the free-form estimate adds up.** Last word heard 0.08 s, trip to our server 0.06 s, model's first word 0.15-0.59 s ([published](https://openrouter.ai/openai/gpt-oss-120b), from Mumbai), hidden thinking and the first line 0.06-0.16 s, and real-world allowance 0.06 s. Outside check: a [similar open-source project](https://github.com/ThinkFlowLab/openSkydive/issues/242) measured 0.63 s in replay and 0.7-1.8 s with a real microphone.
- **Other people on the board** see changes about 0.05-0.1 s later. People watching through Google Meet also get Meet's own video delay.
- **Not every command will be right.** In tests, repaired rules plus a small model got 191 of 204 commands right. Today's rules alone got 108. I wrote the repairs after hearing those clips and assumed the name was heard, so expect somewhat less at first.

## 5. How the board stays trustworthy

- **Adding** is drawn at once, slightly lighter until the sentence settles. In about 1 of 10 commands the shape then slides to its place, half a second later, when words like "below this" arrive.
- **Changing** happens only when exactly one shape fits.
- **Connecting** waits until both ends are known, and until a name cannot be the start of a longer one ("API" when the board also has "API Gateway").
- **Deleting** fades the shape at once and removes it when the person has clearly finished. Someone may pause and then say "except Orders", so a shorter wait could delete too early.
- **Wrong flashes should be rare.** In 107 recorded commands, 3 would have shown something plainly wrong for a moment. Two small waiting rules avoid 2 of those.
- **One command is one undo step**, and undo leaves other people's edits alone.
- **Talk in the room does nothing** unless someone used the name, the palm or the follow-up window. In the follow-up window only complete, clear commands count.
- **A late AI answer** may add shapes, but never change or delete them.
- **If hearing drops,** the board says so at once.
- An **off switch** returns to today's behaviour.

## 6. Build order

Each step can ship alone, and each has a test it must pass first.

| Step | What the presenter notices | Size | Must pass |
| --- | --- | --- | --- |
| **1. Stop the waste.** Use the India servers. Fix the idle message that makes Deepgram drop our connection. Time every command from last word to drawing. | About 0.2 s faster. The first words after a silence stop getting lost. | Small | No dropped starts after a silence. Timing recorded for every command. |
| **2. Draw while they speak.** Rules on every word update, live drafts, no fixed pause, split sentences rejoined, common mishearings repaired, deletes that fade. | **Simple commands go from 2.5 s to about 0.15 s.** | Large | Right within 0.1 s typical and 0.35 s slow in replay. Wrong flashes in at most 3 of 100. None of the 60 meeting-talk lines changes the board. |
| **3. Give the camera its own thread.** | Stays fast with the camera on, especially on ordinary laptops. | Medium | With the camera on, a mid-range Windows laptop adds under 0.03 s in the slow case. |
| **4. Add the fast second reader.** Test four or five models from Mumbai, pick one, and keep today's model as backup. | **Free-form goes from 2.9 s to about 0.6-1.0 s.** Flows draw as they are described. | Medium | At least 44 of 48 free-form commands right, at most 1 of 60 meeting-talk lines acted on. Under 1 s typical and 2 s slow, from India. |
| **5. Hear its name reliably.** Train a browser name detector on Indian voices, then add stronger "Airo add..." hints to the speech service. | It stops ignoring people. | Medium | Hears 95 of 100, with at most one false alarm in two hours. |
| **6. Prove it with real voices.** Record about 10 consenting Indian speakers plus two hours of meeting talk, and compare speech services on the same recordings. Test Soniox first: it offers an India region on request. Sarvam runs from Mumbai. | Fewer misheard names. | Small, runs alongside | Decides whether live drawing is on by default. |
| **7. Our own small model on a GPU in India.** Only if step 4 is still too slow. | Free-form at about 0.3-0.4 s (rough estimate). | Large | Several thousand real commands to train on. |

Delay after each step, typical:

| | Today | After 1 | After 2 and 3 | After 4 |
| --- | --- | --- | --- | --- |
| "Add a database called Orders" | 2.5 s | 2.3 s | 0.15 s | 0.15 s |
| "Make it red" | 1.3 s | 1.1 s | 0.2 s | 0.2 s |
| Free-form request | 2.9 s | 2.7 s | 1.2-2.0 s | 0.6-1.0 s |

## 7. Should we use a small model like Gemma?

**Not as the first fix.** Simple commands use no model, so a smaller one saves nothing there.

**Yes to a small, fast model as the second reader (step 4), but Gemma is not the front-runner.** I tested the idea with Claude Haiku 5.5, a 700-token prompt and one-line answers. It got 44 of 48 free-form commands right and wrongly acted on 1 of 60 lines of meeting talk. That tested accuracy, not speed.

Models to test in step 4:

- **gpt-oss-120b** on Groq or Cerebras: 0.15 s to the first word from Mumbai on Groq, but its thinking cannot be switched off completely, which may hide a delay.
- **GPT-6 Luna**, Fast tier: closest to what we run now, 0.59 s to the first word from Mumbai. The Fast tier is not offered for processing inside India.
- **Qwen 3.8 27B** on Groq: thinking can be switched off, but Groq still labels it a preview.
- **GPT-5.6 Luna** on Amazon Bedrock: runs inside India, speed unpublished.
- **Gemma 4 26B or 31B** on its fastest hosts.
- **Sarvam Prism**, hosted in Mumbai: only picks from a list of options, but very quickly (0.04 s by the vendor's own test). Names would be copied from the transcript.

**Gemma-size models fit step 7.** Untrained, the small Gemma 4 models score 22-26% on an independent tool-use test, against 65% for the 31B. Trained on one narrow set of commands, even smaller models reached 91-98% in published tests, mostly run by the companies selling the training. We have 280 examples and need thousands.

## 8. What I ruled out

| Option | Why not now |
| --- | --- |
| One model that takes audio in and gives actions out, as Skydive does | Skydive has no public API. The ones we can use take 1.1-2.9 s, and the best one tested ignored only [14% of commands from a bystander](https://arxiv.org/abs/2609.32536). Worth re-testing as they improve. |
| Everything on the person's device | The best browser models need a strong graphics card, and typically are no faster than the India servers. Chrome's built-in recogniser uses its US English pack for Indian English. Apple's took 1.25 s with 32% word errors, and a web page cannot use it. |
| Gemma in the browser | A 2.3 GB download, and about 4-6 s per command with today's prompt on a top MacBook. |
| A native desktop app, like Skydive | People would have to install it. In the browser, drawing plus a separate camera thread costs about 0.01 s, so a native app would save almost nothing. |
| A new drawing engine or sync library | Drawing takes under 2 ms, and the speaker's own screen never waits for the sync. A rewrite is a lot of work for no visible gain. |
| Our own GPU from the start | About $760-2,800 a month for one always-on GPU, plus training work, before we know we need it. |
| Ending the sentence after a short silence | Tested at 0.32 s: it cut all 32 hesitant commands in two. Live drawing makes it unnecessary. |

## 9. Cost

About $0.55-0.80 per meeting hour with the microphone open (estimate): $0.47 for speech ([Deepgram prices](https://deepgram.com/pricing)), rising to $0.54 when a Deepgram promotion ends on 13 February 2027, and the rest for the second reader. No fixed GPU cost until step 7.

## 10. What could change this plan

- **Real voices.** Every test used computer voices. On Indian English names and similar details, Deepgram Flux gets about 60% right against 70-73% for the best rivals ([Voice Arena](https://voicearena.com/entity-bench), a harsher test than whiteboard talk). A [rival vendor's test](https://www.assemblyai.com/benchmarks) shows the same gap for Indian accents: 35% of names wrong, against 19-22% for four others. Step 6 checks this.
- **The fast model's real speed from India.** Nobody has timed our prompt there.
- **Ordinary conditions.** Everything here ran on one fast Mac, on a quiet connection at about 4 a.m. A mid-range Windows laptop with the camera and Meet running is untested.
- **Vendor limits.** Deepgram India allows 150 streams at once, asks to be contacted before production traffic moves over, and does not switch region by itself in an outage. Groq's published limits contradict each other.
- **Two people giving commands at once,** or a remote person's "Airo" coming out of the loudspeakers. Echo cancellation is on, but neither is tested.
- **Privacy.** The microphone also hears clients. Everyone in the room should know, and text sent to a US-hosted model leaves India. India's rules on notice and consent are due to apply from mid-May 2027.

## 11. Build notes

**Step 1: stop the waste**

- Set `DEEPGRAM_WEBSOCKET_URL` to `wss://api.in.deepgram.com/v2/listen`. Tell Deepgram first. Its India servers fail rather than switch region in an outage, so the app must fall back to the current address by itself.
- Lock the Flux version in our settings. A newer one (v1.5) is coming and is not on the India servers yet.
- `keepAlive()` in `apps/api/src/transcription/deepgramFlux.ts` sends a message Flux rejects, and Deepgram then closes the stream. Send a WebSocket ping instead.
- Record four times per command: last word, first drawing, right result, closed. Nothing records the last word today.
- Turn my test recordings into a replay test: 172 simple commands, 48 free-form, 32 with pauses, 60 lines of meeting talk. Run it before each release, and on a schedule in case the vendor changes something.

**Step 2: draw while they speak**

- Build one new module that takes the sentence so far plus the board, and returns a draft. Keep it outside `AirboardPrototype.tsx`.
- On every word update, re-read the whole sentence against the board **as it was before the command**, then change only what differs from the current draft.
- The newest live word is wrong about 1 time in 5, the one before it 1 in 15, and older ones almost never. Use the newest word only for things that are cheap to correct, such as a name.
- In 6 of 14 multi-part test sentences the rules would draw the first part before the rest is heard. When such a sentence goes to the AI, its answer must take over that draft, not draw it again.
- Use one default place for drafts: where the hand points if a hand is up, otherwise the middle of the view. Today "add an API" goes to the middle and "add an API here" goes to the hand, so a draft would jump.
- Hold "make the API ..." for one more word when the board already has an API. The rules read it as "create an API" until "wider" arrives.
- Previews and single undo steps already have support: `ghostElement`, and `patchSceneElements` with `recordHistory: false`.
- Close the command on the speech service's own end signal, a palm drop followed by about 0.3 s of quiet, or the next "Airo". If more words follow straight after, join them. With the name reliably heard (step 5), joining and mending took hesitant commands from 13 to 30 right out of 32.
- Repairs that helped: "call" or "cold" after a new shape means "called", "renamed" means "rename", and full stops at pauses are ignored.
- Every local change refreshes the speech hint list (`refreshRealtimeSpeechKeyterms`). Sending it mid-sentence did no harm in 56 test commands, but refresh it only when a command settles, so a half-heard name never becomes a hint.
- Remove the fixed pause (`VOICE_COALESCE_HOLD_MS` in `voiceCommandRouter.ts`) on this path only.
- 52 of the 137 simple phrases that wait today store an older kind of undo entry. Test both kinds.
- Teach the rules more shape words. "Add a cache" goes to the AI today, as do load balancer, browser, mobile app, bucket and worker. Add them as creation words only: the alias list also decides which shapes a delete finds.
- Talk after a command can sound like more of it ("called him yesterday", "next to the window"). Name only a shape that has no name yet, and move one only when the place exists on the board.
- Commands run one at a time, so changes to a draft must go through the same queue.
- Put a small "heard you" sign on the canvas, and say at once if hearing drops. The Airo panel is hidden by default.

**Step 3: camera thread**

- Move `packages/gesture-engine/src/mediapipe.ts` into a Web Worker and hand it camera frames without copying them.

**Step 4: fast second reader**

- Time each candidate from Mumbai with the short prompt. Judge the first usable line, not the first token, because some models think first.
- Ask for one line per edit and draw each line as it completes, for example `+ database "Orders" right of #2` or `#2 > #5 "reads"`.
- New words arrive every 0.24 s, faster than most calls finish. Let two or three calls overlap and keep any answer that still fits the newer words.
- While the person is still talking, draw a step only when two answers in a row agree on it.
- Cancelled calls count as provider failures today, and three in a row block AI commands for 30 s. Use the breaker's `abandon()`.
- An edit by someone else throws away an early plan today. Keep the lines that still fit.
- Shapes without a stated place are positioned from the complete plan today. Drawing step by step needs a position for each step.
- Set a spending cap per meeting, and turn off data retention at the model host.

**Step 5: hearing its name**

- Stronger hints such as "Airo add" recovered 7 of the 22 missed names in the hardest clips. They also turned "arrow keys don't work" into "Airo keys don't work" every time, so add them only with the detector.

## 12. What is built

Steps 1-3 are in the code, off in production until someone switches them on. How it works is in [Voice Agent Architecture and Observability](<Voice Agent Architecture and Observability.md#live-drawing>).

**Measured by replaying the recorded word timelines** through the real router, command hold and live drawing (`pnpm eval:live-drawing`). A real microphone, the trip through our server and painting the frame come on top.

| Recording | Right drawing after the last word: typical / slow | Ended exactly as spoken |
| --- | --- | --- |
| Simple commands | 0.02 / 0.28 s | 35 of 59 |
| Simple commands, sentence end forced | 0.04 / 0.28 s | 62 of 101 |
| Commands with a pause in the middle | 0.22 / 0.89 s | 24 of 32 |

Something plainly wrong flashed up in 2 of 448 commands, and none of the 60 lines of meeting talk drew anything as they were spoken. Most commands that did not end as spoken had their "Airo" misheard, which only step 5 fixes.

**Different from the plan above**

- "Here" keeps the hand's place at the end of the sentence, as today. The plan asked for one place fixed at the start; the draft slides after the hand instead.
- The 1.2 s hold is still there, but only the command waits for it, not the drawing. So other people on a live link see a command about as late as before.
- Free-form requests start at the planner 0.65 s after the last new word instead of when the sentence is closed. The model is unchanged, so they are only as fast as it is.

**Not proven yet:** real voices and microphones, Safari, a Windows laptop with the camera on, a voice stream kept open through a long silence, and how India's servers behave with our settings.

**To switch it on**

1. Release the API and the web app. The new API asks Deepgram for the exact version `flux-general-en-v1.0`, so speak one command on the staged API before promoting it. If Deepgram refuses that version, the API falls back to the plain name by itself and logs a warning. `DEEPGRAM_FLUX_VERSION=off` always uses the plain name.
2. Set `AIRBOARD_LIVE_DRAWING=on` and `AIRBOARD_HAND_TRACKING_WORKER=on` on the API service, and send traffic to the new revision. Open boards pick it up the next time their voice starts; a reload does it at once.
3. For the India servers, tell Deepgram first. Then set `DEEPGRAM_WEBSOCKET_URL=wss://api.in.deepgram.com/v2/listen`. The current address becomes the fallback by itself.
4. Watch `turn_timing` in the voice traces, and Deepgram's open streams and bill: a quiet board now keeps its stream open instead of losing it.
5. Add to the help page *Airo voice* that shapes appear while you speak, and that **Undo** on one takes back the command.

To switch it off, set either to `off`. Nothing stored on boards depends on them.
