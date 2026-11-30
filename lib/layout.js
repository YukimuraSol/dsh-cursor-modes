/**
 * On-disk session layout, read-only.
 *
 * The persistence backend lays sessions out as
 * `<DSH_HOME>/sessions/<workspaceKey>/<sessionId>/session.v<N>.jsonl.zstd`
 * (see @deepseek-ai/dsh-session-persistence-jsonl lib/index.js: projectKey :880,
 * sessionDir :919). The workspace key is LOSSY (separators collapse to one '-'),
 * so it is never recomputed from a cwd: the key is read back off the path the
 * backend already handed us, `dirname(dirname(logPath)).basename`.
 *
 * Nothing here writes. Every function is a pure read of a directory entry.
 *
 * @module dsh-subagent-archive/layout
 */
import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** A root session directory is named `session-<uuid>`; a subagent's is a bare uuid. */
export const ROOT_SESSION_PREFIX = 'session-';

/** Absolute sessions root for this instance. */
export function sessionsRoot() {
	const home = process.env.DSH_HOME;
	if (!home) throw new Error('DSH_HOME is not set; cannot locate the sessions directory');
	return join(home, 'sessions');
}

/** The workspace key a session log path lives under. */
export function workspaceKeyOf(logPath) {
	return basename(dirname(dirname(logPath)));
}

/** Whether one session directory name marks a root (top-level) session. */
export function isRootSessionDir(name) {
	return name.startsWith(ROOT_SESSION_PREFIX);
}

/**
 * Every session directory on disk, one level under its workspace key.
 *
 * Depth is fixed at two: `sessions/<key>/<id>`. There is no recursive walk —
 * the layout has no deeper level and a walk would stat the whole tree.
 *
 * @returns `{ workspace, id, dir }` per session directory, in directory order.
 */
export function listSessionDirs(root = sessionsRoot()) {
	const out = [];
	let workspaces;
	try {
		workspaces = readdirSync(root, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const ws of workspaces) {
		if (!ws.isDirectory()) continue;
		const wsDir = join(root, ws.name);
		let entries;
		try {
			entries = readdirSync(wsDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			out.push({ workspace: ws.name, id: entry.name, dir: join(wsDir, entry.name) });
		}
	}
	return out;
}

/**
 * Bytes of every file inside one session directory.
 *
 * Counts the whole directory, not just the current log artifact: a session
 * directory also holds `.bak-*` copies and stray `.txt` notes, and the figure
 * the operator compares against (`886.5 MB` root / `1667.2 MB` subagent) is
 * the directory total.
 *
 * @param dir - absolute session directory.
 * @returns total bytes, or 0 when the directory cannot be read.
 */
export function dirBytes(dir) {
	let total = 0;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		try {
			total += statSync(join(dir, entry.name)).size;
		} catch {
			/* a file removed mid-scan contributes nothing; the scan is a snapshot, not a lock */
		}
	}
	return total;
}
