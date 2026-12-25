import { isValidCharacterName } from './src/server/aiCharacterLearner.js?t=' + Date.now();

const names = [
  'The Lead Operative', 'Close-up of a Man', 'Lone Figure', 'Fallen Figure',
  'Battered Young Man', 'The Protagonist', 'The Primary Adversary',
  'The Ambush Target', 'The Perimeter Guard', 'The Counterpart',
  'Blue-haired Man', 'Young Man', 'Older Man', 'Suited Man', 'Masked Man',
  'Anran', 'The Operative', 'The Student', 'The Ambusher',
  'The Primary Opponent', 'The Bully Leader', 'The Stern Guardian',
  'The Blonde Bully', 'The Bespectacled Student', 'Dark-haired Student'
];
let rej = 0;
for (const n of names) {
  const v = isValidCharacterName(n);
  if (!v) rej++;
  console.log(`${v ? 'OK  ' : 'REJ'} ${n}`);
}
console.log(`rejected ${rej}/${names.length}`);