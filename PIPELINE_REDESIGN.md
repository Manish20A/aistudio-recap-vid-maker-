# Pipeline redesign — understanding first, story second, narration third

This document maps the **current** recap pipeline to the **target** pipeline and
marks what is kept, upgraded, added or replaced. It is the review artifact for the
redesign. Phase 1 (structured understanding + reconstruction), Phase 2 (ranked
story beats, the character bible, evidence-only Stage 1, aspect warnings and
per-sentence panel refs), Phase 3 (deterministic grounding + beat-coverage audit)
and the Phase 4 quality pass (pacing audit, eight-dimension benchmark, real-chapter
capture and stage model routing) are implemented in the working tree.

Status legend:

- **KEEP** — already correct, no change.
- **UPGRADE** — same stage, richer contract / stricter output.
- **ADD** — new stage or new field.
- **REPLACE** — the old behaviour is removed once the new path proves itself.
- **PHASE 2/3** — deliberately not in this change set.

The governing rule:

> Understanding happens before selection. The chapter is reconstructed into an
> event timeline before any scene is pruned. Narration is written last, against
> that verified timeline.

---

## 1. Current pipeline (as built)

`POST /api/generate-storyboard-script` → `generateStoryboardRecapScript()`
(`src/server/geminiService.ts:1811`)

```
storyboards (contact sheets)
  │
  ├─ Stage 1  vision evidence extraction            VISION_EXTRACTION_SYSTEM_PROMPT + inline prompt
  │            (each panel gets visual, ocr, action, characters, keep, provenance)
  │            no narration: the vision pass is evidence only
  │
  ├─ Stage 2  deterministic purge / budget / ledger  (no prompt)
  │            dead cards, junk closeups, duplicates, runtime trim,
  │            dropped-panel OCR becomes continuity context
  │
  ├─ Stage 3  editChapter()                         storyEditor / storyTreatment
  │            ├─ analyzeChapterTreatment  (understand)  TREATMENT_SYSTEM_PROMPT
  │            ├─ planNarration            (plan)        PLAN_SYSTEM_PROMPT
  │            ├─ writeSegments            (write)       WRITER_SYSTEM_PROMPT
  │            └─ buildPanelNarration      (distribute paragraphs to panels)
  │
  └─ Stage 4  punch-up / script doctor / stock-phrase cap
```

Known structural problems this redesign targets:

1. **Stage 1 both reads and writes.** The vision model drafted narration while it
   was still identifying what is in the frame. **Fixed:** Stage 1 is evidence
   only (`VISION_EXTRACTION_SYSTEM_PROMPT`); narration is written downstream.
2. **Understanding is post-selection and text-only.** The treatment sees only the
   panels that survived image pruning, and never the images. **Fixed:** Phase 1
   reconstructs the timeline before selection.
3. **No chapter event timeline.** There is a treatment with scenes and a causal
   chain, but no explicit "event N caused event N+1" ledger built from *all*
   panels with observed / stated / inferred / unknown provenance. **Fixed:**
   `reconstructStory()` runs before selection and feeds the treatment.
4. **No sentence → panel reference contract.** Grounding is heuristic
   (`groundTokens`, banned-word scrub), not enforced per sentence. **Fixed:** the
   writer emits per-sentence `panelRefs`, distribution caps them at the voiced
   panel, and verification scopes each sentence to them.
5. **No separate temporal/visual critic.** The polish pass fixes style, not
   evidence.
6. **Dead instructions still live.** `SCRIPT_SYSTEM_PROMPT` still contains
   "fold title cards" and "every analysed panel is a beat"; it remains only for
   legacy/fallback paths, not the Stage-1 vision pass.

---

## 2. Target pipeline

```
1. Chapter ingestion                    KEEP      scraper + page order + coordinates
2. Panel understanding                  UPGRADE   structured, provenance-tagged
3. Story reconstruction                 ADD       chronological event timeline (Phase 1)
4. Character & continuity memory        UPGRADE   character bible (Phase 2)
5. Story beat selection                 REPLACE   beats from the timeline, not from filters
6. Narrative planning                   UPGRADE   plan against verified beats
7. Script generation                    UPGRADE   beat-based narration + panel refs
8. Script verification                  ADD       visual + temporal critic (Phase 3)
9. Voice & video production             KEEP
```

---

## 3. Stage-by-stage mapping

### 3.1 Panel understanding

| Current | Target | Action | Phase |
|---|---|---|---|
| `/api/analyze-scenes-vision`, `/api/analyze-chapter` produce free-text panel summaries | Structured panel record with `observed`, `stated`, `inferred`, `unknown`, `location`, `storyFunction`, `confidence` | UPGRADE | **1** |
| Stage-1 contact-sheet prompt returns `visualDescription`, `ocrText`, `actionRead`, `characters`, `keep`, `beat` (no narration) | Same fields **plus** the provenance block; narration never leaves Stage 1 | UPGRADE | **1/2 (shipped)** |
| `EditorPanel` = `{ index, visual, ocr, characters, action }` | `EditorPanel` gains optional `understanding` | ADD | **1** |
| Narration drafted in Stage 1 | Extraction only; narration deleted from Stage 1, with a deterministic legend/action fallback so provider failure is not silent | REPLACE | **2 (shipped)** |

**Phase 1 contract added to every kept panel:**

```json
{
  "observed": ["what the image explicitly shows"],
  "stated": ["what dialogue / captions explicitly say"],
  "inferred": ["what the model believes is happening"],
  "unknown": ["what cannot be determined"],
  "location": "where the frame takes place",
  "storyFunction": "setup | revelation | escalation | reaction | transition | payoff | cliffhanger",
  "confidence": 0.0
}
```

Evidence rules added to the prompt:

- `observed` is never a copy of the dialogue and never a guess.
- `stated` is the printed line, paraphrased in English, not invented.
- `inferred` is allowed but must be labelled; it never becomes a fact downstream.
- `unknown` is preferred over a confident wrong answer.
- `confidence` is the model's own certainty on `observed` + `stated`.

### 3.2 Story reconstruction (new)

| Current | Target | Action | Phase |
|---|---|---|---|
| none | `POST /api/reconstruct-story` | ADD | **1** |
| none | `src/server/storyReconstruction.ts` | ADD | **1** |
| selection prunes before any story model sees the chapter | reconstruction consumes **all** extracted panels, before selection | ADD | **1** |
| treatment builds its own timeline per window | treatment consumes the chapter reconstruction block as prior knowledge | UPGRADE | **1** |

**Module contract** (`storyReconstruction.ts`):

```ts
type EvidenceType = 'observed' | 'stated' | 'inferred' | 'unknown';

interface ReconstructionClaim {
  claim: string;
  evidenceType: EvidenceType;
  panelRefs: number[];
}

interface ReconstructedEvent {
  eventId: number;
  panelRange: [number, number];
  event: string;
  cause?: string;
  result?: string;
  characters: string[];
  claims: ReconstructionClaim[];
  confidence?: number;
}

interface StoryReconstruction {
  events: ReconstructedEvent[];
  throughLine?: string;
  openQuestions: string[];
  notes?: string;
}

function reconstructStory(chat, params): Promise<StoryReconstruction | null>;
function renderReconstructionBlock(reconstruction): string;
```

Rules enforced by `RECONSTRUCT_SYSTEM_PROMPT`:

- Read every panel in reading order; do not write narration.
- Group panels that show **the same event** into one `ReconstructedEvent`.
- Every event has `cause` (what made it happen, if the panels establish it) and
  `result` (what changed).
- No event may describe what happens after its own `panelRange`.
- Every claim is tagged `observed`, `stated`, `inferred` or `unknown`.
- An inference is never written as fact and never promoted to `observed`.

**Integration:** called inside `generateStoryboardRecapScript()` after vision
extraction and before deterministic selection. It is **non-fatal**:

- no provider → skip;
- parse failure / empty result → skip;
- any exception → `console.warn`, continue.

The rendered block is injected into the treatment prompt as `STORY
RECONSTRUCTION (evidence, not narration)`. In Phase 1 it is **not** read by the
writer directly; the writer remains unchanged.

### 3.3 Character & continuity memory

| Current | Target | Action | Phase |
|---|---|---|---|
| `characterRegistry`, `storyMemory`, `renderCharacterRegistry` | Keep as series memory | KEEP | — |
| cast detection from names/faces | Character bible: aliases, abilities, goals, state, last location | SHIPPED | 2 |
| registry + carried state | Two memories: series memory vs chapter memory | SHIPPED | 2 |

Phase 1 does not change memory. Reconstruction only uses the current chapter's
panels plus page text; it never overwrites series memory.

Phase 2 adds the character bible (`src/server/characterBible.ts`):

- identity comes from the locked registry (name, short name, aliases, role,
  appearance); the vision pass never creates a second person for a known label;
- durable facts are `ability`, `goal` and `relationship`, read only from stated
  panel text, observed panel evidence or reconstruction claims that name the
  person;
- transient `state` (condition, location, last action) is chapter-scoped and is
  dropped when the bible is carried to the next chapter;
- every fact keeps `evidence`, `panelRefs` and, for `unknown` claims, `confirmed`
  — an inference stays a hypothesis and an unconfirmed claim is labelled
  "do not state as fact";
- a line that names nobody on a shared panel is not attributed to anyone, and a
  crowd/group/caption label never becomes a person;
- `series` keeps durable facts for people who are absent from this chapter;
  `chapter` is this chapter's reading and the only place state is meaningful;
- the rendered block is injected into the writer's existing story-memory context
  (contract unchanged), and the carried series block joins the treatment context
  for the next chapter.
- `ScriptGenerationResult.characterBible` returns the bible and
  `coverage.characterBible` summarises people/facts/state.

### 3.4 Selection and beats

| Current | Target | Action | Phase |
|---|---|---|---|
| deterministic purge/budget before the story model | **keep the filters**, but run them after reconstruction | UPGRADE | **1** (reconstruction first) |
| `keep` flag / junk closeups / aspect gate | aspect gate becomes a warning, not deletion; hard cards still win | UPGRADE | **2 (shipped)** |
| runtime budget trims texture beats | budget trims after beats are ranked; must-include beats are protected from soft drops and the budget | REPLACE | **2 (shipped)** |
| `analyzeChapterTreatment` scenes | story beats `{beatId, panels, purpose, event, importance, mustInclude}` | ADD — shipped | 2 |

Phase 1 changed the *ordering* — reconstruction sees all panels before selection.
Phase 2 keeps the hard filters (promo, title, blank, anti-scraper) authoritative,
but a wide frame is kept with an `aspectWarning` and a must-include beat cannot be
dropped by the junk-closeup, repeat, paraphrase-dedupe or runtime-budget passes.

### 3.5 Narrative planning

| Current | Target | Action | Phase |
|---|---|---|---|
| `PLAN_SYSTEM_PROMPT` splits treatment into segments with `job` + `requiredFacts` | Keep; consume verified reconstruction | UPGRADE | **1** (reconstruction context) |
| no sentence → panel contract | each segment carries `panelRefs`; each written sentence gets `panelRefs`, capped at the panel it is voiced on | ADD | **2 (shipped)** |

### 3.6 Script generation

| Current | Target | Action | Phase |
|---|---|---|---|
| `WRITER_SYSTEM_PROMPT` stays as-is | untouched in Phase 1 | KEEP | **1** |
| writer receives text only | writer receives the reconstruction block, story beats and per-segment panel evidence; each sentence returns `panels` anchors | UPGRADE | **2 (shipped)** |
| writer may infer causes between shown events | causal links between shown events are allowed, but a claim the reconstruction marked inferred/unknown is flagged when stated as fact | UPGRADE | **3 (verifier, shipped)** |

### 3.7 Verification

| Current | Target | Action | Phase |
|---|---|---|---|
| banned-word / stock-phrase / repeat guards | keep | KEEP | — |
| none | `POST /api/verify-script` visual + temporal critic | ADD | 3 |
| none | sentence rewrite for unsupported claims | ADD | 3 |
| none | temporal grounding: sentence cannot precede its evidence | ADD | 3 |

### 3.8 Contradictory prompts

| Prompt | Problem | Action | Phase |
|---|---|---|---|
| `SCRIPT_SYSTEM_PROMPT` RULE 3 "NARRATIVE TEXT FOLDING" | folds title cards into scenes | REPLACE | **1** (align text) |
| `SCRIPT_SYSTEM_PROMPT` RULE 9 "COVERAGE OVER COMPRESSION" | "every analysed panel is a beat" | REPLACE | **1** (align text) |
| inline Stage-1 prompt "title or cover cards (their text is folded into the next real scene)" | conflicts with card removal + event selection | REPLACE | **1** (align text) |

Phase 1 aligned the wording with the already-implemented card removal and
event-selection behaviour. Phase 2 removed the Stage-1 narration field entirely;
`SCRIPT_SYSTEM_PROMPT` remains only for legacy/fallback paths, not the vision
pass.

---

## 4. What ships (Phase 1 + Phase 2 beats & character bible + Phase 3 grounding + Phase 4 quality)

**New files**

- `src/server/storyReconstruction.ts` — types, `reconstructStory()`,
  `renderReconstructionBlock()`, windowing/merge/dedupe, `RECONSTRUCT_SYSTEM_PROMPT`.
- `src/server/storyBeats.ts` — `buildStoryBeats()`, `renderBeatBlock()`,
  `auditBeatCoverage()`, ranked beats with `importance` / `mustInclude`,
  `BEATS_SYSTEM_PROMPT`.
- `src/server/characterBible.ts` — `buildCharacterBible()`,
  `renderCharacterBibleBlock()`, `summarizeCharacterBible()`; deterministic
  series vs chapter fact memory with provenance, built from every panel.
- `src/server/scriptVerification.ts` — `verifyScript()`, sentence verdicts,
  temporal / inference / number checks, optional temporal repair.
- `src/server/scriptCritic.ts` — optional, off-by-default LLM critic
  (`critiqueScript()`, `renderCritiqueWarnings()`, `CRITIC_SYSTEM_PROMPT`).
- `src/server/scriptRepair.ts` — optional, off-by-default in-place repair of
  flagged sentences (`rewriteFlaggedSentences()`, `isScriptRepairEnabled()`).
- `src/server/pacingAudit.ts` — deterministic runtime/rhythm audit
  (`auditPacing()`, `formatClock()`): projected runtime vs target, sentence
  length, repeated openings and consecutive same-opening runs. Report-only.
- `src/server/scriptBenchmark.ts` — deterministic eight-dimension quality score
  (`scoreScript()`) and five-chapter aggregate (`aggregateBenchmarks()`):
  visual, chronological, character, dialogue, context, naturalness, repetition
  and coverage. Report-only.
- `src/server/modelRouting.ts` — stage-specific model lists (`routeModels()`,
  `parseModelList()`, `describeModelRoute()`): reasoning-first planning passes,
  the script list for narration and repair, and environment overrides per
  provider and stage.
- `src/server/realBenchmarkCapture.ts` — turns a saved editor result plus panel
  evidence into the benchmark inputs (`panelsFrom()`, `narrationMap()`,
  `reconstructionFrom()`, `beatPlanFrom()`, `captureRealChapter()`) and re-runs
  the verifier and character audit. No provider call, no edits.
- `capture_real_benchmark.ts` — CLI for one or more saved chapters; prints each
  chapter and the aggregate and writes `scratch/benchmark-capture.json`.
- `src/utils/printedSetup.ts` — one dependency-free detector for printed setup
  (`isPrintedSetupLine()`, `printedSetupText()`, `isPrintedSetupMarker()`): a
  legend, time-skip or world-exposition caption voiced as the page's own
  narrator. The client text-card gate, the script server's legend/budget passes
  and the treatment's faithful-opening pass all share it instead of keeping
  their own regexes. A scanlation-merger / group-banner block is never setup
  (`PROMO_JUNK_RE` rejects "NIGHT/AURORA/QUANTUM/LEVIATHAN/QI SCANS MERGER
  ANNOUNCEMENT", `QIMANHWACOM`, "JOINED FORCES", promo-only text returns `''`).
  When a real caption sits inside a promo-prefixed OCR blob or behind an
  OCR-debris run ("3: 1z DECADES AGO…"), `setupCaption()` extracts the tail
  from its setup anchor and strips the noise prefix; a plain leading number
  that can belong to the caption ("3 years ago…") is kept.
- `verify_printed_voice.ts` — harness for the printed-voice cleaner (21 checks:
  setup captions, spoken lines, rejections, repairs and de-duplication).
- `src/utils/printedVoice.ts` — turns a page-level OCR line into a speakable
  sentence (`cleanPrintedNarration()`) and recognises a line the writer already
  covered (`repeatsNarration()`). It repairs scanlation line-break artifacts
  ("HOLDERSI" → "holders", "LOOKSL" → "looks"), restores roster names, drops
  site tags, laughter, numeric stat windows, dangling clauses and crop-cut
  fragments, and de-duplicates an OCR line the page repeated with a new typo.
- `confirmUnknownClaims()` in `storyReconstruction.ts` — deterministic
  confirmation pass over `unknown` claims before beats and narration.
- `verify_reconstruction.ts` — harness for windowing, merge, provenance parsing,
  block rendering and prompt completeness.
- `verify_story_beats.ts` — harness for beat normalization, event-id expansion,
  ranking, window merge, non-fatal failures and block rendering.
- `verify_script_grounding.ts` — harness for temporal leakage, inference as fact,
  unsupported numbers, scene `panelRefs`, scoped number evidence, repair,
  tolerance, the grounding score and operator warnings.
- `verify_pipeline_integration.ts` — mocked-provider harness that drives
  reconstruction → beats → coverage → grounding → warnings as one pipeline.
- `verify_script_critic.ts` — harness for critic normalization, windowing/dedupe,
  clean scripts, non-fatal failures and warnings.
- `verify_script_repair.ts` — harness for accepted rewrites, re-verification,
  rejected proposals, provider failure, windowing and the opt-in flag.
- `verify_pacing.ts` — harness for runtime drift, short/long labels, speech
  seconds, sentence length, repeated openings, warning caps and edge cases.
- `verify_script_benchmark.ts` — harness for the eight dimensions, five-genre
  fixtures, a broken chapter, the aggregate view and empty input.
- `verify_real_benchmark_capture.ts` — harness for saved-panel parsing, legacy
  beat narration, editor-beat reconstruction, segment→beat ranking, tightest
  scene refs, the coverage target and a full real-chapter capture.
- `verify_model_routing.ts` — harness for default stage routes, global and
  stage-specific environment overrides, list parsing, purity and logging.
- `verify_claim_confirmation.ts` — harness for observed/stated promotion,
  unresolved claims, mixed events, missing evidence, immutability, idempotence
  and the beat guard.
- `verify_character_bible.ts` — harness for registry identity, stated/observed
  facts, chapter state, relationships, inferred/unconfirmed labels, attribution
  safety, captions/groups, series merge, rendering caps and immutability.
- `PIPELINE_REDESIGN.md` — this document.

**Modified files**

- `src/App.tsx`
  - Text-card / white-gutter gate: a slice whose pixel signature looks like a
    caption card (`colorBins <= 40`, `blankHoleRatio >= 0.2`, low art density) is
    still kept when its crop OCR or page-level read carries a printed setup line.
    The lookup uses the page maps already built for the script pass, so a legend
    card is not dropped before the server can voice it. Kept cards are logged.
- `src/utils/scanlationCleaner.ts`
  - `isStandaloneTextCard()` and `isCardLikeScene()` return "not a card" for a
    printed setup line, so a black legend card is not folded into a neighbour or
    removed by the endpoint guard.
- `src/utils/textLedger.ts`
  - `looksLikeCardScene()` never marks a printed setup panel as card text; its
    line survives as story narration even when the frame itself was dropped.
- `src/server/pageTextMap.ts`
  - `joinLines()` drops a low-confidence junk row (< 0.35) when the crop has at
    least one confident (>= 0.5) line, so OCR noise ("manitv [ntcdcd T") is not
    joined into the caption that gets voiced.
- `src/server/geminiService.ts`
  - Stage-1 prompt: add `observed` / `stated` / `inferred` / `unknown` /
    `location` / `storyFunction` / `confidence`; align title-card and coverage
    wording.
  - `extractedScenes` type + parse: carry the structured understanding.
  - Call `reconstructStory()` after extraction, before selection; non-fatal.
  - Call `buildStoryBeats()` on the reconstruction; non-fatal.
  - Protect `mustIncludePanels` from the story budget (hard filters still win).
  - `editorParams.panels`: forward `understanding`.
  - `editorParams.reconstructionBlock` and `editorParams.beatsBlock`: pass to the
    treatment path.
  - `ScriptGenerationResult.storyReconstruction` and `.storyBeats`: return the
    timeline and beat sheet to the client.
  - Run `verifyScript()` on the finished narration; repair clear temporal leaks,
    push warnings, return `ScriptGenerationResult.verification`.
  - When `ENABLE_SCRIPT_CRITIC` is set, run `critiqueScript()` after that and
    return `ScriptGenerationResult.critique`.
  - Recompute each scene's runtime from the final narration, run `auditPacing()`
    against `targetMinutes`, push capped pacing/rhythm warnings and return
    `ScriptGenerationResult.pacing`.
  - Score the finished chapter with `scoreScript()`, return
    `ScriptGenerationResult.benchmark`, log the overall/grade and add one warning
    when the overall is below 70.
  - Build the character bible after the locked registry; return it as
    `ScriptGenerationResult.characterBible` and log
    `[RecapScript] Character bible: N character(s), X fact(s), Y state note(s)`.
  - Pass the current bible through the writer's existing story-memory context and
    the carried series bible through the treatment context. The writer's system
    prompt and JSON contract are unchanged.
  - Merge the full-page read into crop OCR when the crop is empty or garbled
    (`isGarbledOcr`), and let `isCompleteLegend()` use the shared
    `printedSetupText()` so only a complete setup line is voiced.
  - Protect printed setup panels from the story budget (same as must-include
    anchors) and exempt them from the endpoint card guard.
- `src/server/storyMemory.ts`
  - export `detectLocation()` and `INJURY_PATTERN` so the bible reuses one
    location/injury vocabulary instead of drifting.
- `src/server/storyEditor.ts`
  - `EditorPanel.understanding` optional field.
  - `EditChapterParams.reconstructionBlock` and `.beatsBlock`.
  - forward both into `analyzeChapterTreatment`.
- `src/server/storyTreatment.ts`
  - `TreatmentParams.reconstructionBlock` and `.beatsBlock`.
  - inject `STORY RECONSTRUCTION` and `STORY BEATS` into the treatment prompt.
  - include structured understanding in `buildPanelBlock` / `panelEvidenceLine`.
  - `openingExpositionLine()` uses the shared printed-setup detector, so a world
    caption (not only a time-skip opener) drives the faithful opening.
  - `isGarbledOcr()` rejects lone leading letters, stray braces and mid-word
    case flips, so failed reads are never voiced as dialogue.
  - `looksLikePanelDescription()` rejects bare participial / "Then ..." /
    name-plus-participle shot fragments.
- `src/server/apiRouter.ts`
  - `POST /api/reconstruct-story` (manual/debug endpoint; applies the
    confirmation pass and returns its report).
  - `POST /api/generate-story-beats` (manual/debug endpoint; applies the same
    confirmation pass before planning).
  - `POST /api/verify-script` (deterministic audit/repair of a finished script).
  - `POST /api/critique-script` (optional LLM critic; not on the auto path).
  - `POST /api/repair-script` (optional in-place repair; not on the auto path).
- `package.json`
  - `verify:reconstruction`, `verify:beats`, `verify:grounding`,
    `verify:pipeline`, `verify:critic`, `verify:repair`, `verify:confirmation`,
    `verify:bible`, `verify:pacing`, `verify:benchmark`, `verify:routing` and
    `verify:capture` scripts; `benchmark:capture` runs the real-chapter CLI.

**Guarantees**

- The Auto-Generate button path is unchanged from the UI's point of view.
- Step 2 / Step 4 screens are untouched.
- A reconstruction failure never blocks narration.
- No new vision call: reconstruction is text over Stage-1 evidence.
- The writer prompt (system prompt + output contract) is unchanged; the bible
  travels inside the existing story-memory context block.

### Phase 2 (story beats) — shipped in this change set

- `buildStoryBeats()` ranks the verified timeline into beats before selection.
- Each beat has `panels`, `purpose`, `event`, `importance`, `mustInclude`,
  `cause` and `result`.
- `mustIncludePanels` are protected from the story-budget trim. Hard filters
  (promo, junk closeup, blank, duplicate) still win, so protection cannot
  resurrect a card or a body-part shot.
- The beat block is injected into the treatment prompt; the treatment must carry
  every must-include beat and may not invent an event outside the list.
- `POST /api/generate-story-beats` exposes the beat sheet.
- `ScriptGenerationResult.storyBeats` returns it to the client.
- `auditBeatCoverage()` checks the finished script: every must-include beat must
  have at least one narrated panel. A missing beat becomes a `scriptWarnings`
  entry (shown in Step 4) instead of failing silently. Exposed as
  `ScriptGenerationResult.beatCoverage`.
- Uncertainty guard: a beat whose underlying events carry only `inferred` or
  `unknown` claims records that evidence, cannot be must-include, and has its
  importance capped (6 for inferred, 4 for unknown). The beat block tells the
  treatment to narrate it as a possibility, never as a confirmed fact.

Phase 2 storytelling closure (shipped after the beat/bible change set):

- **Stage-1 narration removed.** The vision pass now uses
  `VISION_EXTRACTION_SYSTEM_PROMPT` and returns evidence only. The deleted line
  is replaced by a deterministic fallback: a complete legend/caption OCR line
  first, then dialogue/action evidence, then a concrete visible action when the
  frame names an actor. Pure scenery stays silent.
- **Aspect became a warning.** Wide frames are kept as panels, flow into
  reconstruction and beats, and reach the renderer (which cover-crops). Very tall
  webtoon panels are never rejected. Hard cards, blanks and anti-scraper frames
  still win.
- **Per-sentence panel refs.** The writer returns
  `{"sentences":[{"text":"...","panels":[...]}]}` (legacy `text` is still
  accepted). `distributeParagraph()` keeps the refs on each panel and caps a
  ref at the panel where the sentence is voiced; `verifyScript()` scopes each
  sentence to its own refs and falls back to the scene/beat span when a sentence
  has none or was rewritten.
- **Printed setup pages open the chapter.** A legend / time-skip / world-setup
  box ("decades ago the world suddenly underwent...", "malicious ghosts invaded
  the world...") is recognised by the shared `printedSetup` detector as
  exposition, voiced by the deterministic Stage-1 fallback, protected from the
  length budget and the endpoint card guard, and the opening pass refuses to put
  a named lead on a page that has nobody on it. The hook rewrite runs first but
  the final opening line is replaced by the printed setup, so the chapter opens
  on its own narrator instead of an invented lead.
- **Page text is applied before the panel read.** `pageTextByPanel` used to be
  built after `storyPanels` (the snapshot consumed by reconstruction, beats, the
  character bible and the story editor), so a caption above the first frame
  never reached the editor: it saw an empty OCR, invented a lead and the hook
  pass rewrote the opening. The map, `printedOcrFor()` and the opening caption
  are now built first; `storyPanels`, the editor's panel read and crop OCR all
  use the page-level line. The opening setup fallback is limited to the first
  two panels, so a mid-chapter "decades ago" flashback cannot replace the real
  opening.
- **Silent panels with printed text are voiced from the page.** The writer
  narrates the story rather than every bubble, so a panel whose whole content is
  its printed line used to stay silent even though the page read still carried
  it. The printed-text pass walks the silent panels in timeline order, cleans
  the page line (`cleanPrintedNarration()`), skips a line the writer already
  covered (`repeatsNarration()`), stops at the runtime target, and marks the
  panel so the later caption/transcript gates do not erase the page's own words.
  This is how the awakening ceremony, the class result and the system message
  now speak on frames the writer held.
- **The browser keeps server-voiced lines.** The client ran every returned line
  through `sanitizeRecapNarration` and stored whatever came back — including an
  empty string. Several clean page lines ("Awakening successful, class
  Necromancer.", "Awaken classes, master.") were therefore voiced on the server
  and silenced in the browser. The client now mirrors the server's rule: when
  the sanitizer returns empty or fewer than eight characters, the server's line
  stands.
- **The opening caption is forced on both sides.** The hook/setup pass lived in
  the legacy batched-writer branch, which the treatment editor path skips, so a
  chapter opening on "DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE
  TRANSFORMATION" could open on a derived lead line instead. An unconditional
  opening guard now reads the first kept panel's page text (or its crop OCR or
  the chapter setup fallback), and the first scene in the browser is checked
  against its page map as well: a printed setup on the opening frame always
  becomes the first narrated line. The `Page text:` log also prints its first
  entries so an index mismatch is visible immediately.
- **A promo strip no longer steals the opening caption.** Page 001 opened with
  a site-banner slice (panel 0) that the client pruning step removes. The page
  map was built with that strip as the page's "first panel", so the caption
  above the first story frame (panel 1) was never attached to a panel and
  stayed an orphan: the page map's first-entry log showed `#3` as the earliest
  text, not `#0`. The page-map builder now skips leading promo-only panels before
  choosing where a top caption belongs. The client also detects a map whose
  printed setup is still stranded in its orphan lines and refreshes it (the
  server re-read hits the OCR cache), and `buildPageTextPayload()` /
  `setupTextFromOrphanLines()` hand the stranded setup only to the first
  scripted scene on that page, so the opening caption reaches the writer even
  before the map is rebuilt.
- **A partial write never collapses coverage, and never becomes captioning.**
  The treatment/beat writer is allowed to hold a frame silent, but the write
  failed when it voiced fewer than half the kept panels, or when fewer than 70%
  of the lines it did write were clean beats (a full-length write that captioned
  every frame). The old rescue restored the Stage-1 grounded line for every
  unvoiced panel, which kept coverage but turned the recap back into per-panel
  captions ("Flying monster horde.", "Energy erupting.", OCR junk). Now
  `rescueNarrationWithBeats()` restores only the chapter's own printed setup,
  then narrates the **verified reconstruction timeline**: each confirmed event
  gets one clean line on its first kept panel and the rest of its span holds the
  image silent. The planned beats are only a fallback when the reconstruction is
  missing; a beat groups a dozen panels and several events, and on a real
  107-scene chapter the plan produced just five sentences for the whole video.
  `beatEventToNarration()` turns "the lead discovers…" into a real sentence
  (lead replaced by the resolved name/pronoun, capitalized, punctuated) and
  rejects a caption-shaped result. Unconfirmed events and inferred/unknown beats
  are skipped. When the timeline is denser than 40 developments, the strongest
  spans (confidence + length) are kept in timeline order; the tail is never cut.
  The rescue runs after **both** writers (the treatment/beat editor and the
  legacy batched writer) and treatment-authored prose is not exempt. The
  timeline keeps every frame as a visual hold, so a 91-panel chapter stays a
  91-frame timeline instead of ten scenes — without 84 captions.
  `verify_script_rules.ts` pins the rescue behaviour for both sources.
- **A coarse timeline is filled, not left silent.** The complaint that started
  this work was a Step 4 timeline of 104 scenes where **84 frames showed "No
  narration"**: the verified-timeline rescue on its own narrates only the
  chapter's confirmed events (12–19 across a real 105–108-scene chapter), so the
  video played as an almost-silent slideshow. The rescue therefore raises the
  target to **`TARGET_LINES` (40) narrated panels** and fills from three trusted
  sources, in this order: the verified event line on its span's anchor, the
  **writer's own clean lines kept in place inside an event span**, and the
  displaced clean lines restored in timeline order. A kept line must have been
  rewritten (a verbatim Stage-1 echo is still a caption), must pass
  `isCleanRecapLine()`, and must sit at least two frames from the anchor so it
  does not retell the same moment. Nothing is invented: every line already
  existed and already passed the clean-line gate, and the repeat guard still
  removes a near-duplicate. The floor counts events, setup cards, kept lines and
  restored lines — not writer captions that the later gates would silence.
  Measured on the live chapter: **20 → 41 → 50 voiced frames** out of 104 → 108
  scenes, at 9:31 runtime, with the writer warning reporting 105/108 voiced and
  54 clean. Pacing stays report-only; no line is cut, padded or rewritten to hit
  a clock.
- **The printed setup is collected from the panel's OCR.** The script path keeps
  OCR on `found.ocrText`, not on the candidate, so the rescue's own OCR read was
  empty and only one card survived. The caller now builds `setupByPanel` and the
  rescue prefers it; the setup is excluded from event spans so a card neither
  clears its neighbours nor loses its own line. A card also no longer counts as
  a "clean line" when judging the write — that masked a caption-heavy write.
- **A failed write's unrewritten Stage-1 lines are captions, not narration.**
  When the batched rewrite returns nothing, the studio keeps the grounded vision
  lines ("Fang Zhou is releasing energy.", "Lu Renjia is screaming."). They pass
  every caption heuristic, so they filled the timeline outside the development
  spans. The rescue now compares each remaining line with the panel's grounded
  Stage-1 line and holds it silent when it was never rewritten. A rescued line is
  recorded in `narratedPanels`, so the later pass filter and the final safety net
  do not re-apply the caption gate to a verified event whose subject happens to
  be a crowd or the world.
- **Fragment shapes that slipped through the caption gates are now caught.** Real
  survivors from live runs had no subject-verb core. `isBrokenNarration()` now
  rejects a determiner-led noun phrase with a trailing participle ("A legendary
  crown handing Zhou a lifeline no one else offers."), a conjunction joined to a
  bare noun phrase or a bare verb ("And red spiky shoulder pads, looking exactly
  like a bad decision made visible.", "And drives a spiked staff into his face."),
  an adverb followed straight by a bare verb ("Then decides the numbers do not
  matter."), an adverb plus a dangling participle ("Clearly amused that…"), a
  transcribed scream ("…screaming aaaah?."), and a short trailing place phrase
  ("And humanity entered the Mythical Era. Down in a ruined city."). A conjunction
  or adverb that does introduce a real clause ("But Fang Zhou refuses to kneel.",
  "Then the jaw splits in a grin…") is still kept. `repairInterjectionNoise()`
  drops a scream/grunt and restores the terminal mark, so a line with one stray
  interjection is repaired rather than silenced.
- **The second live run's caption shapes each got their own test.** The retained
  clean lines still contained absolute phrases and dangling clauses that the
  finite-verb heuristic cannot see, because an "-ed" adjective ("tattered") or a
  relative-clause verb looks finite. Added and pinned in `verify_script_rules.ts`:
  a possessive/determiner + noun + state participle ("Their hearts set on.",
  "Its sharp teeth bared as the dark ranks wait for a sign."), a bare plural
  subject + adjective ("Eyes shut tight."), a capitalised noun + participle
  ("Power rolling off him like a storm trapped in a school uniform."), a
  preposition followed by "and" (a dropped word: "with a shriek of and his head
  snaps back"), a conjunction plus a short noun phrase ("And a tattered cape."),
  a partitive subject plus a participle ("One of them cutting off mid-sentence."),
  a scenery noun phrase joined by "while/as" with no main clause ("Rocky landscape
  while a skeletal figure faces a monster in the dark."), an adverb followed by a
  gaze verb with no subject ("Then stares with a furrowed brow."), a sentence that
  trails off into a name-only subordinate clause ("…while Fang Zhou."), and a
  name missing its possessive before a possessed noun ("Fang Zhou magical energy
  swirls…", but "Green energy swirls…" is kept). A clause that has a subject and
  a verb is never matched by these shapes.
- **A verbless state clause hung on "while/as" is a caption too.** The third live
  run still voiced the artwork in the shape "subject + state adjective + while/as
  clause" ("His dark coat and turtleneck visible while he focuses on a skeletal
  figure.", "The green energy lines still visible around his body as he closes the
  distance.") and "state adjective + and + noun + participle" ("The blonde man's
  white shirt torn and blood splattering from his head as green energy lines
  swirl around a clenched."). The subject never gets a predicate, so the sentence
  only describes the frame. Both shapes are now rejected. A verb that takes an
  object complement is excluded, so "He keeps his eyes open as the crowd watches."
  and "The crowd remains visible as he leaves." still pass.
- **A repair is judged by the same law as the writer.** The last gate now re-runs
  the name audit on every post-repair line and drops a bracketed alias. One live
  run shipped "for freshman students like Tang Zhou" (invented in a grounding
  repair, after the audit had already passed), "The blond figure (the blonde
  student) is knocked out in a single punch." and a truncated relative clause
  ("…in a massive impact that leaves."). `repairParentheticalAlias()` removes the
  bracket, the audit maps the invented name back to the lead, and
  `isBrokenNarration()` now rejects a line that opens on a bare third-person verb
  ("Stands firm while the blond figure crashes into the grass.") and a relative
  clause that ends on a transitive verb with no object. Analysis voice
  ("An exposition introduces the invasion…", "A montage establishes…") is now
  detected and held silent even when the line also reads as printed setup, which
  previously exempted it from every rewrite gate.
- **Three more caption shapes from the fourth live run.** A conjunction plus an
  auxiliary has no subject ("And is thrown back."), a subject held in a state by
  an adverb and a participle has no finite verb ("Fang Zhou still standing
  upright, arms at sides."), and a body part named between the subject and a bare
  participle is an absolute phrase ("Skeletal Avatar head turned to the side.").
  All three are rejected; "Fang Zhou is still standing upright." and "Fang Zhou
  turned away from the crowd." still pass. Replayed over the run's own 27 lines,
  the final gate silences exactly those three and nothing else.
- **Six more shapes from the seventh live run.** A splice where the writer
  capitalised a pronoun mid-sentence ("…as the system declares He grips a black
  spiky object."), a possessive absolute hung on "as" ("His eyes turning red as
  the power locks."), a naming phrase in place of the predicate ("The skeleton
  avatar his strongest summon as it looms behind him."), a lettered status row
  ("And the words advance in rank increase strength!"), a relative clause
  stranded on a particle ("…what he woke up.") and a critic's verdict
  ("either genius or a grave mistake") are all rejected. The name audit also
  read two skills as invented people and replaced both with the lead, shipping
  "with Fang Zhou skill and zero Fang Zhou"; power-system vocabulary (armament,
  soul, power, aura, domain, blade…) now marks a run as the story's own, not a
  cast member. The client fallback that voices a kept-but-unscripted panel's
  OCR can no longer read a one-word bubble ("Yes!") onto the track. Replayed
  over the run's 37 lines: seven silenced, 30 voiced.
- **Five shapes from the sixth live run.** A printed quest line can carry enough
  world words to pass as a setup caption ("Fight against malicious ghosts and
  monsters on blue star, carving out a living space for humanity."), so a bare
  imperative opener from the game-system vocabulary is now an instruction, not
  narration, and the setup exemption no longer voices it. A possessive plus an
  "-ing" participle closed by a place phrase is a verbless caption ("Its green
  hand crackling with power."), an adjective hung on an infinitive has no main
  clause ("Ready to prove that looks do not excuse power."), fate framing
  ("his future destiny waits") and a meta "transition" sentence are analysis
  voice. The run also voiced its own setup twice, two frames apart, so a line
  whose content words repeat an earlier line within eight scenes is held silent.
  Replayed over the run's 43 lines: five silenced, one deduped, 37 voiced.
- **A two-sentence line is judged sentence by sentence.** The gate only read the
  first sentence, so a clipped caption rode along in the second half of a good
  line ("The figure is blown backward through the air with a shocked face.
  Catching an arm with a bare hand upright torso."). Each sentence is now tested
  on its own and a broken one is dropped, so the good half is still narrated.
  A "while/as" clause that ends on a creature noun is a truncation ("…as a horde
  of skeletal warriors."), and a vague "unfolding situation" line is analysis
  voice. Replayed over the fifth run's 36 lines: two silenced, two trimmed, the
  other 32 untouched.
- **A plural role noun is not a fabricated person.** The audit compared a
  capitalised word against a list of singular common nouns ("student", "guard"),
  so an ordinary sentence opener — "Students discuss his awakening" — counted as a
  repeated unknown name and was rewritten to the lead, which shipped
  "Fang Zhou discuss Fang Zhou's upcoming awakening" and "Fang Zhou gather around
  a knocked-out figure". `isCommonWord()` now accepts the plural of any listed
  noun (and its "-es" form), and the sweep, the repeated-unknown finder and the
  name-replacement guards all use it.
- **A reconstruction event is judged as narration, not as a caption.** The event
  narrator used to accept any event that was not a staging line, which let a
  costume inventory ("the avatar confirms itself — a cracked skull with blue flame
  eyes, dark armor, red spiky pauldrons") and a frame description ("the lead
  stands in a green-lit space with energy around his chest") become voiced
  events. It now rejects an em-dash appositive, and rejects `isDescriptiveLine()`
  unless the line names an aggregate subject (crowd, students, world, monsters):
  those read as scenery to the broad caption test even when something happens
  ("the crowd turns on him").
- **Class and rank vocabulary is not a fabricated cast member.** The name audit
  was rewriting "class as Necromancer" to "class as Fang Zhou" and "Apprentice-Low
  Tier" to "an Fang Zhou Tier". `SETTING_OR_ROLE_WORDS` now includes class names
  and rank parts, and a hyphenated label is checked part by part.
- **Appearance labels, generic nouns and card capitals never become names.** In
  the second live run the words "Blonde" and "Bearded" were counted as repeated
  unknown names and replaced with the lead, so a green-haired student was renamed
  "Fang Zhou". `COMMON_WORDS` now includes colour and appearance words (blond,
  green, bearded, masked, hooded…) and the generic person nouns that follow them
  (man, woman, boy, girl, student…), so a visual label is never a cast name. A
  card name printed in capitals ("FANG ZHOU", "XIAOCHAN") is voiced in sentence
  case by both the audit and the name cadence, and when a failed replacement
  leaves the lead as both subjects ("Fang Zhou and Fang Zhou"), the audit keeps
  one name and uses "another student" / "another figure" for the peer.
- **An all-caps bubble is not an event line.** `beatEventToNarration()` now
  rejects a shouted transcript, so a lettered speech bubble
  ("THAT'S RIGHT, EVEN AS A NECROMANCER, …") cannot be spoken as narration even
  when the reconstruction planner reports it as an event.
- **The final safety net runs on rescued lines too.** A rescued line is exempt
  from the subject-based caption test (so "the crowd turns on him" is not read as
  scenery), but it is never exempt from the grammar test: a broken line, a
  one-word fragment or a shouted transcript is held silent however it reached the
  timeline. This caught "Showing a servant that can strengthen itself…" and
  "Clearly amused that the dark thing answers his call…" in live runs.
- **Gap filling counts only the lines the rescue trusts.** The floor used to count
  every voiced panel, including writer captions that the later gates would hold
  silent, so it reported a full timeline and added nothing. It now counts the
  events, the printed setup it restored, the kept writer beats and the restored
  gap lines, and fills until `TARGET_LINES` (40) panels are narrated.
- **The printed setup survives the shout gate.** World-setup cards are lettered
  in capitals, so `isShoutedTranscript()` classified the page's own narrator as
  a raw speech bubble and the final safety net silenced it. A printed setup line
  is now exempt from the shout/description gate, voiced in its cleaned sentence
  case (`printedSetupText`), counted as a clean line by the rescue's quality
  gate, and never stripped by the pre-scene filter. This is what keeps
  "decades ago the world suddenly underwent…" on the voice track.
- **A broken clause is held silent, not voiced.** `isBrokenNarration()` rejects
  a line that is not a sentence or is a sentence cut off from its paragraph:
  gerund/participle openers ("Holding a staff.", "Flying monster horde."),
  preposition/subordinator fragments ("Of a martyr with…", "As Zhou extends his
  hand…"), conjunction-plus-bare-verb ("And wonder what class…"), name-plus-
  participle ("Lu Renjia lying…"), lines with no finite verb ("A long staff
  ready to strike."), and unquoted dialogue glued into the sentence. It runs in
  the description-rewrite filter, the pre-scene filter, and the final per-scene
  safety net. Description-only scenes are now kept as silent frames instead of
  being dropped, so a held frame replaces a broken caption.
- **Staging is not a sentence.** A subject plus "is" plus a bare gerund
  ("Fang Zhou is walking forward.", "Lu Renjia is shouting with laughter.") is a
  frame description with a name on it. `isThinGerundSentence()` sends it to the
  rewrite pass and the final safety net, and the action fallback refuses a thin
  gerund, so a pose/motion read cannot be voiced as narration.
- **Must-include means anchors, not every frame.** A must-include beat
  contributes its first and last panel to the protection set, and restoration is
  capped at 5% above the runtime target. Tagging the whole beat span (118 of 120
  panels in the real capture) made the budget, junk-closeup and duplicate passes
  no-ops.
- **Evidence must not become narration.** `looksLikePanelDescription()` now also
  rejects wide establishing captions ("... as the student crowd gathers on the
  athletic field"), ambient `As ...` clauses, bare prepositional fragments and
  dangling `while a … man` tails. The deterministic Stage-1 fallback and the
  final per-scene safety net both run this gate, so a provider failure holds the
  frame instead of voicing the artwork.
- **Caption misreads are repaired, not voiced.** `repairCaptionMisread()` drops
  an inferred name ("a name beginning with Lu" → "a name") and restores the
  page's own object when the writer turns "a living space for humanity" into
  "living space on Fang Zhou". It only edits against the panel's printed text.

### Phase 2 (character bible) — shipped in this change set

- `buildCharacterBible()` reads every extracted panel plus the verified timeline
  and produces a per-person dossier: aliases, appearance, abilities, goals,
  relationships, and chapter state (condition, location, last action).
- Facts are provenance-tagged. Only stated text, observed evidence or a claim
  that names the person can create one; `inferred` stays a hypothesis and an
  unconfirmed `unknown` claim is labelled "do not state as fact".
- Attribution is conservative: a line that names nobody is only attributed to a
  single-person panel, and a crowd/group/caption label never becomes a person.
- `series` keeps durable facts (including people absent from this chapter) and
  drops state; `chapter` keeps this chapter's reading. The next chapter's
  treatment receives the carried series block, and the writer receives the
  current chapter block through the existing story-memory context.
- `ScriptGenerationResult.characterBible` and `coverage.characterBible` expose
  the result; the pipeline logs the counts.

### Phase 3 (grounding) — shipped in this change set

- `verifyScript()` splits the finished narration into sentences and matches each
  one against the reconstructed timeline.
- Temporal leakage: a sentence whose best evidence begins clearly after the
  panel being narrated is flagged `early`. With `repairTemporal` the sentence is
  removed so the recap does not spoil a later event. Report-only by default.
- Inference as fact: a sentence that matches a claim tagged `inferred` /
  `unknown` and asserts it without a hedge is flagged.
- Unsupported number: a digit string absent from the panel evidence and the
  reconstruction is flagged.
- Runs automatically inside `/generate-storyboard-script` after the last
  punctuation pass. Non-fatal: a verifier exception never blocks the script.
- `POST /api/verify-script` exposes the same check for a stored script.
- `ScriptGenerationResult.verification` returns sentence verdicts and counts.
- The report also carries a `groundingScore` (0-100) from the sentences that are
  still in the final narration: repaired sentences are removed and do not count
  against the shipped script; a script with no sentences scores 100. `total`,
  `kept` and `supported` make the number auditable. It is logged as
  `[RecapScript] Grounding: N% grounded (supported/kept ...)` and can be used as a
  benchmark metric.
- `verificationWarnings()` turns surviving flags into Step 4 warning entries
  (summary + capped examples) using the existing warnings list, so the operator
  can see which sentences need attention without a layout change.
- Scenes carry optional `panelRefs` derived from the beat span. The writer also
  supplies per-sentence `sentenceRefs`, which the verifier prefers for the
  sentence they describe; a sentence with no ref (or one changed by cleanup or
  repair) falls back to the scene/beat span. A per-sentence ref is capped at the
  panel where the sentence is voiced. The verifier uses the last applicable ref
  as the temporal frontier, so a sentence that summarizes its own beat is not
  flagged while a later beat still is. Number evidence is scoped to
  reconstruction units at or before that frontier, so a number that only appears
  in a later event cannot vouch for the same number now. Without a beat plan the
  scene's own panel and the legacy all-evidence window are kept, so nothing
  changes for callers that do not pass refs.

Unknown-claim confirmation (default path):

- `confirmUnknownClaims()` runs after reconstruction and before beats. For every
  `unknown` claim it checks the observed/stated panel evidence:
  - strong token overlap → the claim is promoted to `observed` or `stated`;
  - no overlap → the claim and its event are marked `UNCONFIRMED`.
- It never invents, removes or rewrites a claim. An unconfirmed event is labelled
  in the reconstruction block and the beat block, cannot be must-include, has its
  importance capped at 2, and is explicitly marked "do not narrate as a fact".
- Deterministic and text-only, so it is on the default path; a claim with no
  panel evidence is left unresolved rather than falsely accused.
- `ScriptGenerationResult.claimConfirmation` returns `{ checked, confirmed,
  unconfirmed }` and the counts are logged.

Optional critic (off by default):

- `critiqueScript()` asks a model to read the finished script against the
  timeline and report contradictions, invented claims and ordering problems.
- It is **not** on the auto path by default: it costs a provider call, so the
  default pipeline keeps only the deterministic verifier. Set
  `ENABLE_SCRIPT_CRITIC=1` to run it after the deterministic pass; the result is
  returned as `ScriptGenerationResult.critique` and its findings become warnings.
- `POST /api/critique-script` exposes it; `renderCritiqueWarnings()` turns
  findings into severity-ordered, capped warnings.
- Findings must quote a sentence that is actually in the named scene, so a
  paraphrasing model cannot invent a location.

In-place repair (off by default):

- `rewriteFlaggedSentences()` asks a model to repair each flagged sentence
  minimally: a temporal leak is rewritten to the current panel's knowledge, an
  inference is hedged, an unsupported number is dropped.
- It is **not** on the auto path by default. Set `ENABLE_SCRIPT_REWRITE=1` to run
  a report-only audit, rewrite the flagged sentences, re-verify, and then remove
  any temporal leak the rewrite could not fix. The result is
  `ScriptGenerationResult.repair` and the final report is
  `ScriptGenerationResult.verification`.
- Proposals are validated before they are applied: the panel must exist, the
  "original" must be a real flagged sentence, the rewrite cannot be empty,
  unchanged, a wholesale replacement, or introduce a number that is not in the
  sentence, scene evidence or timeline. Re-verification is the final judge, so a
  rewrite that still leaks is removed by the deterministic safety net.
- `POST /api/repair-script` exposes the same pass for a stored script.

Phase 3 verification now consumes the writer's per-sentence `panelRefs` (shipped
with Phase 2). Scene-level refs remain the fallback, so a stored/legacy script is
verified exactly as before.

### Phase 4 (quality) — pacing audit + benchmark engine + real capture + model split shipped in this change set

- `auditPacing()` compares the finished narration with the requested chapter
  runtime. It reports `speechSeconds` (words at the requested pace),
  `projectedSeconds` (sum of the final per-scene estimates), the signed drift and
  a `status` of `on-target`, `short` or `long`. Drift inside 10% is on-target.
- Each scene's `estimatedSeconds` is recomputed from the final narration after
  grounding, so a sentence removed by the safety net no longer inflates the clock.
- Sentence rhythm is measured on the same pass: short/long line counts, the most
  common opening words, and the longest run of consecutive sentences that open
  with the same word. Lines past the writer's 20-word hard cap warn.
- Findings become capped Step 4 warnings (one runtime line, then rhythm/length)
  and are returned as `ScriptGenerationResult.pacing`. Logged as
  `[RecapScript] Pacing: <status> — projected ... vs target ...`.
- `scoreScript()` turns the same finished artifacts into eight 0-100 benchmark
  dimensions: visual grounding, chronology, character references, dialogue
  coverage, story context, naturalness, repetition and budget coverage. Each
  score carries a short detail string, so a number is never unexplained.
- The benchmark runs automatically after pacing and returns
  `ScriptGenerationResult.benchmark`. It logs
  `[RecapScript] Benchmark: N/100 (grade) — weakest: ...`; an overall below 70
  adds one Step 4 warning naming the two weakest dimensions.
- `aggregateBenchmarks()` averages a set of chapter reports into one
  five-chapter view: mean dimension scores, weakest/strongest dimension and a
  per-genre breakdown. `verify_script_benchmark.ts` runs the engine over action,
  romance, fantasy, comedy and dialogue-drama fixtures plus a deliberately broken
  chapter.
- Everything is report-only: no line is cut, padded or rewritten. A runtime
  mismatch or a weak dimension is an operator decision, not a reason to sacrifice
  story to hit a clock or a score.
- `routeModels()` splits the text passes by stage without touching the writer
  contract: reconstruction, beats, treatment and the critic use the
  reasoning-first planner list; narration and repair keep the script list.
  Vision already had its own endpoint and is unchanged.
- The split is configuration, not hardcoding. For each provider
  (`gemini`, `nvidia`, `openrouter`) the resolution order is
  `RECAP_<PROVIDER>_MODELS_<STAGE>` → `RECAP_<PROVIDER>_MODELS` → the stage
  default. Example: `RECAP_GEMINI_MODELS_CRITIC=gemini-2.5-flash`.
- The provider chain, key rotation and failover are unchanged. Each stage is
  logged once as `[LLMChatFn] Stage route: <stage> -> openrouter:<first>,
  gemini:<first>, nvidia:<first>`.
- `capture_real_benchmark.ts` scores saved editor output, not synthetic fixtures:
  `--chapter=` is repeatable, each chapter is scored with `scoreScript()`, and
  the run is aggregated with `aggregateBenchmarks()`. It re-runs `verifyScript()`
  and the character-reference audit over the captured narration, and writes
  `scratch/benchmark-capture.json`.
- A real capture of the available Bad Business chapter (two saved editor runs)
  scores **92/100 (A)**. Visual grounding is the weakest dimension at **61-64**
  because the saved narration is pre-doctor; the other checked dimensions are
  strong (coverage 88 against a 9-minute target, everything else 100). This is a
  real finding, not a fixture: the visual dimension is where the finished script
  still needs deterministic rewrite/grounding.
- The capture is one chapter, not five genres. The harness accepts any number of
  `--chapter` files, so the five-chapter aggregate can be produced as soon as
  five source chapters exist; the per-genre breakdown is already wired.
- Automatic hold rebalancing to force an exact runtime remains open by decision:
  it would add silence to hit a clock, which the report-only contract forbids.

### Page-text capture — stale-map pruning + top-of-page setup shipped in this change set

- Page text is keyed by source URL, but a re-imported project kept every map it
  had ever read. The script therefore narrated a *different chapter's* dialogue
  (the old maps' OCR read `...DEMIA.`) while the current chapter's opening
  caption was never read. `ensurePageTextMaps()` now checks the current scene
  page URLs (and a 24 h age) before reusing a read; `mergePageTextMaps()` takes
  `keepUrls` and drops maps for pages this chapter no longer has. The Character
  Sheet's manual read prunes the same way.
- A chapter can open with a printed legend above the first crop (`DECADES AGO /
  THE WORLD SUDDENLY UNDERWENT / A STRANGE TRANSFORMATION`). It sat outside
  every slice, so it lived only in `orphanText` and the script never voiced it.
  `buildPageTextMap()` now joins the contiguous orphan block above the first
  panel; when the joined text passes `isPrintedSetupLine`, the block is assigned
  to that panel. The setup restoration then voices the chapter's own opening
  caption on scene 1 instead of leaving it silent. Promo/credits blocks and
  distant title lines are never glued onto the caption.
- **Promo rows never reach the panel text.** `PROMO_RE` now covers merger
  announcements, scan groups, `QIMANHWA`, `BIC NEWS`, `JOINED FORCES` and
  chapter-drop banners; `isPromoLine()` filters those rows from `panelText`, the
  setup attachment, gap/neighbour context and orphan text in `buildPageTextMap()`.
  The printed-OCR helper (`printedOcrFor`) and `chapterSetupLine()` return only
  the cleaned caption, and `chapterSetupLine()` skips promo-only leading panels.
- **Maps key panels by the chapter-wide unique `sourceIndex`.** The slicer's
  `panelIndex` is a batch position and can repeat on a page; two scenes then
  shared one map entry and both read the first frame's text. Page-text requests
  now carry `keyScheme: 'sourceIndex'` and number panels by `sourceIndex`;
  `buildPageTextMap()` echoes `keyScheme`; the `/page-text-map` route forwards
  it. The client (`scenePageTextKey()`, `buildPageTextPayload()`, `App.tsx`
  opening guard) and `textLedger.ts` read the scheme recorded on the map, so a
  legacy `panelIndex` map still answers legacy lookups, while
  `pageTextMapsNeedRefresh()` forces a cache-hit re-read when only legacy maps
  exist. In the browser, the first-scene opening guard falls back to the scene's
  crop OCR if the page map is stale or mismatch-keyed.
- Covered by `verify_page_text.ts` (61 checks: caption attachment, promo
  filtering inside the first crop, promo-banner rejection, caption extraction
  from a promo-prefixed blob and OCR debris, stale-map detection, expired read,
  merge pruning, sourceIndex keying / payload separation and legacy refresh).

### Narration quality pass, narrowed safety net, pause/resume fetch — shipped in this change set

- **Narration quality pass (`3d3`)** lives in `src/server/narrationQuality.ts`
  and runs after the printed-text pass and before the `3e` name audit.
  `reviewNarrationQuality()` is deterministic and scores narration quality alone
  (0-100), reporting coverage separately so quality and completeness are never
  mixed. It flags near-duplicate repetition (content-word Jaccard >= 0.5 within
  8 scenes), hard artwork descriptions, pose/expression captions, copied
  dialogue or shouted lettering, broken sentences, short fragments, analysis
  voice, instruction/quest lines, filler words and repeated sentence openings
  (articles/determiners are not an opening signature). The chapter's own printed
  setup and printed page lines are exempt from prose checks.
- `fillSilentNarration()` writes a grounded line for silent frames that carry
  evidence (default at most 24 lines, batches of 8) from the frame's own
  evidence and neighbour narration. It never fills printed panels, accepts an
  empty proposal as a deliberate hold, and rejects lines that invent a name or
  number, copy dialogue, describe the artwork, or restate a neighbour (including
  a short neighbour whose every content word is reused).
- `improveNarrationQuality()` sends only flagged lines (default at most 24,
  batches of 8) with the exact line, panel evidence and neighbour lines, then
  validates every proposal: same panel, unchanged meaning anchor, complete
  grammatical sentence, no new name/number, no copied dialogue, no hard image
  description. Rejected proposals leave the original line untouched. Both
  validators return a reason code; results expose `rejectionReasons` and the
  `[RecapScript] Narration quality: <before> -> <after>/100 (rewrote ...,
  rejected ... [reasons]; filled ... silent, rejected ... [reasons]; ...
  issue(s))` log prints the breakdown so rejects are diagnosable without a
  debugger, and Step 4 warnings are added when the pass changed lines.
- **Quality score is density-based, not a saturating weight sum.** `score =
  round(100 - 20 * penalty / voiced)` clamped 0–100 (100 when nothing is
  voiced; `penalty` uses high 6, medium 3, low 1). A long script no longer
  floors at 0 from two weak lines, while a short script still drops steeply.
- **Final safety net narrowed to hard failures only**: `isBrokenNarration`,
  `isShoutedTranscript`, `isNarrationFragment`, `isThinGerundSentence`,
  `isStagingLine`, `looksLikePanelDescription`, `detectAnalysisVoice`,
  `isInstructionLine`. Soft pose/emotion captions (`isDescriptiveLine`) are no
  longer a reason to mute a complete story beat; the quality pass flags and
  rewrites them. Before muting a multi-sentence line the net drops only the
  failing sentence and keeps the clean one. It logs
  `[RecapScript] Safety net: kept N line(s) by dropping a bad sentence, replaced
  N, held N silent.` Printed setup, printed page lines and rescued lines keep
  their existing exemptions.
- **`scriptDoctor.ts` false-positive fixes**: `isStagingLine` recognises a
  proper-name subject ("Fang Zhou catches the glowing blade") so one magic-effect
  word no longer marks a named action line as staging; `isBrokenNarration`
  accepts a participial opener that closes with a comma and a finite main clause
  ("Seeing the display of power, the students can hardly believe what they
  witness."); `ANIMATE_SUBJECT` recognises plural people ("students", "guards")
  so a reaction line is not misread as scenery.
- **Prompts strengthened** (`storyTreatment.ts` `WRITER_SYSTEM_PROMPT` and
  `PLAN_SYSTEM_PROMPT`, `storyEditor.ts` editor and writer prompts): dialogue
  converted to third-person narration, action chained as cause-and-effect with
  names, reactions explain why the moment matters, pacing varies by scene type
  (hook, world-building, character introduction, dialogue, emotion, action,
  power reveal, ending), no filler/overexplaining, and a final self-check
  checklist. The strongest rule is storytelling over image description; length
  is never inflated for its own sake.
- **Pause/resume client fetch (`src/utils/resilientFetch.ts`)**: wraps the long
  generation calls in `App.tsx` (storyboard vision, chapter analysis, OCR
  batches, character detection, script generation, page-text maps). Network
  errors, 408/429/5xx are retried with exponential backoff plus jitter, honouring
  `Retry-After`; other 4xx fail immediately. While `navigator.onLine === false`
  the wrapper pauses without calling fetch, listens for the `online` event with a
  400ms polling fallback, then resumes the same request. It emits
  `onStatus('offline'|'retrying'|'resumed')` so the UI status message reflects
  the pause and resume, and respects an optional abort signal.
- **Free-tier quota parks a model instead of hammering it**
  (`checkAndTripGemini`): a daily-quota 429 parks that model for the provider
  retry hint (`parseRetryDelayMs()` reads `retry in XhYmZs` / `retryDelay`),
  clamped 30 min–6 h with a 60 min default; other 429s park ≥60 s, 503 parks
  120 s and 404 parks 15 min. A parked model falls through the provider chain
  instead of burning the run on doomed calls.
- **A token-limited writer never leaves a cut-off clause on the voice track**
  (`completeSentencePrefix()` in `storyTreatment.ts`): when `extractParagraphItems()`
  salvages an unterminated JSON `"text"` string, it keeps only up to the last
  complete sentence and drops a cut-off word/clause (`...dismisses t`,
  `...with an intense`). Pinned in `verify_story_flow.ts`.
- Covered by `verify_narration_quality.ts` (24 checks),
  `verify_resilient_fetch.ts` (8 checks), `verify_page_text.ts` (61 checks) and
  `verify_printed_voice.ts` (21 checks).

### Story, identity and card-guard hardening - shipped in this change set

- **Cover/title cards are recognised in any script, without hurting interior
  panels.** `isNonLatinTitleText()` (in `scanlationCleaner.ts`) treats a short
  non-Latin line (for example a Korean cover title) as a title candidate, and
  context-aware `isCardLikeScene(scene, { position, chapterTitle, seriesTitle })`
  only drops it at the opening/closing position or when the scene carries an
  explicit cover signal. `chapterTitle` and `seriesTitle` are matched after
  stripping `Chapter N - ` prefixes and `| site` suffixes. `isTitleCardText()`
  stays English-only so untranslated interior lettering is never deleted, and a
  printed setup opening (`DECADES AGO...`) is never a card. `chapterTitle` is
  now sent from `App.tsx` and threaded through `/api/generate-storyboard-script`
  into `generateStoryboardRecapScript()`.
- **Fresh page-text maps survive the script commit.** `App.tsx`
  `scriptCommitted` previously spread the stale `project` snapshot, dropping the
  `pageTextMaps` / `pageTextGeneratedAt` Pass 0 had just produced.
  It now commits `scriptPageMaps` (or `projectRef.current`), keeps the
  timestamp, and computes `pageTextCoverageWarnings` from the same fresh maps.
- **The API layer no longer drops scenes.** The `/generate-storyboard-script`
  post-filter that removed empty-narration and adjacent-duplicate scenes is
  gone: it was deleting deliberate silent beat holds the server pipeline keeps
  on purpose. Per-sentence salvage, beat dedupe and silent holds are owned by
  `geminiService.ts` only.
- **Repeat guards share one near-duplicate definition.** Both the 4b
  cross-scene repeat guard and the 4g final-gate dedupe now call
  `findNearDuplicateNarration(text, previousLines, 5)` over the previous five
  scenes. A repeated line is dropped while its frame is kept; 4b appends
  `Scene N repeated scene M; the frame is kept, the duplicate line is dropped.`
  and 4g counts `postGateDeduped`.
- **Last gate (4g) judges every post-net sentence with the full reject set**:
  shouted transcript, broken narration, fragment, analysis voice, instruction,
  raw laughter, placeholder reference, vague narration and grammar issue. Good
  sentences in a mixed line are kept; fully rejected lines are silenced.
  Printed-setup exemption and per-sentence salvage are preserved.
- **Safety net hardened**: `hasRawLaughter`, `findPlaceholderReference`,
  `findVagueNarration` and `detectGrammarIssue` now reject or replace lines.
  Replacement lines are additionally compared against the previous five voiced
  lines (`safetyNetRecent`) so a replacement cannot restate a recent beat;
  voiced lines feed the window. Rescued and printed-voice lines keep their
  exemptions.
- **Character identity**: `sanitizeCharacterRegistry()` repairs legacy/corrupt
  registries (full/short-name overlap, no cross-person alias merges) on load;
  `castIdentity.ts` keeps distinct people distinct; `scriptDoctor.ts` flags
  placeholders (`the figure`, `the person`, `the one in ...`, `the protagonist`,
  `the lead`), vague wording and grammar errors; `characterReference.ts` audit
  flags placeholders, name mismatches and window-5 duplicates and carries
  `ocrText` / `evidence` fields. Narration quality review accepts
  `protagonistName` and `castNames` and exposes `character_placeholder`,
  `vague_wording`, `grammar` and advisory `name_consistency` flags.
- **Prompts hardened across every narration stage** (`geminiService.ts`
  `SCRIPT_SYSTEM_PROMPT` / `RECAP_WRITER_SYSTEM_PROMPT` /
  `VISION_EXTRACTION_SYSTEM_PROMPT` + batch vision, batched rewrite, window
  and consistency prompts; `storyTreatment.ts` treatment, compact, planner and
  writer prompts; `storyEditor.ts` editor and writer prompts;
  `continuityDirector.ts` director prompt; `narrationQuality.ts` quality and
  fill prompts): complete grammatical sentences (no fragments, dangling
  clauses, clipped captions or unexplained `Then/And/So/When` openers),
  identity lock against placeholders and merging/swapping people, no repeating
  a beat from the previous five scenes, visual accuracy (no invented actions,
  dialogue, emotion or relationships; camera transitions are not story
  events), natural consistent third-person voice (no raw laughter, subtitle or
  transcript fragments), printed setup voiced as the page's own narrator while
  scanlation promos never open, and a final consecutive-read review pass.
- Covered by `verify_script_rules.ts` (non-Latin title candidates, opening vs
  interior cover guards, explicit cover signal, chapter-title matching with
  prefix/site stripping, English-only `isTitleCardText`, printed setup stays
  voiced), `verify_narration_quality.ts` (31 checks) and the rest of the
  deterministic regression matrix; `npx tsc --noEmit` and `npx vite build` are
  clean.

---

## 5. Remaining phases

**Phase 2 (storytelling) — shipped**

1. Stage-1 output is evidence only; `narration` is gone, replaced by the
   deterministic legend/dialogue/action fallback.
2. Pruning runs after reconstruction and beat selection; the aspect gate is a
   warning, wide frames are kept, and must-include beats survive the soft
   filters and the runtime budget.
3. The writer emits `panelRefs` per sentence; distribution caps them at the
   voiced panel and verification scopes each sentence to its anchor.

**Phase 3 (hallucination control) — shipped**

Deterministic grounding, opt-in in-place repair, the unknown-claim
confirmation pass, beat-derived scene `panelRefs` and the writer's per-sentence
`panelRefs` are all in place. No Phase 3 item is deferred.

**Phase 4 — quality**

1. Runtime-aware pacing and sentence variety — **audit shipped**;
   automatic hold rebalancing remains open.
2. Benchmark five chapters (action, romance, fantasy, comedy, dialogue drama)
   with visual, chronological, character, dialogue, context, naturalness,
   repetition and coverage scores — **engine, fixtures and capture harness
   shipped**; one real chapter measured at 92/100 (A, visual weakest). Five
   distinct source chapters remain open.
3. Model split: vision model for understanding, reasoning model for
   reconstruction, language model for narration, vision/reasoning critic —
   **stage routing shipped**; the default split is reasoning-first planning vs
   the script list for narration, with per-stage environment overrides.

---

## 6. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Reconstruction adds latency | Runs once, text-only, windowed; non-fatal and skippable. |
| Reconstruction hallucinates a cause | Claims are provenance-tagged; treatment is told to treat `inferred` as a hypothesis, not a fact. |
| Reconstruction block is too large for treatment windows | Block is capped and de-duplicated; treatment reads it as prior knowledge, not panel evidence. |
| Provider rotation logs twice | Harmless duplicated `[LLMChatFn]` log line; same provider pool. |
| Stage-1 JSON grows | New fields are optional; parse tolerates missing fields. |
| Writer unchanged means a future-event bug can persist | Phase 2 removed the Stage-1 narration and added per-sentence refs; Phase 3 grounding removes a sentence that clearly narrates a later event. |
| Stage-1 removal could leave a scene silent on provider failure | A deterministic fallback voices a complete legend, dialogue/action evidence, or a concrete visible action when the frame names an actor; pure scenery stays deliberately silent. |
| Keeping wide frames floods the timeline with close-up bands | Aspect is a warning, not a deletion; the beat plan and runtime budget still rank them, and the renderer cover-crops. |
| A writer anchors a sentence to a later panel | `distributeParagraph()` caps every ref at the panel where the sentence is voiced, and the verifier enforces the cap again. |
| Sentence refs go stale after cleanup/repair | Refs are re-aligned to the surviving text; a sentence with no match falls back to the scene/beat span, so verification never crashes or silently trusts a missing anchor. |
| Retired provider IDs or a dead free slug waste the stage | Gemini defaults use the current 3.x flash IDs; the OpenRouter lists lead with the model that actually answers, and a dead slug is parked after one failure. |
| Optional critic adds cost or invents a problem | Off by default; findings must quote a sentence that is in the named scene; it only produces warnings, never edits. |
| Optional rewrite adds cost or invents content | Off by default; a proposal must quote a real flagged sentence, keep a thread to its scene, and introduce no unsupported number; the result is re-verified and any remaining leak is removed. |
| The bible turns a guess into a character fact | A fact needs stated text, observed evidence or a naming claim; inferred facts are labelled hypotheses and unconfirmed ones are labelled "do not state as fact". |
| The bible attributes a line to the wrong person | A line is attributed only to people it names, or to a single-person panel; shared/crowd panels create no fact. |
| A carried bible grows without bound or goes stale | Series memory dedupes by kind+text, caps facts per kind and characters, and drops chapter state on merge. |
| A rewrite is applied to the wrong occurrence | Rewrites are keyed by panel and exact sentence; the sentence is re-found in the current narration before applying. |
| Confirmation promotes a claim the panels do not really support | Promotion needs strong token overlap with observed/stated evidence; a miss is preserved as unconfirmed (conservative), never as a fact. |
| A real event is missed because the model worded it differently | An unconfirmed claim is labelled and capped, not deleted; the treatment can still mention it as an open question, and a later run with clearer evidence can confirm it. |
| Temporal repair empties a line | Repair only removes a sentence that clearly belongs to a later panel; the scene stays, possibly silent, and the warning says how many were removed. |
| Pacing warnings are noisy or the target is unrealistic | Warnings are capped (one runtime + three rhythm/length), drift inside 10% is silent, and nothing is cut or rewritten; the report exposes the numbers so the operator can change the target. |
| Benchmark scores look authoritative but are heuristics | Every dimension is computed from a named artifact, exposes its detail, and only reports; use it to compare chapters, not as a model-level judgment. |
| A stage route pins a stale or unavailable model | Routing only changes list order; the existing provider chain, key rotation and failover still run, and `RECAP_<PROVIDER>_MODELS[_<STAGE>]` overrides the list without a code change. |
| A split stage writes in a different voice | Routing changes which model answers, not the writer contract or the deterministic name/grounding doctors; the narration stage keeps the proven script list by default. |
| More chat builders duplicate provider state | Each stage keeps its own cooldown map, so a key parked by one stage may be retried by another; this costs an extra attempt, never a wrong line. |
| A real capture scores pre-doctor narration and looks worse than production | The CLI labels the input pre-doctor and the report shows the verifier; the visual score is a lower bound on the finished script, not the final pipeline number. |
| Editor beats are not the pipeline's story-beat plan | The capture maps segments to `StoryBeat` and treats missing segments as no plan; the report stays a comparison signal, not an authoritative plan audit. |
| The capture assumes a 9-minute target when none is recorded | `--target-minutes` (and the saved value in the output) makes the assumption explicit; coverage is a comparison against that request, not a hidden default. |
| Existing saved projects are stale | New behaviour appears after a fresh import/re-slice, as with earlier pipeline changes. |
| Narration quality rewrite invents a fact or name | Every proposal is validated against the original line, its panel evidence and neighbours; unknown numbers/names, copied dialogue and new captions are rejected and the original line stays. |
| Silent-panel fill pads the video or voices a printed panel | Fill never targets printed panels, is capped (default 20), accepts an empty proposal as a deliberate hold, and drops lines that repeat a neighbour or lack evidence. |
| Narrowed safety net lets a pose caption reach the voice track | Hard failures (broken, shouted, fragment, staging, panel description, analysis voice, instruction) still silence or replace; soft pose/expression lines are flagged high/medium and handed to the validated quality rewrite. |
| A generation request dies on a brief internet drop | `resilientFetch` pauses while offline and retries the same request on reconnect (or backoff for transient 5xx/429), with UI status and abort support. |
| More model calls raise free-tier quota pressure | Quality/fill calls are bounded (24 rewrites / 24 fills per chapter) and non-fatal: a quota error, bad JSON or timeout leaves the script unchanged; a daily-quota 429 parks that model (30 min–6 h per retry hint) and the provider chain falls through. |
| A scanlation promo/merger banner becomes the opening caption | `printedSetup.ts` rejects promo banners (`PROMO_JUNK_RE`) and extracts only the anchored caption tail from a promo-prefixed blob; page-map rows classified promo are filtered from panel/gap/orphan text; the client opening guard falls back to crop OCR when the map is stale. |
| Two crops on one page share a map entry | Requests number panels by the unique `sourceIndex` with `keyScheme: 'sourceIndex'`; legacy maps are auto-refreshed and still readable by legacy lookups; payload, opening guard and text ledger read the scheme recorded on the map. |
| A token-limited writer leaves a cut-off clause in the script | `completeSentencePrefix()` salvages only complete sentences from an unterminated `"text"` tail; incomplete tails are dropped instead of being punctuated. |
| A non-Latin cover title slips into the recap, or untranslated interior lettering gets deleted | `isNonLatinTitleText()` plus context-aware `isCardLikeScene()` only treats a non-Latin line as a card at the opening/closing position or with an explicit cover signal; `isTitleCardText()` stays English-only and printed setup openings never count as cards. |
| Stale page-text maps drop out of the saved script or warnings | `App.tsx` `scriptCommitted` commits the fresh `scriptPageMaps` (or the ref fallback), keeps the timestamp, and builds coverage warnings from the same maps. |
| Deliberate silent beat holds vanish before the client sees them | The `/generate-storyboard-script` scene-dropping post-filter is removed; salvage, dedupe and holds live only in `geminiService.ts`. |
| The same beat is restated two to five scenes later | 4b and 4g share `findNearDuplicateNarration(..., 5)`; the repeat is dropped with a warning while its frame and all `panelRefs` stay intact. |
| A placeholder, vague phrase, raw laughter or grammar break survives the final gate or a safety-net replacement | 4g and the safety net apply the extended checks per sentence; replacements are also compared against the previous five voiced lines via `safetyNetRecent`; good sentences in a mixed line are kept. |
| Characters get swapped, merged or renamed across scenes | `sanitizeCharacterRegistry()` repairs carried registries without cross-person alias merges, `castIdentity.ts` keeps distinct people apart, the reference audit and narration quality flag placeholders / name mismatches / window-5 duplicates, and every prompt carries the identity lock plus a consecutive-read final check. |
