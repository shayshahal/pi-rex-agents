// An agent's answer, read from the transcript Pi writes itself, never from its screen: Pi draws a
// full-screen TUI whose scrollback is not the answer. The parent picks the session id when it starts
// the agent, so it knows which file to read:
//   <agent dir>/sessions/<cwd slug>/<timestamp>_<session id>.jsonl
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The directory Pi writes its transcripts under, honouring PI_CODING_AGENT_DIR. */
export function transcriptRoot(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), 'sessions');
}

/** The transcript of session `id`, searched one directory deep under the root; null if not written yet. */
export function findTranscript(id: string, root = transcriptRoot()): string | null {
	if (!existsSync(root)) return null;
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const hit = readdirSync(join(root, dir.name)).find((file) => file.endsWith(`_${id}.jsonl`));
		if (hit) return join(root, dir.name, hit);
	}
	return null;
}

type Content = string | readonly { type?: string; text?: string }[] | undefined;
type Entry = { message?: { role?: string; content?: Content } };
const textOf = (content: Content): string =>
	typeof content === 'string' ? content : (content ?? []).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');

/** Pure: the answers in a transcript's JSONL text, oldest first: the text of each assistant message
 * ({ type: 'message', message: { role: 'assistant', content: [...] } }) that has any. A half-written
 * last line is skipped. */
export function answers(jsonl: string): string[] {
	const out: string[] = [];
	for (const line of jsonl.split(/\n/)) {
		if (!line.trim()) continue;
		let e: Entry;
		try { e = JSON.parse(line) as Entry; } catch { continue; /* the last line may be mid-write */ }
		const text = e.message?.role === 'assistant' ? textOf(e.message.content).trim() : '';
		if (text) out.push(text);
	}
	return out;
}

/** The last answer of session `id` and how many there are (a prompt has run once the count grows);
 * null and 0 when there is no transcript or no answer yet. */
export function readAnswer(id: string, root?: string): { answer: string | null; transcript: string | null; count: number } {
	const transcript = findTranscript(id, root);
	if (!transcript) return { answer: null, transcript: null, count: 0 };
	const all = answers(readFileSync(transcript, 'utf8'));
	return { answer: all.at(-1) ?? null, transcript, count: all.length };
}
