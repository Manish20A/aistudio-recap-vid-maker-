const fs = require('fs');
const content = fs.readFileSync('src/server/geminiService.ts', 'utf8');

const helperFunctions = `
// ============================================================================
// Helper functions for script generation
// ============================================================================

/**
 * Normalize and validate scenes array, ensuring all required fields
 */
function normalizeScenes(
  scenes: any[],
  panelCount: number,
  chapterStoryArc?: ChapterStoryArc,
  seriesTitle?: string,
  panels?: PanelInput[]
): any[] {
  const result: any[] = [];
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i];
    if (!s || typeof s.narration !== 'string' || s.narration.trim().length === 0) continue;
    const panelIndex = typeof s.panelIndex === 'number' ? s.panelIndex : i;
    result.push({
      panelIndex,
      narration: s.narration.trim(),
      estimatedSeconds: typeof s.estimatedSeconds === 'number' ? s.estimatedSeconds : 3.5,
      cameraMotion: s.cameraMotion || 'zoom-in',
      transition: s.transition || 'cross-fade',
      sfx: s.sfx || 'none',
      intensity: s.intensity || 'medium'
    });
  }
  return result;
}

/**
 * Fallback script generator when all AI providers fail
 */
export function generateFallbackRecapScript(
  panelCount: number,
  seriesTitle?: string,
  chapterStoryArc?: ChapterStoryArc,
  panels?: PanelInput[]
): ScriptGenerationResult {
  const scenes: any[] = [];
  for (let i = 0; i < panelCount; i++) {
    scenes.push({
      panelIndex: i,
      narration: \`Scene \${i + 1}: The story continues with intense action and dramatic developments.\`,
      estimatedSeconds: 3.5,
      cameraMotion: 'zoom-in',
      transition: 'cross-fade',
      sfx: 'none',
      intensity: 'medium'
    });
  }
  return {
    seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle || 'Manhwa Recap',
    hook: 'An epic confrontation unfolds as powers awaken...',
    scenes,
    purgedSceneIndices: [],
    coverage: { totalPanels: panelCount, budget: { targetCount: Math.min(panelCount, 12), keptCount: panelCount, droppedCount: 0, dropped: [] }, identityWarnings: [], scriptWarnings: [] },
    providerUsed: 'Fallback Generator',
    modelUsed: 'fallback'
  };
}

/**
 * Token overlap between two narration lines. 0 = unrelated, 1 = identical.
 * Used only to spot a re-worded repeat of the same beat, never to merge panels.
 */
function narrationJaccard(a: string, b: string): number {
  const sa = new Set(a.toLowerCase().match(/\\b\\w+\\b/g) || []);
  const sb = new Set(b.toLowerCase().match(/\\b\\w+\\b/g) || []);
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Deterministic pick from array based on index and total
 */
function hashPick<T>(arr: T[], index: number, total: number): T {
  return arr[(index * 1315423911 + total * 2654435761) % arr.length];
}

/**
 * Generate dynamic panel narration based on visual and OCR data
 */
function generateDynamicPanelNarration(
  panel: PanelInput,
  index: number,
  seriesTitle: string
): string {
  const ocr = panel.ocrText ? sanitizeOcrText(panel.ocrText) : '';
  const vis = panel.visualDescription || '';
  const chars = (panel.characters || []).join(', ');
  
  if (ocr && vis) {
    return \`\${chars ? chars + ' ' : ''}\${vis}. \${ocr}\`;
  }
  if (vis) {
    return \`\${chars ? chars + ' ' : ''}\${vis}\`;
  }
  if (ocr) {
    return \`\${chars ? chars + ' says: ' : ''}\${ocr}\`;
  }
  return \`\${seriesTitle} panel \${index + 1}: The story continues with new developments.\`;
}

/**
 * Build window prompt for batched script generation
 */
interface WindowCandidate {
  panelIndex: number;
  narration: string;
  found: any;
  beat: any;
}

function buildWindowPrompt(params: {
  windowIndex: number;
  totalWindows: number;
  candidates: WindowCandidate[];
  castPromptBlock: string;
  protagonistHandles: string[];
  characterHandles: Map<string, string>;
  toneDirective: string;
  chapterPayoff: string;
  windowSummary: string;
  contextLines: string;
}): string {
  const { windowIndex, totalWindows, candidates, castPromptBlock, protagonistHandles, characterHandles, toneDirective, chapterPayoff, windowSummary, contextLines } = params;
  
  const sideHandles = Array.from(characterHandles.entries())
    .map(([name, handle]) => \`\${name} -> \${handle}\`)
    .join('\\n');
  
  const panelDescriptions = candidates.map((c, i) => 
    \`Panel \${c.panelIndex} (scene \${i + 1}):\\n\` +
    \`  Visual: \${c.found.visualDescription || 'none'}\\n\` +
    \`  OCR: \${c.found.ocrText || 'none'}\\n\` +
    \`  Characters: \${(c.found.characters || []).join(', ') || 'none'}\\n\` +
    \`  Current: \${c.narration}\`
  ).join('\\n\\n');

  return \`You are the recap scriptwriter for a top-tier YouTube manga channel.
Continue the recap from the hook and previous scenes.

CHAPTER PAYOFF (where this leads): \${chapterPayoff}
HOOK (already written): [previous scenes covered]
STORY SO FAR: \${windowSummary}
PREVIOUS LINES: \${contextLines || 'none'}

CAST (ground truth — use these handles exactly):
\${castPromptBlock}
PROTAGONIST HANDLES: \${protagonistHandles.join(', ')}
SIDE CHARACTER HANDLES:
\${sideHandles || 'none'}

TONE: \${toneDirective}

RULES:
- One narration line per panel. 8-18 words. Hard cap 20.
- State a decision, consequence, reveal, or threat. Never a pose, expression, or artwork description.
- Never use: "stands", "stares", "surveys", "we see", "his expression reveals", "internal state", "emphasizing", "symbolizing".
- Protagonist = "\${protagonistHandles[0]}" until the page prints their name. Then name once, then back to handle.
- Side characters: ONE stable handle each (from the list above). Never "bro" for side characters.
- Texture, not jokes. One deadpan observation every 2-3 scenes max.
- Continue naturally from PREVIOUS LINES. No repeated subjects ("Our boy... Our boy..." -> "He...").
- Hook bridge "But it started with this." ONLY on scene 0 (already written).

WRITE \${candidates.length} LINES for these panels:

\${panelDescriptions}

Return STRICTLY JSON:
{
  "narrations": ["line 1", "line 2", ...],
  "updatedSummary": "2-sentence summary of what happened in this window"
}\`;
}

/**
 * Parse window response from AI
 */
function parseWindowResponse(response: string, candidates: WindowCandidate[]): { narrations: string[]; updatedSummary: string } {
  try {
    const json = JSON.parse(response);
    const narrations = Array.isArray(json.narrations) ? json.narrations : [];
    const updatedSummary = typeof json.updatedSummary === 'string' ? json.updatedSummary : '';
    while (narrations.length < candidates.length) narrations.push('');
    return { narrations: narrations.slice(0, candidates.length), updatedSummary };
  } catch {
    return { narrations: Array(candidates.length).fill(''), updatedSummary: '' };
  }
}

/**
 * Update running story summary
 */
async function updateRunningSummary(
  currentSummary: string,
  newNarrations: string[],
  chapterPayoff: string,
  chat: any
): Promise<string> {
  try {
    const prompt = \`Current story summary: \${currentSummary}
New scenes: \${newNarrations.join(' | ')}
Chapter payoff: \${chapterPayoff}

Update the summary in 2 sentences max. Focus on: what changed, where the protagonist stands, what the immediate threat is.\`;
    const response = await chat(prompt, { temperature: 0.2, maxTokens: 100 });
    const updated = response.trim().replace(/^[\"']|[\"']$/g, '');
    return updated || currentSummary;
  } catch {
    return currentSummary;
  }
}

/**
 * Build consistency prompt for script cleanup
 */
function buildConsistencyPrompt(params: {
  narrations: string[];
  castPromptBlock: string;
  protagonistHandles: string[];
  characterHandles: Map<string, string>;
  chapterPayoff: string;
}): string {
  const { narrations, castPromptBlock, protagonistHandles, characterHandles, chapterPayoff } = params;
  
  const sideHandles = Array.from(characterHandles.entries())
    .map(([name, handle]) => \`\${name} -> \${handle}\`)
    .join('\\n');
  
  const fullScript = narrations.map((n, i) => \`\${i + 1}. \${n}\`).join('\\n');

  return \`You are the script editor for a YouTube manga recap. Fix consistency issues in the final script.

CHAPTER PAYOFF: \${chapterPayoff}
CAST:
\${castPromptBlock}
PROTAGONIST HANDLES: \${protagonistHandles.join(', ')}
SIDE HANDLES:
\${sideHandles || 'none'}

FULL SCRIPT:
\${fullScript}

FIX THESE ISSUES ONLY (do not rewrite style):
1. Handle drift: same person called different labels -> use ONE handle from the cast list
2. Repeated info: same fact stated 2+ times -> keep first, cut rest
3. Subject repetition: "Our boy... Our boy..." -> "He..." for consecutive scenes
4. Protagonist name before page reveal -> replace with handle
5. Side character called "bro" -> replace with their handle
6. "The our boy" / "The the bully" article doubles -> clean to "Our boy" / "The bully"

Return STRICTLY JSON:
{
  "narrations": ["fixed line 1", "fixed line 2", ...]
}\`;
}

/**
 * Parse consistency response
 */
function parseConsistencyResponse(response: string, candidates: WindowCandidate[]): { narrations: string[] } {
  try {
    const json = JSON.parse(response);
    const narrations = Array.isArray(json.narrations) ? json.narrations : [];
    while (narrations.length < candidates.length) narrations.push('');
    return { narrations: narrations.slice(0, candidates.length) };
  } catch {
    return { narrations: Array(candidates.length).fill('') };
  }
}

/**
 * Generate YouTube packaging (titles, description, tags, thumbnails)
 */
export async function generateYouTubePackaging(
  seriesTitle: string,
  scenesSummary: string,
  userOpenRouterKey?: string
): Promise<{
  titles: Array<{ title: string; hookScore: number; angle: string }>;
  description: string;
  tags: string[];
  thumbnailBanners: string[];
}> {
  const prompt = \`Generate viral YouTube recap packaging for the series "\${seriesTitle}".
Summary context: \${scenesSummary.slice(0, 800)}

Return strictly JSON:
{
  "titles": [
    { "title": "High CTR Title 1", "hookScore": 98, "angle": "Betrayal & Awakening" },
    { "title": "High CTR Title 2", "hookScore": 95, "angle": "Infinite Power Trope" },
    { "title": "High CTR Title 3", "hookScore": 93, "angle": "Underestimated Hero" },
    { "title": "High CTR Title 4", "hookScore": 91, "angle": "Revenge & Dominance" },
    { "title": "High CTR Title 5", "hookScore": 89, "angle": "Dungeon System Mystery" }
  ],
  "description": "Full SEO YouTube description with synopsis, chapter breakdown timestamps, and hashtags",
  "tags": ["manhwa recap", "manga recap", "anime recap", "solo leveling", "overpowered mc", "webtoon recap", "action manhwa"],
  "thumbnailBanners": ["HE AWAKENED?!", "THEY REGRET IT!", "TOO OP!", "SYSTEM ERROR?!", "GOD-LEVEL REVENGE"]
}\`;

  // Try Gemini first
  if (process.env.GEMINI_API_KEY) {
    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
    });
    
    const GEMINI_MODELS = [
      'gemini-2.5-flash',
      'gemini-2.0-flash',
      'gemini-2.0-flash-lite'
    ];
    
    for (const model of GEMINI_MODELS) {
      try {
        const res = await ai.models.generateContent({
          model,
          contents: prompt,
          config: { responseMimeType: 'application/json' }
        });
        const parsed = JSON.parse(res.text || '{}');
        if (parsed.titles && parsed.titles.length > 0) {
          return parsed;
        }
      } catch (err) {
        console.warn(\`Gemini packaging notice with \${model}, trying next:\`, err);
      }
    }
  }
  
  // OpenRouter fallback
  const DEFAULT_OPENROUTER_KEY = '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';
  const OPENROUTER_FREE_MODELS = [
    'meta-llama/llama-3.3-70b-instruct:free',
    'qwen/qwen-2.5-72b-instruct:free',
    'mistralai/mistral-7b-instruct:free',
    'google/gemma-2-9b-it:free',
    'deepseek/deepseek-r1:free',
    'meta-llama/llama-3.1-8b-instruct:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'
  ];
  
  const openRouterKey = userOpenRouterKey || DEFAULT_OPENROUTER_KEY;
  for (const model of OPENROUTER_FREE_MODELS) {
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': \`Bearer \${openRouterKey}\`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://ai.studio',
          'X-Title': 'Manga Recap Studio'
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt + '\\n\\nRespond strictly with valid JSON.' }]
        })
      });
      if (response.ok) {
        const data = await response.json();
        const raw = data.choices?.[0]?.message?.content || '{}';
        const clean = raw.replace(/```json/g, '').replace(/```/g, '').trim();
        const match = clean.match(/\\{[\\s\\S]*\\}/);
        if (match) {
          return JSON.parse(match[0]);
        }
      }
    } catch (e) {
      // try next
    }
  }
  
  // Fallback defaults
  return {
    titles: [
      { title: \`He Was Betrayed And Left For Dead, But Awakened An Infinite Divine System [Full Recap]\`, hookScore: 99, angle: "Betrayal & Awakening" },
      { title: \`They Banished The Weakest Ranker, Not Knowing He Had Reached God Tier\`, hookScore: 96, angle: "Underestimated Hero" },
      { title: \`He Became The Absolute Menace That Even S-Rank Guilds Feared to Face\`, hookScore: 94, angle: "Revenge & Dominance" },
      { title: \`When The Abyss Trapped Him, He Conquered Every Single Floor Alone\`, hookScore: 92, angle: "Dungeon Conquering" },
      { title: \`The Entire World Thought He Was Dead, Until He Returned With An Army of Shadows\`, hookScore: 90, angle: "Shadow Army Trope" }
    ],
    description: \`⚡ Welcome back to another cinematic manhwa recap!\\n\\nToday, we dive into the legendary story of \${seriesTitle}.\\n\\n📌 TIMESTAMPS:\\n00:00 - The Unjust Betrayal\\n01:15 - Awakening The Forbidden System\\n02:30 - The Unmatched Retaliation\\n03:45 - The New Dungeon Monarch\\n\\n🔔 Don't forget to LIKE and SUBSCRIBE for more daily manhwa & manga recaps!\\n\\n#manhwa #mangarecap #webtoon #animerecap #sololeveling\`,
    tags: ["manhwa recap", "manga recap", "anime recap", "solo leveling", "overpowered mc", "webtoon", "manhwa recommendation", "action manhwa"],
    thumbnailBanners: ["HE AWAKENED?!", "THEY REGRET IT!", "TOO OP!", "SYSTEM ERROR?!", "GOD-LEVEL REVENGE"]
  };
}
`;

const newContent = content + helperFunctions;
fs.writeFileSync('src/server/geminiService.ts', newContent);
console.log('Added helper functions');