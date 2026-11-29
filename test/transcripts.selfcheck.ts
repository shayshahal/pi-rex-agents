// Answers read from Pi and Claude Code transcripts, in the shapes both wrote during the spike
// (2026-11-29): Pi's one message per entry, Claude's one content block per entry.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerCount, findTranscript, lastAnswer, readAnswer, transcriptRoot } from '../src/transcripts.ts';

let passed = 0;
function check(name: string, fn: () => void) { fn(); passed++; console.log(`  ok ${name}`); }
const jsonl = (...entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';

check('Pi: the last assistant message with text, after tool calls; nothing before the first answer', () => {
	const t = jsonl(
		{ type: 'session', id: 'x' },
		{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } },
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } },
		{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'q2' }] } },
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }] } },
		{ type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] } },
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'final ' }, { type: 'text', text: 'answer' }] } },
	);
	assert.equal(lastAnswer('pi', t), 'final \nanswer');
	assert.equal(lastAnswer('pi', jsonl({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } })), null);
});

check('Claude: every text block of the last assistant message, joined; a half-written last line is skipped', () => {
	const t = jsonl(
		{ type: 'user', message: { role: 'user', content: 'q' } },
		{ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'old' }] } },
		{ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'part one' }] } },
		{ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', name: 'Read' }] } },
		{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'file' }] } },
		{ type: 'assistant', message: { id: 'm3', content: [{ type: 'thinking', thinking: '…' }] } },
		{ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'the answer' }] } },
		{ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'and more' }] } },
	) + '{"type":"assistant","message":{"id":"m4","content":[{"type":"te';
	assert.equal(lastAnswer('claude', t), 'the answer\nand more');
});

check('answers are counted per answer: Pi per message, Claude per message id across its block entries', () => {
	const pi = jsonl(
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } },
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall' }] } },
		{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'b' }] } },
	);
	assert.equal(answerCount('pi', pi), 2);
	const cl = jsonl(
		{ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'a' }] } },
		{ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'a2' }] } },
		{ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use' }] } },
		{ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'b' }] } },
	);
	assert.equal(answerCount('claude', cl), 2);
});

const root = mkdtempSync(join(tmpdir(), 'transcripts '));
try {
	check('transcripts are found by session id in each agent\'s layout, and read', () => {
		const pi = join(root, 'pi'); const cl = join(root, 'claude');
		mkdirSync(join(pi, '--C--work-app--'), { recursive: true }); mkdirSync(join(cl, 'C--work-app'), { recursive: true });
		writeFileSync(join(pi, '--C--work-app--', '2026-11-29T10-10-29-156Z_abc.jsonl'), jsonl({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'pi says' }] } }));
		writeFileSync(join(pi, '--C--work-app--', '2026-11-29T10-10-29-156Z_abcd.jsonl'), '');
		writeFileSync(join(cl, 'C--work-app', 'abc.jsonl'), jsonl({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'claude says' }] } }));
		assert.deepEqual(readAnswer('pi', 'abc', pi).answer, 'pi says');
		assert.deepEqual(readAnswer('claude', 'abc', cl).answer, 'claude says');
		assert.equal(findTranscript('pi', 'missing', pi), null);
		assert.deepEqual(readAnswer('claude', 'x', join(root, 'nowhere')), { answer: null, transcript: null, count: 0 });
	});
	check('roots honour PI_CODING_AGENT_DIR and CLAUDE_CONFIG_DIR', () => {
		assert.equal(transcriptRoot('pi', { PI_CODING_AGENT_DIR: join(root, 'a') }), join(root, 'a', 'sessions'));
		assert.equal(transcriptRoot('claude', { CLAUDE_CONFIG_DIR: join(root, 'c') }), join(root, 'c', 'projects'));
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}
console.log(`${passed} transcript checks green; files in the agents' layouts, not live agents`);
