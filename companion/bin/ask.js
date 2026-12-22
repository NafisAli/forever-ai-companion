// Test the AI configuration without the game:
//   npm run ask -- "Which dungeon do you recommend?"
// Uses sample/sample-context.en.json as the character.
import { loadConfig } from '../src/config.js';
import { sampleContext } from '../src/assets.js';
import { buildMessages, buildSystem, cleanAnswer, loadKnowledge } from '../src/context/prompt.js';
import { ask } from '../src/providers/index.js';

const question = process.argv.slice(2).join(' ') || 'What is the best dungeon I can run right now?';
const cfg = loadConfig();
const req = { id: 'test', question, context: sampleContext(), history: [] };

console.log(`Proveedor: ${cfg.provider}\nPregunta: ${question}\n`);
try {
  const { text, model } = await ask(cfg, buildSystem(loadKnowledge()), buildMessages(req), req);
  console.log(`[${model}]\n${cleanAnswer(text)}`);
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
