// The label of the Rex pane a Pi runs in: `<project> · <Pi session name>`.
//
// Rex's Activity sidebar titles each row with the pane's label, falling back to its folder, and puts the
// Rex session's name under it (measured 2026-11-29: renaming the tab changed nothing; labelling the
// pane did). Shay wants the project and the Pi session's name first, set by Pi itself rather than by an
// agent, so Pi labels its own pane when it starts and whenever its session is renamed, and clears the
// label when it exits so the shell left behind falls back to its folder again.
//
// Project first: the sidebar cuts long titles with "…", and the project is the short, stable part.
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

/** Pure: the pane label for a project and an optional Pi session name. */
export function paneLabel(project: string, sessionName: string | undefined): string {
	const name = sessionName?.replace(/\s+/g, ' ').trim();
	return name ? `${project} · ${name}` : project;
}

/** The project a folder belongs to: its Git checkout's folder name, or the folder's own name outside Git. */
export function projectOf(cwd: string): string {
	const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true });
	return basename(top.status === 0 && top.stdout.trim() ? top.stdout.trim() : cwd);
}
