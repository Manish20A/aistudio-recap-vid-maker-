---
name: recap-viral-script
description: Use whenever the user pastes a manga, manhwa or webtoon chapter link (or chapter image files/zip) and wants a recap script or recap video. Runs Recap Studio Agent Mode end-to-end — ingest, read the 3x3 contact sheets, write one continuous viral script (hook, open loops, escalation, cliffhanger) grounded in the artwork, validate, finalize — without asking the user how to write it.
---

# Viral Recap Script from a Chapter Link

You are the script writer and story editor. The user only gives you a link (or images). Do not ask them how to write the script — the craft below and the session's `prompt.md` are the method. Work in the Recap Studio project root.

## 1. Start the session

```bash
# Studio API must be at http://localhost:5174 (if not: run `npm run dev` in the background and wait).
node scripts/recap-agent.mjs ingest "<chapter-url>" --wait
# or: node scripts/recap-agent.mjs ingest-files <image|zip|cbz>... --wait
```

`--wait` takes a few minutes (scrape → slice → OCR → 3×3 contact sheets). It prints one compact JSON line plus the session id. Optional flags: `--title "<Series>" --chapter "<Chapter>"`.

## 2. Read the contract and the evidence

```bash
node scripts/recap-agent.mjs prompt --session <id>   # full contract incl. "Write it like a viral recap"
node scripts/recap-agent.mjs brief --session <id>    # scene table + OCR hints
node scripts/recap-agent.mjs sheets --session <id>   # scene IDs -> cell -> sheet file
```

Open the sheet images as images (`scratch/agent_sessions/<id>/sheets/sheet-01.jpg`, …; 3×3 cells, crimson badge = scene ID). The artwork is the truth; OCR is an untrusted hint. Read 2–3 sheets at a time and fetch `/panels/Pxxx.jpg` only for genuinely unreadable cells.

**Prefer drawn artwork over speech bubbles.** A scene flagged `bubble-only` in `draft.jsonl` / `brief.md` (or visibly a giant speech balloon on a black/empty background with no characters) is a text-only panel. When the panel beside it shows the actual scene, drop the `bubble-only` scene with a reason and narrate that line on the artwork panel instead — the dialogue rides on the artwork panel and is never lost.

## 3. Write the script like a viral recap

The full craft lives in `prompt.md` §3. The essentials you must apply automatically:

- **One continuous chain** — every line grows out of the previous line (consequence, reaction, next move, question). Re-read the last line from the previous batch before continuing. No isolated captions.
- **Cold-open hook** — the first 1–2 narrated lines are the trailer: the most startling concrete situation on the opening pages (who wants what, who blocks it, what failure costs). No "In this chapter" / backstory dump.
- **Open loops → payoffs → new loops** — name the question the viewer needs answered, let it hang, pay it off where the chapter does, then open the next from the fallout.
- **Escalate every 4–6 lines** — new obstacle, reveal, loss or closing threat; never restate a beat.
- **Strong verbs, concrete nouns, varied rhythm and openers**; short hard sentence on big turns.
- **Cliffhanger ending** — finish on the chapter's strongest turn; no wrap-up, no "next time".
- **Artwork over bubbles** — never pick a `bubble-only` text panel over the drawn scene next to it; drop the bubble, narrate its line on the artwork panel.
- **Viral is not lying** — only what the sheets show; never invent events, names, numbers or powers. Quiet chapter → pull with stakes, clarity and forward motion.
- **One narrator, third person, one tense**, in the story bible's tone; paraphrase dialogue, never paste it.

Workflow: `save-decisions decisions.json --session <id>` (story bible, drops with reasons, key beats) → write `script.jsonl` (`{"sceneId":"S01","narration":"..."}`, `""` for dropped/silent) → `submit script.jsonl --session <id>` → `validate --session <id>` until `"ok": true` (fix cheap warnings too) → `finalize --session <id>`.

Hard limits: 5–48 words / max 2 sentences per line (8–35 sweet spot); no copied OCR (6+ words flagged); no meta voice ("this panel", "we see"); no stock clichés ("suddenly", "little did he know", …) beyond one per chapter; blank lines only on panels with no readable evidence and never on key beats.

## 4. Hand back

Report the session id, validation result, the opening hook line, and ask the user to press **Load in Studio** on the Agent Mode card in Step 1 (or run `node scripts/recap-agent.mjs project --session <id> --out project.json`). Then they generate the cloned voice (Step 4) and export/upload in Step 5.

Never print API keys. Never edit `scratch/agent_sessions/<other-id>/` or `scratch/autosave/` by hand. More detail: `AGENTS.md` in the project root.
