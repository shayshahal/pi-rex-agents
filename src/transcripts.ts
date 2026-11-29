// An agent's answer, read from the transcript it writes itself, never from its screen: Pi and Claude
// Code draw full-screen TUIs whose scrollback is not the answer. The parent picks the session id
// when it starts the agent, so it knows which file to read.
//   Pi:     <agent dir>/sessions/<cwd slug>/<timestamp>_<session id>.jsonl
//   Claude: <config dir>/projects/<cwd slug>/<session id>.jsonl
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type AgentKind = 'pi' | 'claude';

/** The directories each agent writes its transcripts under, honouring their own overrides. */
export function transcriptRoot(kind: AgentKind, env: NodeJS.ProcessEnv = process.env): string {
	if (kind === 'pi') return join(env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), 'sessions');
	return join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
}

/** The transcript of session `id`, searched one directory deep under the agent's root; null if not written yet. */
export function findTranscript(kind: AgentKind, id: string, root = transcriptRoot(kind)): string | null {
	if (!existsSync(root)) return null;
	const matches = (file: string) => kind === 'pi' ? file.endsWith(`_${id}.jsonl`) : file === `${id}.jsonl`;
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const hit = readdirSync(join(root, dir.name)).find(matches);
		if (hit) return join(root, dir.name, hit);
	}
	return null;
}

type Content = string | readonly { type?: string; text?: string }[] | undefined;
const textOf = (content: Content): string =>
	typeof content === 'string' ? content : (content ?? []).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');

/** Pure: the last answer in a transcript's JSONL text, or null when the agent has not answered yet. */
export function lastAnswer(kind: AgentKind, jsonl: string): string | null {
	const entries: unknown[] = [];
	for (const line of jsonl.split('\n')) {
		if (!line.trim()) continue;
		try { entries.push(JSON.parse(line)); } catch { /* the last line may be mid-write; the rest still count */ }
	}
	if (kind === 'pi') {
		// Pi: { type: 'message', message: { role: 'assistant', content: [...] } }; the final message holds the answer.
		for (let i = entries.length - 1; i >= 0; i--) {
			const m = (entries[i] as { message?: { role?: string; content?: Content } }).message;
			if (m?.role === 'assistant' && textOf(m.content).trim()) return textOf(m.content).trim();
		}
		return null;
	}
	// Claude: one entry per content block, { type: 'assistant', message: { id, content } }. The answer is
	// every text block of the last assistant message that has text.
	type ClaudeEntry = { type?: string; message?: { id?: string; content?: Content } };
	const assistant = (entries as ClaudeEntry[]).filter((e) => e.type === 'assistant' && e.message);
	const last = [...assistant].reverse().find((e) => textOf(e.message?.content).trim());
	if (!last) return null;
	const id = last.message?.id;
	const parts = id ? assistant.filter((e) => e.message?.id === id) : [last];
	return parts.map((e) => textOf(e.message?.content)).filter((t) => t.trim()).join('\n').trim();
}

/** Pure: how many answers a transcript holds (Pi: assistant messages with text; Claude: distinct
 * assistant message ids with text). A prompt has run once this grows. */
export function answerCount(kind: AgentKind, jsonl: string): number {
	const ids = new Set<string>();
	let pi = 0;
	for (const line of jsonl.split(/\n/)) {
		if (!line.trim()) continue;
		let e: { type?: string; message?: { role?: string; id?: string; content?: Content } };
		try { e = JSON.parse(line); } catch { continue; /* mid-write */ }
		if (kind === 'pi' && e.message?.role === 'assistant' && textOf(e.message.content).trim()) pi++;
		if (kind === 'claude' && e.type === 'assistant' && textOf(e.message?.content).trim()) ids.add(e.message?.id ?? line);
	}
	return kind === 'pi' ? pi : ids.size;
}

/** The last answer of session `id`, or null when there is no transcript or no answer yet. */
export function readAnswer(kind: AgentKind, id: string, root?: string): { answer: string | null; transcript: string | null; count: number } {
	const transcript = findTranscript(kind, id, root);
	if (!transcript) return { answer: null, transcript: null, count: 0 };
	const text = readFileSync(transcript, 'utf8');
	return { answer: lastAnswer(kind, text), transcript, count: answerCount(kind, text) };
}
