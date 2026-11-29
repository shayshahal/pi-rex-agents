// Pi extension: keeps the Rex pane Pi runs in labelled `<project> · <Pi session name>` (src/pane-label.ts
// says why). Only Pi's interactive mode owns its pane: `pi -p` run from another program's pane inherits
// that pane's REX_BLOCK and must not relabel it.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { rexCli, type RexPort } from './src/rex-cli.ts';
import { paneLabel, projectOf } from './src/pane-label.ts';

type Ctx = { cwd: string; mode?: string };

export function paneLabelExtension(rex: RexPort, block: string) {
	return (pi: Pick<ExtensionAPI, 'on' | 'getSessionName'>) => {
		let project: string | null = null;
		let last: string | null = null;
		const label = (text: string) => {
			if (text === last) return;
			last = text;
			// A label that fails to apply only costs the sidebar title; never fail Pi over it.
			rex.run(['block', 'rename', block, text]).catch(() => { last = null; });
		};
		pi.on('session_start', (_event, ctx: Ctx) => {
			if (ctx.mode !== undefined && ctx.mode !== 'tui') return;
			project = projectOf(ctx.cwd);
			label(paneLabel(project, pi.getSessionName()));
		});
		pi.on('session_info_changed', (event) => {
			if (project) label(paneLabel(project, event.name));
		});
		pi.on('session_shutdown', async () => {
			if (!project) return;
			project = null;
			last = null;
			// An empty label returns the pane to Rex's default, its folder.
			await rex.run(['block', 'rename', block, '']).catch(() => {});
		});
	};
}

export default function rexPaneLabel(pi: ExtensionAPI): void {
	const block = process.env.REX_BLOCK;
	if (!block) return; // only a Rex pane has a label to set
	paneLabelExtension(rexCli, block)(pi);
}
