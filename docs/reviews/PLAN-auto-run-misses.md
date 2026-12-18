# PLAN — automatic summaries that never retry, and an out-of-date background worker

**Status: PASS WITH ITEMS (rev 4). Plan review complete; approved by the owner on 2026-12-18.**

- **Branch:** `fix/auto-run-misses`.
- **Review scope:** two bug fixes, one of which adds a user-facing notice. So all 8 roles review it, not only Backend, SDET and Ops. The owner approves the plan before any code.

## What the owner reported (2026-12-18)

> sometimes the app isn't auto-summarizing videos on channels that i have marked to auto summarize.

## What we know

- **Automatic runs do work.** Two videos the owner opened on 2026-12-18 both logged `[TL;DW auto] run` and then `badge`.
- **The background worker was out of date.**
  - The page ran 1.6.0 code: the owner's console line came from `content.js:2261`, which is that line only in 1.6.0. `chrome://extensions` also said 1.6.0.
  - Yet the usage log had no `trigger: "auto"` row, ever, including for a run we know was automatic. The 1.6.0 worker sends that label; 1.4.0 and 1.5.0 don't.
  - After the owner reloaded the extension, the next automatic run was logged as `auto`.
  - Nothing told the owner. It could have gone unnoticed since 2026-11-14.
- **A listed video can be skipped for good (from reading the code).** `decide()` in `content.js` runs once. If `autoRunDecision` says `skip:request-active` or `skip:panel-open`, nothing checks again until the tab is hidden and shown, or another navigation happens.
- **Not known:** whether that is what the owner has been seeing. No missed video has been caught with its console line yet. Both fixes are worth making either way, and the PR must not claim to have fixed the report outright.

## Fix 1: wait, don't give up

1. **`autoRunDecision` separates "never" from "not yet"** (`channels.js:84`). The permanent answers come first:
   - `skip:not-listed`, `skip:already-handled`, `skip:have-summary`: final, as today.
   - `wait:request-active`, `wait:panel-open`, `wait:notice`: temporary.
   - `run`.
   - `have-summary` moves above the temporary ones, so a video whose summary is already on the page never waits.
2. **On a `wait:` answer, `decide()` checks again every 2 s** (`AUTO_RETRY_MS`), through the same single `autoTimer`.
   - Everything that cancels a check today still does: another navigation, hiding the tab (showing it starts a fresh check), or a toolbar click, which also marks the video handled.
   - There's no time limit. It's one small timer, and only while the tab is visible on a listed channel's video.
3. **`wait:notice` is new.** While a TL;DW notice (`#tldw-toast`) is on screen, an automatic run holds off.
   - Why: waiting makes a new collision likely. Video A's summary finishes, its "click to read" notice appears, and B's automatic run would start within 2 s.
     - `startSummarize` clears `pendingOffer`, so A's "needs your answer" notice would do nothing when clicked.
     - Clicking A's "ready" notice calls `showResult`, whose `clearTimers()` would stop B's keepalive ping, and Chrome could then shut the worker down in the middle of B's summary.
   - Notices last 12 to 20 s, so the cost is a short delay.
4. **Logging:** each `wait:` reason is logged once per video through `logAuto`, then `run`.

## Fix 2: say when the background worker is out of date

1. **A build stamp in one place:** `BUILD: "1.7.0"` in `channels.js`, exported on `TLDW_CHANNELS`.
   - `runtime.getManifest().version` can't be used: it comes from Chrome's record of the extension, which said 1.6.0 while the worker was running older code.
   - `channels.js` is loaded by both sides. The worker holds the copy it started with, and the page gets the one on disk, so they differ exactly when the worker is stale.
   - A test asserts that `BUILD` equals the version in both manifests.
2. **The page asks once per page load,** from `initAutoRun`: `{ type: "build:check" }`. The worker replies `{ build }` in the existing `onMessage` listener, behind the same `sender.id` check.
3. **What counts as out of date:**
   - a reply whose `build` differs from the page's;
   - no reply, or an empty one, twice, 2 s apart. Workers from 1.6.0 and earlier don't know this message, so they never answer.
   - A thrown "Extension context invalidated" is **not** this case. It means the page is the old side, after an extension reload. It's ignored, as today.
4. **The notice,** through the existing `toast(…, "notice")`, once per page load:
   > TL;DW's background worker is out of date, so some features may not work. Open chrome://extensions, click reload on TL;DW, then refresh this tab.
   - It's also logged: `[TL;DW] worker build <x>, page build <y>`.
5. **It doesn't block anything.** Summaries, automatic ones included, carry on as they do today.

## Rev 2: Round 1's decisions (these take precedence over the sections above)

- **R1. A dropped run can try again** (Analyst 1). `decide` marks a video handled before its run starts. If the owner navigates away before the summarize request goes out, `leaveAutoRun` drops the run, and today that video is never retried on that page. Now the dropped branch removes it from `autoHandled`. Nothing was sent and no budget was spent. Drained, stopped and failed runs stay handled.
- **R2. Switching off means off** (Data 1). Every check, retries included, re-reads `autoRun`, the channel list and the listing. Turning the option off, or removing the channel, ends the wait.
- **R3. A tab from before an extension reload** (Data 2).
  - Today `startSummarize` sets `requestActive = true` before `runtime.connect`. If `connect` throws, as it's expected to in such a tab, the flag stays set and nothing in that tab ever auto-runs again.
  - Now `connect` comes first, inside a `try`. If it throws, the run's state is reset, automatic checks stop for that page, and `[TL;DW auto] refresh this tab` is logged once.
- **R4. `wait:notice` uses private state** (Architect 1, Analyst 3).
  - It's a variable holding the notice being shown, cleared only by that notice's own `dismiss`. It never reads `#tldw-toast` from the page, so a page script can't block runs or bring the collision back.
  - Only `ready` and `offer` notices count, since those are the ones whose click can collide. `error` and `notice` kinds, the out-of-date notice included, don't delay anything.
- **R5. The stamp can't be forgotten** (Architect 2). `tests/extension_build.json` records `BUILD` and a SHA-256 over the shipped scripts (`background.js`, `channels.js` without its `BUILD` line, `content.js`). If a script changes and `BUILD` doesn't, a test fails and says to bump it. "Differ exactly when the worker is stale" is narrowed to: they differ when the worker is running a different *build* from the page. A page and worker that are equally old aren't detected.
- **R6. The notice's wording** now covers every tab:
  > TL;DW's background worker is out of date, so some features may not work. Open chrome://extensions, click reload on TL;DW, then refresh your open YouTube tabs.
- **R7. Claims.** Lens 4's "fewer missed videos" becomes "removes three known ways a video could be missed" (a permanent skip, R1 and R3). Nothing shows that the stale worker caused misses.

**Acceptance criteria changed by rev 2:**
- **AC2:** a waiting video starts within 2 s of the *last* blocker clearing. When a background summary finishes, that blocker is usually its notice.
- **AC4:** one automatic run *sent* per video per page. A run dropped before sending may start again on return.
- **AC5:** no automatic run starts while a `ready` or `offer` notice shows. A page that adds, removes or clones `#tldw-toast` changes nothing.
- **AC12 (new):** turning the option off, or removing the channel, during a wait means no run.
- **AC13 (new):** when `connect` throws, `requestActive` is false, no timer is pending, nothing escapes, and one log line is written. A manual click in that tab shows an error instead of a stuck panel.
- **AC14 (new):** changing a shipped script without changing `BUILD` fails a test.

## Rev 3: Round 1's confirmation and Round 2's decisions (these take precedence over rev 2)

- **U1. The out-of-date notice is shown only in a visible tab** (UX 1). If the tab is hidden when the check finishes, it waits for the tab to be shown. It counts as shown only then.
- **U2. It holds automatic runs while it's up** (UX 2), so a summary's notice can't replace it a second later. This amends R4 and AC5: the notices that hold are `ready`, `offer` and the out-of-date one. The `error` and "paused" notices don't.
- **U3. Final wording** (UX 3), replacing R6. Once per page load, 20 s:
  > TL;DW was updated, but its background worker is still running the old version, so some features may not work. To fix it, open chrome://extensions, click reload on TL;DW, then refresh your YouTube tabs.

  In Firefox, `chrome://extensions` becomes `about:debugging`.
- **U4. Holding is kept over changing `showResult`** (Q3). Otherwise B's result would replace `lastPayload` while A is open, and A's Regenerate would re-run B.
- **U5. A dead offer takes its notice with it.** When `onNavigated` clears `pendingOffer`, it also dismisses that notice.
- **U6. Nothing is shown while a video waits.** The console line is enough.
- **B1. Q2 answered by not depending on it.** "No answer" means no valid `build` 2 s after sending, whether the promise resolves empty, rejects or never settles. Two attempts. A late matching answer to either cancels the notice. If `runtime.id` is gone, or a send throws, the check ends with no notice.
- **B2. The worker answers synchronously:** `sendResponse({ build: channelsLib()?.BUILD ?? null })`, then returns `undefined`.
- **F1. `decide` checks `autoRun` itself on every tick** (R2), along with the listing.
- **F2. `startSummarize` connects into a local variable before it touches any state** (R3). If that throws:
  - reset the timers, `port`, `currentRun`, `autoRunVid`, `requestActive` and `backgrounded`;
  - set a permanent `autoDead` flag that `scheduleAutoCheck` checks, so showing the tab or navigating can't restart checks;
  - if the run was the user's own (Regenerate, or accepting a transcription), show: "TL;DW was reloaded since you opened this tab. Refresh the page, then try again."
  - Nothing is promised about a toolbar click in such a tab: what it reaches after a reload is unverified.
- **F3. R1 applies only to the never-sent branch** of `leaveAutoRun`. It also clears that video's `autoLogged` entries, so the second `run` is logged.
- **F4. `dismiss` clears the held-notice variable only if it still holds that element,** and `toast()` clears it when it replaces a notice.
- **F5. Tests:** the harness's default reply answers `build:check` with the current `BUILD`, so existing tests don't show the new notice.
- **C1. Claims** (Analyst, replacing R7). The PR says this removes **two** known ways a video could be missed: the permanent skip, and a run dropped before it was sent. A tab left open through an extension reload still won't auto-summarize until it's refreshed. It now stops cleanly and says so in the console.

**Acceptance criteria changed by rev 3:**
- **AC5:** no automatic run starts while a `ready`, `offer` or out-of-date notice shows.
- **AC7** adds: a hidden tab shows the notice only once visible; a late matching answer cancels it; a promise that never settles counts as no answer; a missing `runtime.id` means no notice.
- **AC13** is tested through Regenerate and the transcription accept button, not the toolbar.
- **AC15 (new):** clearing an offer by navigating dismisses its notice, and a waiting run then starts.

## Rev 4: Round 3's decisions (these take precedence over rev 3)

- **S1. Order of notice and run** (UX, SDET 1). Automatic runs wait until the build check settles: an answer, two misses, a throw, or a missing `runtime.id`. It always settles within about 4 s, so it can never block runs for good. The out-of-date notice waits while a `ready` or `offer` notice is showing.
- **S2. The stamp can't be bypassed** (SDET 2, replacing R5's JSON file). `BUILD` is `"1.7.0+<first 8 of a SHA-256>"` over `background.js`, `content.js`, and `channels.js` minus its one `BUILD` line. A test recomputes it, and checks that the version part matches both manifests.
- **S3. Mutation runs leave the stamp test out.** It would fail on every mutation and make the results meaningless.
- **S4. Harness:** the fake `runtime` gets an `id` and a `connect` that can throw; `probe_checks.js` gets the new state; AC3 counts `autoTimer` only. AC13 calls `startSummarize` with the arguments Regenerate and Transcribe use; `render_checks.js` already pins those buttons' calls.
- **S5. New ACs:**
  - **AC16:** with a silent worker and a cached summary, the out-of-date notice shows for its full 20 s, then the run starts. With a `ready` notice already up, the out-of-date one comes after it.
  - **AC17:** a run dropped before it was sent runs again on return, and is logged again.
  - **AC18:** an `error` notice that replaces a held one releases the hold.
  - **AC19:** a late matching answer removes an out-of-date notice that's already showing.
  - **AC20:** `{ build: null }` counts as no answer; Firefox gets its own wording.
- **D1. Build in a separate worktree.** Chrome loads the extension from this checkout, so half-finished files here would reach the owner's daily tabs.
- **D2. The live check** (extends AC11). After the merge, the owner refreshes one YouTube tab **before** reloading the extension, and should see the notice. Then they reload, refresh, and should see none.
- **D3. Firefox** is detected from a `moz-extension:` URL. The README notes that pulling without re-running `build-firefox.sh` leaves both sides equally old, which the check can't see.
- **D4. Rollback:** revert, reload the extension, refresh tabs. No stored data changes. 1.6.0 has no check, so a missed reload is silent again.
- **D5. Logging:** a mismatch is logged when it's found, even in a hidden tab. `skip:off` is logged when switching the option off ends a wait.
- **Mutations:** Round 3's list, each of which must fail a check: the decision order, each `wait:` reason, the retry and its timer, each re-check, each notice that holds and each that doesn't, private state against the page's DOM, the `autoHandled` and `autoLogged` clearing, the order and every reset around `connect`, `autoDead`, both attempts of the build check and every kind of non-answer, the visibility rules, once per page, the worker's sender check and reply, and each file in the stamp.

## Also in this PR

- Version 1.7.0 in both manifests.
- `extension/README.md`: the waiting behaviour, and what the notice means.

## Acceptance criteria

1. **Decision order.** Each permanent reason wins over each temporary one. Each temporary reason is returned on its own. Otherwise `run`.
2. **Waiting then running.** With the panel open, a listed video starts one run within 2 s of the panel closing. The same holds for another request finishing, and for a notice leaving the screen.
3. **Waiting is cancelled** by navigation, by hiding the tab, and by a toolbar click on that video. Showing the tab again starts a fresh check. No more than one timer is ever pending.
4. **Never twice:** one automatic run per video per page, however many waits came first. The worker's budget counts it once.
5. **The collision:** no automatic run starts while any TL;DW notice is showing.
6. **Logging:** one line per wait reason per video.
7. **Build check:**
   - matching builds: no notice;
   - a different build, and no answer twice: one notice;
   - no answer the first time but a match the second: no notice;
   - a synchronous throw: no notice, and nothing escapes;
   - sent once per page load; a second injection sends nothing.
8. **The worker** answers `build:check` only for `sender.id === runtime.id`. With `channels.js` missing it answers `{ build: null }`, which counts as out of date.
9. **One stamp:** `BUILD` equals both manifests' versions.
10. **Coverage:** every guard is mutation-checked, the node checks' minimums are raised, and the full suite passes locally. The repo has no CI.
11. **In the owner's Chrome, after merging:** the owner confirms there's no notice after a reload. This is recorded as a manual check on top of the automated ones.

## Out of scope

- Retrying after `timeout`, where the page never showed its channel within 15 s. No evidence of it yet.
- A button that reloads the extension for you.
- Checking the server's version.
- Finding any other cause of missed videos. If one is caught, its console line decides the next step.

## Seven lenses

1. **CEO:** low risk. It fixes a trust problem: a feature that silently doesn't do what it promised.
2. **Purchasing:** no new permission, no new data, no added model calls beyond the runs the owner asked for. The 10-an-hour and 40-a-day caps still apply.
3. **Product/PM:** small, and it answers a real report. The risk is claiming more than is proven, so the PR states what isn't known.
4. **Daily user:** fewer missed videos. The notice appears only when something needs doing, and says what to do.
5. **Developer:** all local.
6. **Investor:** reliability of the headline feature.
7. **Marketing:** nothing to announce.

**Conflict:** Daily user (don't nag) against Product (don't let it go unnoticed for weeks). Resolved as one notice per page load, only while the worker is stale.

## Open questions for reviewers

- **Q1 (UX).** Is the notice's wording right? Is once per page load right, and is 20 s long enough to read it?
- **Q2 (Backend/Frontend).** What does `sendMessage` do in Chrome and Firefox when a listener exists but doesn't answer? The design must not depend on whether it resolves empty or rejects.
- **Q3 (UX/Frontend).** Is holding off while a notice shows better than fixing `showResult` so it doesn't clear another run's timers?

## Review log

One fresh agent per round, playing that round's roles, each with its own verdict.

- **Round 1 (rev 1):** Analyst PASS WITH ITEMS, Architect PASS WITH ITEMS, Data Engineer BLOCK (switching off doesn't end a wait; old tabs stuck after a reload). All addressed in rev 2, as R1 to R7.
- **Round 1 confirmation (rev 2):** all three PASS. The Data BLOCK is lifted. Wording on claims and AC13 applied in rev 3.
- **Round 2 (rev 2):** Backend PASS WITH ITEMS, Frontend PASS WITH ITEMS, UX BLOCK (the notice could expire unseen or be overwritten). All addressed in rev 3.
- **Round 2 confirmation (rev 3):** Backend PASS, Frontend PASS, UX PASS WITH ITEMS (the UX BLOCK is lifted). The timing gap is S1.
- **Round 3 (rev 3):** SDET PASS WITH ITEMS, DevOps PASS WITH ITEMS. All addressed in rev 4.

## Sign-offs (plan)

- [x] Analyst, Architect, Data Engineer (rev 2; items applied)
- [x] Backend, Frontend, UX (rev 3; items applied)
- [x] SDET, DevOps (rev 3; items applied in rev 4)
- [x] Seven lenses: one conflict, resolved
- [x] **Owner approval:** approved by the owner (Drew Curley) on 2026-12-18, both fixes.

## Build review (2026-12-18)

**Status: PASS.** All 8 roles, in round order: Rounds 1 and 2 by one agent, Round 3 by another.

- **Round 1:** Analyst PASS WITH ITEMS (the README overstated which notices make a video wait; fixed), Architect PASS, Data Engineer PASS.
- **Round 2:** Backend PASS. Frontend and UX PASS WITH ITEMS: clicking a summary's notice could put the out-of-date notice behind the panel. Fixed: the panel opens first.
- **Round 3:** SDET PASS WITH ITEMS (three untested paths around a late answer and one notice replacing another; tests added, the code was right). DevOps PASS.
- **Mutations:** 63 of 63 caught, 0 pattern errors, from a passing baseline, with the stamp test left out (S3). #41 first survived, which exposed a missing test, now added.
- **Suite:** 745 passed, 0 failed, 0 skipped, run locally; the repo has no CI. Node checks: page 344, worker 167, channels 86.
- **Not yet done:** the owner's check in their own Chrome (AC11, D2).

### Sign-offs (build)
- [x] Analyst, Architect, Data Engineer
- [x] Backend, Frontend, UX
- [x] SDET, DevOps
