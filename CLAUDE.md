# Project Context & AI Guidelines (`claude.md`)

## 1. Project Overview & Tech Stack

- **Core Mission:** Browser-based piano practice app. Load MusicXML/MXL scores, practice one or both hands with a computer keyboard mapped to a movable piano scope, assign fingerings in program mode, and play along with OSMD-rendered sheet music and synchronized highlights.
- **Stack:** React 19, TypeScript, Vite, Tailwind CSS v4, Zustand, Tone.js, OpenSheetMusicDisplay 2, Clerk (auth), Supabase (Postgres + RLS), custom MusicXML parser (`fast-xml-parser`, Zod), Vitest (unit), Playwright (browser E2E).
- **Architectural Patterns:**
  - **Client-only SPA** with no Next.js or server actions. All logic runs in the browser.
  - **Singleton engines.** `PracticeEngine`, `FingeringProgramEngine`, and `PlaybackEngine` are module singletons wired once in `App.tsx` with shared `AudioEngine` and `InputManager`.
  - **Zustand store.** `useEngineStore` is the single source of truth for script, step index, fingering state, scope, and UI settings.
  - **Script pipeline.** MusicXML → `PlaybackScript` (`StepOrder[]`) via `parser/`. Engines consume the script, and OSMD renders from raw XML separately.
  - **Mode routing.** `App.tsx` routes finger input to `FingeringProgramEngine` or `PracticeEngine` based on `fingeringMode`. Play mode uses `PlaybackEngine`.

## 2. Codebase Structure & Key Files

```
PlayRight/
├── claude.md                 # This file
├── README.md                 # User-facing docs and checkpoints
├── package.json              # Root deps (includes opensheetmusicdisplay)
└── playright/                # Vite app (Vercel root directory)
    ├── e2e/                  # Playwright sheet/OSMD browser E2E
    ├── playwright.config.ts  # Chromium + Vite webServer (`VITE_E2E=1`)
    ├── src/
    │   ├── App.tsx           # Engine wiring, input routing, auth ref
    │   ├── components/       # Dashboard, SheetMusicDisplay, PianoKeyboard, …
    │   ├── core/             # Engines, parser, input, audio, sync
    │   ├── store/            # useEngineStore (Zustand)
    │   └── types/            # Shared TS types (ScriptNote, ManualFingeringMap, …)
    ├── supabase/             # RLS + manual_fingerings SQL (run in dashboard)
    └── public/
```

**Crucial Files:**

| File | Role |
|------|------|
| `playright/src/store/useEngineStore.ts` | Central state, script load, manual fingering persistence hooks, guarded `setStepIndex` in program mode |
| `playright/src/core/FingeringProgramEngine.ts` | Program mode: MIDI-walk assignment, cross-hand capture, sheet `seekToStep`, live reprogram on complete steps, step advance |
| `playright/src/core/PracticeEngine.ts` | Practice/play step progression, chord completion, two-hand finger matching (uses `playingHand`) |
| `playright/src/core/PlaybackEngine.ts` | Play mode transport, per-note press/release scheduling, seek, replay |
| `playright/src/core/programStepGuard.ts` | Only `FingeringProgramEngine` may change `currentStepIndex` while program mode is active |
| `playright/src/core/practiceSteps.ts` | Step helpers: `programCurrentNote`, `programActiveTargetNote`, `isProgramStepComplete`, two-hand key maps |
| `playright/src/core/parser/MusicXMLMapper.ts` | MusicXML → script timing and note extraction (ties, chords, measures) |
| `playright/src/core/fingeringPredictor.ts` | Auto-fingering that applies manual fingerings and sets `playingHand` for crossovers |
| `playright/src/core/sheetMusicPracticeSync.ts` | OSMD highlight + line-based scroll sync |
| `playright/src/core/e2eHarness.ts` | `window.__playrightE2E` when `VITE_E2E=1` (load XML, seek, highlight/scroll probes for Playwright) |
| `playright/e2e/sheet-sync.spec.ts` | Minimal OSMD browser E2E: render, highlight, scroll, click-jump, play seek |
| `playright/src/core/scoreLibrary.ts` | Supabase CRUD for scores and `manual_fingerings` |
| `playright/src/types/index.ts` | `ManualFingeringValue`, `fingeringKey()`, `resolveManualAssignment()` |
| `playright/src/components/SheetMusicDisplay.tsx` | OSMD mount, deliberate click → program seek |
| `playright/src/components/PianoKeyboard.tsx` | Virtual keyboard, program status bar, scope labels |
| `playright/supabase/manual_fingerings.sql` | Schema/docs for persisted fingering overrides |

## 3. Constraints & "Don't Touch" Zones

- **Program step index:** Do not call `setStepIndex` from UI/sync code during program mode. Use `FingeringProgramEngine.seekToStep()` for sheet jumps or `runWithProgramStepIndexWrite()` inside the program engine only.
- **Hand semantics:** `ScriptNote.hand` is the **notated staff hand** (engraving). `playingHand` is the **physical hand** that plays the key (crossovers). Never swap these when persisting or matching input.
- **Manual fingering keys:** Always `onset:notatedHand:midi` via `fingeringKey()`. Crossovers persist as `{ finger, physicalHand }`. Same-hand assignments are plain finger numbers.
- **Supabase schema:** Do not alter `scores` or RLS in app code. Add/update SQL under `playright/supabase/` and document in README.
- **Modals gate input structurally:** Render every modal through `components/ModalOverlay.tsx`. While mounted, it registers in `blockingOverlayCount`, and every keyboard input path checks only `selectInputBlocked`. Never gate on per-modal `*Open` flags. `modalOverlay.guard.test.ts` fails on any hand-rolled `aria-modal` or `fixed inset-0` backdrop.
- **Focused controls own the keyboard:** Every keyboard capture site (InputManager, PianoKeyboard, `usePracticeKeyboardShortcuts`) stands down when `keyboardBelongsToFocusedControl(event)` is true (`core/focusedControlInput.ts`): value controls always, button-like controls only when keyboard-focused (a mouse-clicked button must not mute the piano). Releases still run. Add new capture sites through this predicate, never a local tag check. Tab is not a piano key.
- **Edit mode removed:** Fingering capture is program mode only. Do not reintroduce a separate edit mode without explicit request.
- **Cross-hand crossovers:** Persist as `{ finger, physicalHand }` on `onset:notatedHand:midi` via `manual_fingerings`. Legacy `manualHandOverrides` localStorage is migrated on score load (`manualHandOverrideMigration.ts`) and no longer rewrites `note.hand`.
- **Deploy layout:** Vercel project root is `playright/`. OpenSheetMusicDisplay and onnxruntime-web live in the **repo root** `package.json`, so CI/deploy must install root deps before building the app. The install/build commands are committed in `playright/vercel.json`. `vite.config.ts` allows the ORT `dist` folder in `server.fs.allow`, or dev 403s the WASM and ML fingering silently falls back to DP.
- **Style / lint:**
  - TypeScript is strict. Use `.ts` / `.tsx` import extensions (e.g. `'../core/foo.ts'`).
  - Functional React components, with hooks for side effects.
  - ESLint flat config (`playright/eslint.config.js`). Run `npm run lint` and `npm test` in `playright/`. For sheet/OSMD regressions, also `npm run test:e2e` (install once with `npm run test:e2e:install`).
  - Prefer minimal, focused diffs, and match existing naming and module boundaries.
  - Do not add markdown docs unless asked (README / this file are exceptions).
  - **E2E harness:** Only attach `window.__playrightE2E` under `VITE_E2E=1`. Keep `e2e/` small and high-signal. Do not expand into exhaustive UI coverage without request.

## 4. Known Roadblocks & Historical Pitfalls

- **Program step index fights:** Multiple subsystems (sheet sync, scope align, keyboard) used to overwrite `currentStepIndex` in program mode, causing jumps (e.g. reverting to measure 2). Guarded by `programStepGuard`. Watch any new subscriber that calls `setStepIndex`.
- **Complete-step finger presses:** Previously advanced to the next step instead of reprogramming. The fix is to start a refinger pass (`programRefingerNoteIndex = 0`) when `programCurrentNote` is null but the step is complete.
- **Sheet click vs scroll:** Only **deliberate** note clicks should call `seekToStep`. Drag/scroll must not jump steps. Engine also locks sheet seeks for ~500ms after auto-advance (`sheetSeekLockedUntil`).
- **Skip-forward on program start:** Fully fingered steps from saved library data are skipped to the first incomplete step, so navigation back requires a sheet click or landing on that step index manually.
- **Cross-hand regression surface:** Physical-hand progress counts, keyboard next-note hints, practice matching, and Supabase round-trip must stay aligned. Tests live in `fingeringModes.test.ts`.
- **MusicXML timeline drift:** `MusicXMLMapper` can advance time on tie-stop before chord tones on the same beat, inflating onsets (seen on complex scores like `morns-like-these-honkai-star-rail.musicxml`). Grace notes ride as `graceBefore` metadata (play-mode scheduled, no timeline advance), so parser changes need fixture tests.
- **Octave-shift is display-only (do NOT "fix" it):** MusicXML `<pitch>` is the *sounding* pitch. `<octave-shift>` only tells the renderer to engrave the passage an octave lower/higher with an 8va/8vb bracket. The parser correctly uses pitch data as-is. Applying a naive ±12 would push morns' final E7 to off-piano E8 (MIDI 112) and the range guard would drop the note. Locked by `octave-shift.parser.test.ts`.
- **Play mode duration sync:** Highlights must follow note **release** time (ties, half notes), not just step onsets. `playingMidiPressTracker` handles repeated same-pitch attacks.
- **Fermata playback (fixed):** Play mode previously froze or lingered at fermatas (notably Constant Moderato measure 8–9) because fractional Transport ticks never fired, pickup fermatas on short notes did not extend the following whole-note chord, and seek/advance left notes sounding. Fixed in `playbackTiming.ts` (2× hold, `buildFermataPlaybackContext` carry-forward, release-aligned offsets) and `PlaybackEngine.ts` (`safeTickTime` integer rounding, callback error isolation, `releaseAll` on seek). Regression: `constant-moderato-fermata.test.ts`.
- **Sustain pedal is voice-budgeted:** `scoreTiming.pedalSpans` (document onsets) feeds `pedalRingEndOnset`, applied after `resolveNotePlaybackDurationQuarterNotes` and never inside it, because `stepDurations` drive fermata offsets and must not move attacks. A pedaled note rings to the lift or the next same-pitch attack. `planPedalVoiceEnds` (`pedalVoicePlan.ts`) plans the whole piece ahead of playback and releases the oldest pedal-held notes early only where voices would pass `PLAYBACK_VOICE_BUDGET` (29), never before their written release. Do not replace the budget with a fixed time cap (0.75s cut notes off with the pedal still down) or remove it (unbounded voice pile-up caused the audio cutout bug). Highlights follow the key release, not the pedal. Peak voices are pinned in `PlaybackEngine.pedal.test.ts`.
- **Audio init:** Tone.js requires a user gesture, so `App.tsx` warms audio on first pointer/keydown.
- **Large score assets:** Bundled `.musicxml` files (especially multi-thousand-line scores) are for fixtures/regression, so do not read or diff them unless working on parser/load behavior.
- **Build hygiene:** Unused imports and strict `ManualFingeringMap` literals have broken Vercel builds before, so keep `npm run build` clean.
- **Sheet sync unit vs E2E:** `sheetMusicPracticeSync*.test.ts` mocks OSMD (logic only). Real render/scroll/click regressions need Playwright (`e2e/sheet-sync.spec.ts`). Practice highlights require an active practice session (`startPractice`) so `expectedMidiNotes` is non-empty. Constrain the sheet with `flex: 0 0 auto` when forcing wrap/scroll in tests.

## 5. Token Efficiency & Output Protocols (Strict)

- **Code modifications:** Provide targeted snippets or diffs. Do not output unchanged wrapper code or entire files.
- **Exclusions:** Do not read or analyze `node_modules/`, `dist/`, large bundled `.musicxml` assets, log dumps, or minified scripts unless the task explicitly requires it.
- **Brevity:** Omit conversational fluff and lengthy post-code explanations. Let the code speak for itself.
- **Verification:** After substantive changes, run `npm test` and `npm run build` from `playright/` (not the repo root). For sheet/OSMD sync changes, also `npm run test:e2e`.
- **CI:** `.github/workflows/ci.yml` runs on every push and PR: install (root + app, as in `vercel.json`), lint, `tsc -b`, `vitest run --maxWorkers=2`, build, E2E. The worker count is pinned because the default runs vitest workers out of memory on constrained machines (use `npx vitest run --maxWorkers=2` locally for the same reason). The fingering gates fail if ML inference falls back to DP (`getMlFingeringFallbackCount`).
- **Checkpoints:** Stable milestones use annotated git tags (`checkpoint-*`). Update the README Checkpoints table when tagging. The latest is `checkpoint-sheet-e2e` (Playwright OSMD browser E2E for load/highlight/scroll/click/play seek).
