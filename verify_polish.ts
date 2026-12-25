import dotenv from 'dotenv';
dotenv.config();

import { buildToneDirective, polishScript } from './src/server/scriptRules.js';

const baseScenes = [
  {
    id: 0,
    narration: 'A boy stands in a school hallway while another student watches him.',
    beat: 'reaction' as const,
    visual: 'a teenage boy standing in a hallway, another student watching',
    ocr: ''
  },
  {
    id: 1,
    narration: 'The older student punches him in the face and he falls to the floor.',
    beat: 'action' as const,
    visual: 'a student punches another in the face, the boy falls',
    ocr: ''
  },
  {
    id: 2,
    narration: 'The boy gets up and says that he will not tell anyone about this.',
    beat: 'dialogue' as const,
    visual: 'a bruised boy standing back up',
    ocr: 'I will not tell anyone.'
  }
];

// 1. Fake chat: validates id parsing, skipping and retry behaviour.
let calls = 0;
const fakeChat = async (messages: Array<{ role: string; content: string }>) => {
  calls++;
  const prompt = messages[messages.length - 1].content;
  const ids = [...prompt.matchAll(/\[id (\d+)/g)].map((m) => Number(m[1]));
  const lines = [
    'He folds the bigger kid with one punch.',
    'The hallway goes quiet as he hits the floor.',
    'He gets up smiling like nothing happened.'
  ];
  if (calls === 1) {
    // Deliberately drop the last id to force a retry.
    return JSON.stringify({
      scenes: ids.slice(0, -1).map((id, i) => ({ id, narration: lines[i % lines.length] }))
    });
  }
  return JSON.stringify({
    scenes: ids.map((id, i) => ({ id, narration: lines[i % lines.length] }))
  });
};

const fake = await polishScript(baseScenes, {
  chat: fakeChat,
  castBlock: 'Kang Min — the older brother',
  castNames: ['Kang Min'],
  toneDirective: buildToneDirective('auto', 'school bullying drama'),
  seriesTitle: 'My Brother Is a Mad Dog',
  chapterPayoff: 'his own brother beats him half to death',
  openingSceneId: 0,
  batchSize: 8
});

console.log('fake passes:', fake.polished, '/', baseScenes.length, 'calls:', calls);
console.log('fake line 0:', fake.narrations.get(0));
console.log('fake warnings:', fake.warnings.slice(0, 3));
if (fake.polished !== 3) {
  console.error('FAIL: fake polish did not rewrite every scene');
  process.exit(1);
}

// 2. Live provider smoke test (optional; skipped with --offline).
if (!process.argv.includes('--offline')) {
  const { buildLlmChatFn } = await import('./src/server/geminiService.js');
  const chat = buildLlmChatFn();
  if (!chat) {
    console.error('FAIL: no live provider configured');
    process.exit(1);
  }
  const liveScenes = baseScenes.slice(0, 3);
  const live = await polishScript(liveScenes, {
    chat,
    castBlock: 'Kang Min — the older brother\nKang Tae — the younger brother',
    castNames: ['Kang Min', 'Kang Tae'],
    toneDirective: buildToneDirective('auto', 'school bullying drama'),
    seriesTitle: 'My Brother Is a Mad Dog',
    chapterPayoff: 'his own brother beats him half to death',
    openingSceneId: 0,
    batchSize: 8
  });
  console.log('\nlive passes:', live.polished, '/', liveScenes.length);
  for (const [id, line] of live.narrations) console.log(`  ${id}: ${line}`);
  console.log('live warnings:', live.warnings.slice(0, 5));
  if (live.polished === 0) {
    console.error('FAIL: live provider returned nothing');
    process.exit(1);
  }
}
