// Answers read from Pi transcripts, in the shape Pi wrote during the spike (2026-11-29): one message
// per entry.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answers, findTranscript, readAnswer, transcriptRoot } from '../src/transcripts.ts';

let passed = 0;
function check(name: string, fn: () => void) { fn(); passed++; console.log(`  ok ${name}`); }
const jsonl = (...entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
const said = (role: string, ...content: unknown[]) => ({ type: 'message', message: { role, content } });

check('answers: each assistant message with text, oldest first; tool calls, results and thinking are not answers', () => {
	const t = jsonl(
		{ type: 'session', id: 'x' },
		said('user', { type: 'text', text: 'q' }),
		said('assistant', { type: 'text', text: 'first' }),
		said('user', { type: 'text', text: 'q2' }),
		said('assistant', { type: 'toolCall', name: 'bash' }),
		said('toolResult', { type: 'text', text: 'tool output' }),
		said('assistant', { type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'final ' }, { type: 'text', text: 'answer' }),
	);
	assert.deepEqual(answers(t), ['first', 'final \nanswer']);
	assert.deepEqual(answers(jsonl(said('user', { type: 'text', text: 'q' }))), []);
});

check('a half-written last line is skipped', () => {
	assert.deepEqual(answers(jsonl(said('assistant', { type: 'text', text: 'done' })) + '{"type":"message","message":{"role":"assis'), ['done']);
});

const root = mkdtempSync(join(tmpdir(), 'transcripts '));
try {
	check('a transcript is found by session id in Pi\'s layout, and its last answer and count read', () => {
		mkdirSync(join(root, '--C--work-app--'), { recursive: true });
		writeFileSync(join(root, '--C--work-app--', '2026-11-29T10-10-29-156Z_abc.jsonl'), jsonl(said('assistant', { type: 'text', text: 'one' }), said('assistant', { type: 'text', text: 'pi says' })));
		writeFileSync(join(root, '--C--work-app--', '2026-11-29T10-10-29-156Z_abcd.jsonl'), '');
		assert.deepEqual(readAnswer('abc', root), { answer: 'pi says', transcript: join(root, '--C--work-app--', '2026-11-29T10-10-29-156Z_abc.jsonl'), count: 2 });
		assert.equal(findTranscript('missing', root), null);
		assert.deepEqual(readAnswer('x', join(root, 'nowhere')), { answer: null, transcript: null, count: 0 });
	});
	check('the root honours PI_CODING_AGENT_DIR', () => {
		assert.equal(transcriptRoot({ PI_CODING_AGENT_DIR: join(root, 'a') }), join(root, 'a', 'sessions'));
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}
console.log(`${passed} transcript checks green; files in Pi's layout, not live agents`);
