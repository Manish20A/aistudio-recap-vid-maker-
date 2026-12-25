import { RecapProject, RecapScene } from '../types/recap';

/**
 * Creates high-quality procedural comic/manhwa artwork panels for immediate studio testing
 */
export function generateSampleProject(): RecapProject {
  const panel1 = createSamplePanelCanvas('#1e1b4b', '#4338ca', 'CHAPTER 1: THE BETRAYAL', 'RANK F HUNTER', '#f59e0b');
  const panel2 = createSamplePanelCanvas('#450a0a', '#991b1b', 'AWAKENED SYSTEM', 'RESTRICTED POWER UNLOCKED', '#ef4444');
  const panel3 = createSamplePanelCanvas('#022c22', '#065f46', 'SHADOW MONARCH', 'COMMANDING THE UNDEAD', '#10b981');
  const panel4 = createSamplePanelCanvas('#172554', '#1e40af', 'THE RETALIATION', 'SLICING THE DUNGEON BOSS', '#38bdf8');

  const scenes: RecapScene[] = [
    {
      id: 'scene-sample-1',
      panelIndex: 0,
      imageUrl: panel1,
      narration: "He was betrayed and left to die in the deepest depths of an S-Rank dungeon by his own guild members.",
      duration: 4.8,
      cameraMotion: 'pan-down',
      transition: 'cross-fade',
      sfx: 'none',
      wordTimings: [
        { word: 'He', start: 0.1, end: 0.4 },
        { word: 'was', start: 0.4, end: 0.7 },
        { word: 'betrayed', start: 0.7, end: 1.3 },
        { word: 'and', start: 1.3, end: 1.5 },
        { word: 'left', start: 1.5, end: 1.8 },
        { word: 'to', start: 1.8, end: 2.0 },
        { word: 'die', start: 2.0, end: 2.4 },
        { word: 'in', start: 2.4, end: 2.6 },
        { word: 'the', start: 2.6, end: 2.8 },
        { word: 'deepest', start: 2.8, end: 3.2 },
        { word: 'depths', start: 3.2, end: 3.6 },
        { word: 'of', start: 3.6, end: 3.8 },
        { word: 'an', start: 3.8, end: 4.0 },
        { word: 'S-Rank', start: 4.0, end: 4.4 },
        { word: 'dungeon', start: 4.4, end: 4.8 }
      ]
    },
    {
      id: 'scene-sample-2',
      panelIndex: 1,
      imageUrl: panel2,
      narration: "Right as his breath began to fade, a mysterious golden interface materialized before his eyes.",
      duration: 4.6,
      cameraMotion: 'zoom-in',
      transition: 'flash-cut',
      sfx: 'none',
      wordTimings: [
        { word: 'Right', start: 0.1, end: 0.5 },
        { word: 'as', start: 0.5, end: 0.7 },
        { word: 'his', start: 0.7, end: 0.9 },
        { word: 'breath', start: 0.9, end: 1.3 },
        { word: 'began', start: 1.3, end: 1.7 },
        { word: 'to', start: 1.7, end: 1.9 },
        { word: 'fade,', start: 1.9, end: 2.4 },
        { word: 'a', start: 2.4, end: 2.6 },
        { word: 'mysterious', start: 2.6, end: 3.2 },
        { word: 'golden', start: 3.2, end: 3.7 },
        { word: 'interface', start: 3.7, end: 4.2 },
        { word: 'materialized.', start: 4.2, end: 4.6 }
      ]
    },
    {
      id: 'scene-sample-3',
      panelIndex: 2,
      imageUrl: panel3,
      narration: "The system bestowed upon him the ultimate forbidden authority: complete dominion over shadows.",
      duration: 5.0,
      cameraMotion: 'drift',
      transition: 'whip-zoom',
      sfx: 'none',
      wordTimings: [
        { word: 'The', start: 0.1, end: 0.4 },
        { word: 'system', start: 0.4, end: 0.9 },
        { word: 'bestowed', start: 0.9, end: 1.4 },
        { word: 'upon', start: 1.4, end: 1.8 },
        { word: 'him', start: 1.8, end: 2.1 },
        { word: 'the', start: 2.1, end: 2.3 },
        { word: 'ultimate', start: 2.3, end: 2.8 },
        { word: 'forbidden', start: 2.8, end: 3.4 },
        { word: 'authority.', start: 3.4, end: 4.2 }
      ]
    },
    {
      id: 'scene-sample-4',
      panelIndex: 3,
      imageUrl: panel4,
      narration: "Now, the hunters who threw him away are about to learn what true terror really feels like.",
      duration: 4.8,
      cameraMotion: 'zoom-out',
      transition: 'flash-cut',
      sfx: 'none',
      wordTimings: [
        { word: 'Now,', start: 0.1, end: 0.5 },
        { word: 'the', start: 0.5, end: 0.7 },
        { word: 'hunters', start: 0.7, end: 1.2 },
        { word: 'who', start: 1.2, end: 1.4 },
        { word: 'threw', start: 1.4, end: 1.7 },
        { word: 'him', start: 1.7, end: 1.9 },
        { word: 'away', start: 1.9, end: 2.4 },
        { word: 'are', start: 2.4, end: 2.6 },
        { word: 'about', start: 2.6, end: 2.9 },
        { word: 'to', start: 2.9, end: 3.1 },
        { word: 'learn.', start: 3.1, end: 3.8 }
      ]
    }
  ];

  return {
    id: 'project-starter-solo',
    seriesTitle: 'The Reincarnated Shadow Monarch',
    chapterTitle: 'Chapter 1: The Divine Awakening',
    chapterStoryArc: {
      seriesTitle: 'The Reincarnated Shadow Monarch',
      genreTone: 'Dark Fantasy & Necromancy Awakening',
      synopsis: 'Left behind to die inside an S-Rank dungeon by his corrupt squad, our protagonist awakens the forbidden Shadow Monarch system and turns the tables on the dungeon boss.',
      characters: [
        { name: 'Jin-Woo (Protagonist)', role: 'Underestimated Hunter', appearanceOrPower: 'Awakened Shadow Authority and Necromantic Extraction' },
        { name: 'Guild Traitors', role: 'Antagonists', appearanceOrPower: 'Arrogant elite hunters who sacrificed their porter' },
        { name: 'Bloodred Dungeon Boss', role: 'Dungeon Monarch', appearanceOrPower: 'Massive armored beast with obsidian blades' }
      ],
      keyMoments: [
        { beat: 'The Betrayal', description: 'Trapped inside the boss lair as former teammates lock the vault doors.' },
        { beat: 'The Awakening', description: 'On the brink of demise, an ancient golden quest interface initializes.' },
        { beat: 'Undead Extraction', description: 'Reanimating fallen shadow soldiers to battle alongside him.' },
        { beat: 'The Retaliation', description: 'Slicing through the dungeon monarch and preparing to settle scores.' }
      ],
      fullNarrativeFlow: 'Betrayal at dungeon vault -> Near-death system prompt -> Awakening of shadow extraction -> Boss decimation and rebirth.',
      analyzedPageCount: 4
    },
    scenes,
    settings: {
      voice: 'cloned_voice',
      voiceSpeed: 1.0,
      voicePitch: 0,
      bgmTheme: 'epic_action',
      bgmVolume: 0.25,
      sfxVolume: 0.6,
      duckingAmount: 0.22,
      backgroundBlur: 20,
      darkOverlayOpacity: 0.45,
      kenBurnsIntensity: 1.08,
      subtitlesEnabled: false, // default OFF per user instructions
      subtitleStyle: 'word-highlight',
      watermarkEnabled: false, // default OFF per user instructions
      watermarkText: 'Manwah-Recap-Kun',
      watermarkOpacity: 0.5,
      aspectRatio: '16:9'
    },
    updatedAt: Date.now()
  };
}

function createSamplePanelCanvas(
  bgColor1: string,
  bgColor2: string,
  title: string,
  subtitle: string,
  accentColor: string
): string {
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 1080; // vertical manhwa aspect ratio
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // Background Gradient
  const grad = ctx.createLinearGradient(0, 0, 720, 1080);
  grad.addColorStop(0, bgColor1);
  grad.addColorStop(1, bgColor2);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 720, 1080);

  // Stylized Manhwa Panel Border
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 8;
  ctx.strokeRect(30, 30, 660, 1020);

  // Manga Screentone Dots pattern
  ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
  for (let x = 40; x < 680; x += 24) {
    for (let y = 40; y < 1040; y += 24) {
      ctx.beginPath();
      ctx.arc(x, y, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Dynamic Aura Slash Rays
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 3;
  ctx.save();
  ctx.globalAlpha = 0.25;
  for (let i = 0; i < 8; i++) {
    ctx.beginPath();
    ctx.moveTo(360, 540);
    ctx.lineTo(Math.random() * 720, Math.random() * 1080);
    ctx.stroke();
  }
  ctx.restore();

  // Character Silhouette Graphic
  ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
  ctx.beginPath();
  ctx.moveTo(360, 300);
  ctx.lineTo(240, 750);
  ctx.lineTo(480, 750);
  ctx.closePath();
  ctx.fill();

  // Glowing Eye Flare
  ctx.fillStyle = accentColor;
  ctx.shadowColor = accentColor;
  ctx.shadowBlur = 25;
  ctx.beginPath();
  ctx.arc(360, 380, 14, 0, Math.PI * 2);
  ctx.fill();
  ctx.shadowBlur = 0;

  // Title Box
  ctx.fillStyle = 'rgba(0, 0, 0, 0.85)';
  ctx.fillRect(50, 840, 620, 150);
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 3;
  ctx.strokeRect(50, 840, 620, 150);

  ctx.font = '900 32px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(title, 360, 900);

  ctx.font = '700 22px system-ui, sans-serif';
  ctx.fillStyle = accentColor;
  ctx.fillText(subtitle, 360, 945);

  return canvas.toDataURL('image/jpeg', 0.9);
}
