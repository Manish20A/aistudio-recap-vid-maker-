# A Princess Is Raised After Death — v2 combined video timeline

One Studio timeline combining every finalized chapter currently in `chapters/` (Ch. 0–62, 63 chapters) plus the 2-second intro image as the first clip.

## Files

- `combined-project.json` — the single combined Studio project (4,881 scenes: 2s intro + 4,880 chapter scenes; ~422 minutes / 7h 02m; 67,359 narrated words).
- `chapters/chXX/project.json` — per-chapter finalized projects (source of truth for the combined build).
- `public/series/a-princess-is-raised-after-death-v2/intro.png` — intro image, byte-for-byte the supplied file, kept at 1408×768 RGBA. It is scene 0, 2 seconds, static, silent, with no narration/subtitles.
- `scripts/build-v2-combined.mjs` — rebuilds `combined-project.json` from every `chapters/chXX` folder present, always prepending the 2s intro.
- `scripts/build-v2-panels.mjs` + `scripts/crop-v2-panels.py` — rebuild the local panel cache (crops the original roliascan strip images using the v2 scene metadata) so the `/api/agent/sessions/<id>/panels/Pxxx.jpg` URLs resolve.

## Load it in Studio

```powershell
npm install --legacy-peer-deps
npm run dev
```

Open `http://localhost:3000` → Header → **Import Project** → `series/a-princess-is-raised-after-death-v2/combined-project.json`.

The panel images are local cache (not committed): the first time on a machine run:

```powershell
node scripts/build-v2-panels.mjs
python scripts/crop-v2-panels.py
```

## Adding more chapters later

1. Put the new finalized chapter folder(s) in `chapters/chXX/` (same structure as ch00–ch62).
2. Rebuild panels (only new strips are downloaded):
   ```powershell
   node scripts/build-v2-panels.mjs
   python scripts/crop-v2-panels.py
   ```
3. Rebuild the single combined timeline (apps new chapters in numeric order, keeps the intro first):
   ```powershell
   npm run series:build-v2
   ```
4. Re-import `combined-project.json` in Studio.

## Status notes

- Combined project passes the project integrity gate: 4,881 scenes, 4,880 narrated, 1 silent (the intro).
- Per-scene narration audio (`audioUrl`) is empty in the source chapter projects, so voice generation (Step 4) and video export (Step 5) are done in Studio.
