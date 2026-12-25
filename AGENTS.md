# Recap Studio — Agent Instructions

This repo is **Manga Video Recap Studio**: a local pipeline that scrapes a manga / manhwa / webtoon chapter, slices and cleans the panels, and gives an external coding agent everything needed to write a grounded, viral recap script.

## When the user gives you a chapter link (or chapter images)

The user expects a **finished, viral, engaging, continuous recap script with zero further instructions**. Do NOT ask the user how to write the script, do NOT ask for a prompt, and do NOT write the recap from scratch in chat. Agent Mode already carries the scriptwriting craft — your job is to run it.

1. **Check the Studio server.** The API lives at `http://localhost:5174`. If `GET /api/agent/sessions` does not answer, start it in the background from the repo root (`npm run dev`) and wait until it responds.
2. **Ingest the chapter.**
   - URL: `node scripts/recap-agent.mjs ingest "<chapter-url>" --wait`
   - Images / zip / cbz: `node scripts/recap-agent.mjs ingest-files <paths...> --wait`
   - Optional: add `--title "<Series>" --chapter "<Chapter>"`. Without them the Studio uses the scraped titles.
   - `--wait` can take a few minutes (scrape → slice → OCR → 3×3 contact sheets). The command prints one compact JSON summary and the session id.
3. **Read the session contract.**
   - `node scripts/recap-agent.mjs prompt --session <id>` — the full contract: **§3 "Write it like a viral recap" craft**, hard narration gates, decisions/script schemas, validation codes and CLI cheat sheet.
   - `node scripts/recap-agent.mjs brief --session <id>` — story-bible starter: scene table, OCR hints, workflow.
4. **Read the contact sheets as images.** `node scripts/recap-agent.mjs sheets --session <id>` lists which scene IDs sit in which cell of which sheet. Sheet files are at `scratch/agent_sessions/<id>/sheets/sheet-01.jpg`, `sheet-02.jpg`, … (3×3 cells, 420×600 each, crimson badge = scene ID). The artwork is the source of truth; OCR is an untrusted hint. Read 2–3 sheets at a time, not the whole chapter at once. **Prefer the drawn artwork panel over a pure speech-bubble panel:** a scene flagged `bubble-only` (or visibly a giant balloon on a black/empty background with no characters) is a text-only panel. When the panel right beside it shows the actual scene, drop the `bubble-only` scene and narrate that line on the artwork panel — never spend a video scene on a bubble, never lose the dialogue.
5. **Follow `prompt.md` exactly, in order.**
   - Write `decisions.json` (story bible, drops with reasons, key beats) → `node scripts/recap-agent.mjs save-decisions decisions.json --session <id>`.
   - Write `script.jsonl`, one `{"sceneId","narration"}` per scene, as **one continuous viral script** (cold-open hook → open loops and payoffs → escalation every few lines → strong verbs and varied rhythm → cliffhanger ending; 100% grounded in the artwork, never inventing events, never pasting OCR/dialogue).
   - `node scripts/recap-agent.mjs submit script.jsonl --session <id>` then `validate --session <id>` until `"ok": true`; fix cheap warnings too.
   - `node scripts/recap-agent.mjs finalize --session <id>`.
6. **Hand back.** Tell the user the session id, validation result, the opening hook line, and to press **Load in Studio** on the Agent Mode card in Step 1 (or run `node scripts/recap-agent.mjs project --session <id> --out project.json`). In the Studio they generate the cloned voice (Step 4) and export/upload (Step 5: AI titles, description, tags and thumbnail go to YouTube together, default Unlisted).

## Non-negotiables

- Never invent names, numbers, powers, betrayals or events that are not visible in the sheets. Viral comes from clarity, stakes, momentum and honesty — not fabricated shock.
- Never spend a scene on a `bubble-only` speech-bubble panel when the neighbouring artwork panel shows the same moment; the bubble's line rides on the artwork panel's narration.
- Never paste printed text or dialogue verbatim (six+ copied words are flagged). Paraphrase into third-person narration.
- Do not narrate dropped scenes; do not finalize while any validation error remains.
- Do not print or store API keys. Agent Mode needs no model keys of its own — you are the model.
- Do not edit `scratch/autosave/` or `scratch/agent_sessions/<other-id>/` by hand; use the CLI/API.

## Useful commands

```bash
node scripts/recap-agent.mjs help
node scripts/recap-agent.mjs ingest "<chapter-url>" --wait
node scripts/recap-agent.mjs status --session <id> [--wait]
node scripts/recap-agent.mjs prompt --session <id>
node scripts/recap-agent.mjs brief --session <id>
node scripts/recap-agent.mjs sheets --session <id>
node scripts/recap-agent.mjs draft --session <id> --sheet 1
node scripts/recap-agent.mjs save-decisions decisions.json --session <id>
node scripts/recap-agent.mjs submit script.jsonl --session <id> [--merge]
node scripts/recap-agent.mjs validate --session <id>
node scripts/recap-agent.mjs finalize --session <id>
node scripts/recap-agent.mjs project --session <id> --out project.json
```

## When the user asks for YouTube titles / description instead

Packaging is generated from the real script + timeline (`/api/generate-packaging`, "Regenerate Titles & Description" in Step 5) and uploaded together with the video. There is no hardcoded default title or description to fall back on; if every AI provider fails, the fallback is built from the real series, chapter and script.

## For agents that load skills

A ready-made skill lives at `.opencode/skills/recap-viral-script/SKILL.md` (and `.claude/skills/recap-viral-script/SKILL.md`). It mirrors the workflow above and should be used whenever the user pastes a chapter link.
