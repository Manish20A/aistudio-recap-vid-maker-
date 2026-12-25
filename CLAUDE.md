---
name: Manga Video Recap Studio
description: An automated system for turning manga, manhwa, and comic chapters into narrated video recaps with AI storytelling, neural voiceover, and YouTube packaging.
metadata:
  type: project
---

## Agent Mode — start here when given a chapter link
See **`AGENTS.md`** (and the `recap-viral-script` skill under `.opencode/skills/` and `.claude/skills/`). When the user pastes a chapter link, do not ask how to write the script: ingest with `node scripts/recap-agent.mjs ingest "<url>" --wait`, read the session's `prompt.md` (which includes the "Write it like a viral recap" craft) and the 3×3 sheets, then follow the brief → decisions → script → validate → finalize flow and hand back via **Load in Studio**.

## Overview
Manga Video Recap Studio retrieves manga pages from web URLs or local uploads, slices panels, runs AI vision and NLP to extract dialogue and context, prunes redundant frames, generates a cohesive narration script, creates a voice‑over using local or cloud TTS, applies camera panning and transitions, and outputs a 16:9 video suitable for YouTube with SEO metadata.

**IMPORTANT ARCHITECTURE**: AI processing uses **cloud-based providers only** for script generation and vision tasks (no Ollama). Local processing handles OCR, image manipulation, and panel detection.

## Architecture
- **Frontend** – React (tsx) + Vite, styled with Tailwind/CSS. Provides 5-step wizard: Upload → Chapter Select → Slicing → Scripting → Export.
- **Backend** – Node/Express API (server.ts). Main routes:
  - `/api/scrape` – Manga page extraction
  - `/api/analyze-chapter` – Story arc analysis via AI
  - `/api/generate-script` / `/api/generate-storyboard-script` – Recap narration generation
  - `/api/generate-tts` – Neural voice synthesis
  - `/api/generate-packaging` – YouTube titles, description, tags
  - `/api/local-tts/status` – Kokoro/Piper TTS health check
  - `/api/ai-status` – **NEW**: AI provider health dashboard
- **AI Provider Orchestrator** (`src/server/aiOrchestrator.ts`) – Centralized management that:
  - Prioritizes free cloud providers (Gemini → NVIDIA → OpenRouter)
  - Tracks rate limits and auto-retries
  - Never uses paid APIs without quota checks
  - Falls back gracefully when providers are exhausted
- **AI & Vision Layers**:
  - Google Gemini (primary vision & text model)
  - NVIDIA build.nvidia.com free tier
  - OpenRouter free-tier models
  - Local Kokoro-82M via `edge-tts-universal` (TTS only)
- **Storage** – IndexedDB (high-res art, audio), localStorage (lightweight metadata), files exported as .json on disk.

## Key Directories & Files
- `src/components/` – UI components (steps, inspector, timeline, settings)
- `src/server/` – Backend:
  - `aiOrchestrator.ts` – **NEW**: Centralized AI provider management
  - `geminiService.ts` – AI script/vision generation
  - `ttsService.ts` – Text-to-speech (local Kokoro + Edge fallback)
  - `localOcrService.ts` – Local OCR via Python/EasyOCR
  - `scraper.ts` – Manga URL/page extraction
  - `proxyService.ts` – Image proxy to bypass CORS
  - `apiRouter.ts` – **UPDATED**: Added `/ai-status` endpoint and structured error codes
- `src/utils/` – OCR, panel slicing, video rendering, etc.
- `scripts/` – Python/TS setup scripts for local models
- `models/kokoro/` – Local TTS model files

## How to Run
1. **Install**: `npm install`
2. **Configure**: 
   - Copy `.env.example` to `.env` (or use UI Settings drawer)
   - Set `RECAP_GEMINI_KEY`, `RECAP_OPENROUTER_KEY`, `RECAP_NVIDIA_KEY` (optional)
3. **Development**: `npm run dev`
4. **Production Build**: `npm run build` → `npm start`

## API Endpoints
| Method | Path | Purpose |
|--------|------|---------|
| GET | /proxy-image?url=… | Bypass CORS for remote images |
| GET | /local-tts/status | Check local TTS server status |
| GET | /ai-status | **NEW**: Check provider health (Gemini, NVIDIA, OpenRouter) |
| POST | /scrape | Extract manga chapters from URL |
| POST | /analyze-chapter | AI analysis of chapter story arc |
| POST | /generate-script | Generate scene narration |
| POST | /generate-storyboard-script | Bulk storyboard script generation |
| POST | /generate-tts | Neural TTS voice generation |
| POST | /generate-packaging | YouTube SEO metadata |
| POST | /detect-characters | Character discovery |
| POST | /ocr-batch | Local OCR extraction |

## Dependencies & Integrations
- `@google/genai` – Gemini API client
- `express` – Backend server
- `edge-tts-universal` – Local TTS (Kokoro/Piper fallback)
- `mp4-muxer` – MP4 video container muxing
- `cheerio` – HTML parsing for scraping
- `easyocr` (Python) – Free local OCR

## Best Practices
- Never commit `.env` – credentials are loaded from environment variables
- AI keys can also be entered via the Settings drawer in the UI
- The orchestrator tracks provider health automatically; check `/api/ai-status` for current state
- Local KNN OCR runs offline and is fast; ideal for speech bubble extraction
- For development, export `RECAP_GEMINI_KEY` etc. or use UI storage

## AI Provider Priority (Free Tier First)
1. **Gemini 2.5 Flash** – Best quality vision & text (primary)
2. **NVIDIA Free Tier** – High throughput, rotates through multiple models
3. **OpenRouter Free Models** – Fallback for when Gemini/NVIDIA limited

## References
- [Gemini API](https://ai.google.dev/api/)
- [NVIDIA Integrate API](https://integrate.api.nvidia.com)
- [OpenRouter API](https://openrouter.ai)
- [Kokoro TTS](https://github.com/thewh1teagle/kokoro-onnx)
## AI Provider Status Integration (v3.0 Update)

### Real-time AI Provider Status Indicators

The studio now displays real-time AI provider health status in multiple UI locations:

1. **NavigationStepper Header** (Top of all steps): Shows provider status badges with live indicators
   - Green dot = Provider healthy
   - Gray dot = Provider unavailable/unhealthy
   - Pulsing amber = Checking status

2. **Step 2 (Chapter Selection)**: Shows available AI providers before processing begins
3. **Step 3 (Panel Slicing)**: Shows during AI analysis operations (Re-analyze Arc, Vision Scan)
4. **Step 4 (Script & Voice)**: Shows during script generation and voiceover
5. **Step 5 (Export)**: Shows during packaging generation
6. **GlobalSettingsDrawer**: Shows provider status in the API Keys section

### Implementation Details

- **State Management**: `aiProviderStatus` state in `App.tsx` syncs with `/api/ai-status` endpoint
- **Refresh Interval**: Status checks every 30 seconds via `useEffect` with cleanup
- **Default Values**: Shows "checking" state until first API call completes

### Component Props Updated

All step components now accept optional `aiProviderStatus` prop:
```typescript
interface StepProps {
  // ... existing props
  aiProviderStatus?: {
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  };
}
```

### API Endpoint: /api/ai-status

Returns JSON with provider health:
```json
{
  "providers": [
    {"name": "gemini", "healthy": true, "rateLimited": false},
    {"name": "nvidia", "healthy": true, "rateLimited": false},
    {"name": "openrouter", "healthy": false, "rateLimited": true}
  ],
  "hasAvailable": true
}
```

## Recent Changes (Implementation Authorization Applied)

### Files Modified
- `src/App.tsx` – Added `aiProviderStatus` state and sync with `/api/ai-status`
- `src/components/NavigationStepper.tsx` – Added AI provider status indicators
- `src/components/steps/Step2ChapterSelect.tsx` – Added AI provider status display
- `src/components/steps/Step3PanelSlicing.tsx` – Added AI provider status display
- `src/components/steps/Step4Scripting.tsx` – Added AI provider status display
- `src/components/steps/Step5Export.tsx` – Added AI provider status display
- `src/components/GlobalSettingsDrawer.tsx` – Added AI provider status in API Keys section

### Build Verification
All components compile successfully with `npm run build`.
