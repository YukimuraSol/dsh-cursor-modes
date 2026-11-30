#!/usr/bin/env node
/**
 * The runnable check for phase two: archive / list / restore against a temporary
 * DSH_HOME, with the real tar, so a broken order (delete before pack, overwrite
 * an existing directory, restore an unverified package) fails loudly.
 *
 * Run: node self-check-archive.mjs
 *
 * Covers:
 *   · dryRun leaves no trace at all (no sessions-archive, no manifest, no tar)
 *   · a real archive packs, verifies, removes the original, appends manifest
 *   · list returns exactly id / bytes / archivedAt / workspace
 *   · restore checks sha256, puts the directory back with identical bytes, and
 *     drops the package + manifest entry
 *   · the refusals still hold through the archive path: root dir name (①),
 *     live session (③), the caller itself (④), fresh log (⑤), and an id that is
 *     not a descendant (never touched)
 *   · olderThanDays filters without moving
 *
 * @module dsh-subagent-archive/self-check-archive
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archive, listArchived, restore, verifyTar } from './lib/archive.js';
import { archiveRoot, manifestPath, readManifest } from './lib/manifest.js';

const tempBase = (() => {
	const candidates = [tmpdir(), 'C:\\Users\\ASUS\\AppData\\Local\\Temp', 'C:\\Windows\\Temp'];
	for (const candidate of candidates) {
		if (typeof candidate !== 'string' || !candidate || /undefined|null|NaN/i.test(candidate)) continue;
		try {
			if (!statSync(candidate).isDirectory()) continue;
			return candidate;
		} catch {
			/* next candidate */
		}
	}
	throw new Error('no writable temp directory');
})();

const root = mkdtempSync(join(tempBase, 'sa-selfcheck-'));
process.env.DSH_HOME = root;
const ws = '--D-test-workspace--';
const old = new Date('2026-10-01T10:00:00+08:00');

/** One fake stored session: header + log file + directory. */
function addSession(id, header, { fresh = false } = {}) {
	const dir = join(root, 'sessions', ws, id);
	mkdirSync(dir, { recursive: true });
	const logPath = join(dir, 'session.v4.jsonl.zstd');
	writeFileSync(logPath, 'fake-session-log-' + id);
	const when = fresh ? new Date() : old;
	utimesSync(logPath, when, when);
	utimesSync(dir, when, when);
	return { header: { type: 'session', version: 4, id, cwd: 'D:\\test', createdAt: 1, ...header }, location: { path: logPath }, sizeBytes: statSync(logPath).size };
}

const snapshots = [
	addSession('me', { origin: 'root' }),
	addSession('child-1', { parentSession: 'me', origin: 'subagent', delegationDepth: 1 }),
	addSession('child-2', { parentSession: 'me', origin: 'subagent', delegationDepth: 1 }),
	addSession('session-root-1', { parentSession: 'me', origin: 'subagent', delegationDepth: 1 }),
	addSession('live-1', { parentSession: 'me', origin: 'subagent', delegationDepth: 1 }),
	addSession('fresh-1', { parentSession: 'me', origin: 'subagent', delegationDepth: 1 }, { fresh: true })
];
const persistence = { list: async () => snapshots };
/**
 * The official registry stand-in. It records every call together with whether
 * the session directory still existed at that moment, which is the one ordering
 * fact the archive path depends on.
 */
const calls = [];
let failArchiveFor = undefined;
let failUnarchiveFor = undefined;
const registry = {
	async archiveSession(id) {
		calls.push({ op: 'archive', id, dirExists: existsSync(join(root, 'sessions', ws, id)) });
		if (id === failArchiveFor) throw new Error('registry refused the archive mark');
	},
	async unarchiveSession(id) {
		calls.push({ op: 'unarchive', id });
		if (id === failUnarchiveFor) throw new Error('registry refused the unarchive');
	}
};
const base = { persistence, callerId: 'me', liveIds: new Set(['live-1']), registry };

// ⓪ without the official registry nothing is moved at all (the mark and the move
//    are one operation)
const noRegistry = await archive({ persistence, callerId: 'me', liveIds: new Set(), dryRun: false, ids: ['child-1'] });
assert.match(noRegistry.error, /workspace registry is not mounted/);
assert.equal(existsSync(join(root, 'sessions', ws, 'child-1')), true, 'a host without the registry moves nothing');
assert.equal(existsSync(archiveRoot()), false);

// ① dryRun (default) writes nothing at all
const dry = await archive({ ...base, dryRun: true });
assert.equal(dry.dryRun, true);
assert.equal(dry.candidateCount, 2, 'child-1 and child-2 are the only eligible sessions');
assert.equal(existsSync(archiveRoot()), false, 'dryRun must not create the archive directory');
assert.equal(existsSync(join(root, 'sessions', ws, 'child-1')), true);
const skippedDry = new Map(dry.skipped.map((item) => [item.id, item.reason]));
assert.match(skippedDry.get('session-root-1'), /^①/);
assert.match(skippedDry.get('live-1'), /^③/);
assert.match(skippedDry.get('fresh-1'), /^⑤/);

// olderThanDays filters too, without moving
const recent = await archive({ ...base, dryRun: true, olderThanDays: 3650 });
assert.equal(recent.candidateCount, 0);

// ② explicit ids outside the subtree are refused, not archived
const stranger = await archive({ ...base, dryRun: true, ids: ['me', 'not-a-session'] });
const refused = new Map(stranger.skipped.map((item) => [item.id, item.reason]));
assert.match(refused.get('me'), /^④/);
assert.match(refused.get('not-a-session'), /unknown session id/);
assert.equal(stranger.candidateCount, 0);

// ③ a real archive of one session: pack, verify, remove, manifest
const real = await archive({ ...base, dryRun: false, ids: ['child-1'] });
assert.equal(real.failed.length, 0, 'archive failed: ' + JSON.stringify(real.failed));
assert.equal(real.archived.length, 1);
const entry = real.archived[0];
assert.equal(entry.mark, 'archived', 'the report says the mark was written');
const markCall = calls.find((call) => call.op === 'archive' && call.id === 'child-1');
assert.equal(markCall !== undefined, true, 'archiveSession must be called');
assert.equal(markCall.dirExists, true, 'the mark must be written while the directory still exists (existence check)');
assert.equal(existsSync(entry.target), true, 'package must exist');
assert.equal(verifyTar(entry.target, 'child-1').ok, true, 'package must verify');
assert.equal(existsSync(join(root, 'sessions', ws, 'child-1')), false, 'original directory must be gone');
const manifest = readManifest();
assert.equal(manifest.length, 1);
assert.equal(manifest[0].id, 'child-1');
assert.match(manifest[0].sha256, /^[0-9a-f]{64}$/);
assert.equal(manifest[0].originalPath, join(root, 'sessions', ws, 'child-1'));
assert.equal(manifest[0].parentSession, 'me');

// ④ list reduces to four fields
const listed = listArchived();
assert.equal(listed.count, 1);
assert.deepEqual(Object.keys(listed.entries[0]).sort(), ['archivedAt', 'bytes', 'id', 'workspace']);

// ⑤ restore: sha256 checked, mark cleared, bytes identical, package AND record gone
const back = await restore({ ids: ['child-1'], registry });
assert.equal(back.failed.length, 0, 'restore failed: ' + JSON.stringify(back.failed));
assert.equal(back.restored.length, 1);
assert.equal(back.restored[0].mark, 'cleared');
assert.equal(calls.some((call) => call.op === 'unarchive' && call.id === 'child-1'), true, 'restore must clear the mark');
assert.equal(existsSync(join(root, 'sessions', ws, 'child-1', 'session.v4.jsonl.zstd')), true);
assert.equal(readFileSync(join(root, 'sessions', ws, 'child-1', 'session.v4.jsonl.zstd'), 'utf8'), 'fake-session-log-child-1');
assert.equal(existsSync(entry.target), false, 'package must be removed after a verified restore');
assert.equal(readManifest().length, 0, 'restore removes the record together with the package');
assert.equal(listArchived().count, 0, 'the manifest is the current inventory, not a history');
assert.match(back.note, /restart|index scan/);

// ⑥ restoring an id that is no longer archived is refused
assert.equal((await restore({ ids: ['child-1'], registry })).failed[0].reason, 'not in the archive manifest');

// ⑦ re-archiving after a restore works and produces exactly one record again
const rearchive = await archive({ ...base, dryRun: false, ids: ['child-1'] });
assert.equal(rearchive.archived.length, 1);
assert.equal(readManifest().length, 1);

// ⑧ restore refuses an unknown id
assert.equal((await restore({ ids: ['nope'], registry })).failed[0].reason, 'not in the archive manifest');
assert.equal((await restore({}, registry)).error !== undefined, true);
assert.match((await restore({ ids: ['child-1'] })).error, /workspace registry is not mounted/);

// ⑨ a corrupt package is detected before anything is written
const again = await archive({ ...base, dryRun: false, ids: ['child-2'] });
assert.equal(again.archived.length, 1);
const tar = again.archived[0].target;
const bytes = readFileSync(tar);
bytes[bytes.length - 1] ^= 0xff;
writeFileSync(tar, bytes);
const corrupt = await restore({ ids: ['child-2'], registry });
assert.match(corrupt.failed[0].reason, /sha256 mismatch/);
assert.equal(existsSync(join(root, 'sessions', ws, 'child-2')), false, 'corrupt package must not be extracted');
assert.equal(existsSync(manifestPath()), true);
assert.equal(readManifest().length, 2);

// ⑩ the mark is written before the delete, so a mark failure moves nothing:
//    the directory is still there, no package, no record
assert.equal((await restore({ ids: ['child-1'], registry })).failed.length, 0);
const manifestBefore = readManifest().length;
failArchiveFor = 'child-1';
const markFailed = await archive({ ...base, dryRun: false, ids: ['child-1'] });
failArchiveFor = undefined;
assert.equal(markFailed.archived.length, 0);
assert.match(markFailed.failed[0].reason, /registry refused the archive mark/);
assert.equal(existsSync(join(root, 'sessions', ws, 'child-1')), true, 'a failed mark leaves the session on disk');
assert.equal(readManifest().length, manifestBefore, 'a failed mark writes no record');

// ⑪ a mark that cannot be cleared rolls the unpack back: the session is never
//    on disk and still archived at the same time
const archivedAgain = await archive({ ...base, dryRun: false, ids: ['child-1'] });
assert.equal(archivedAgain.archived.length, 1);
failUnarchiveFor = 'child-1';
const clearFailed = await restore({ ids: ['child-1'], registry });
failUnarchiveFor = undefined;
assert.equal(clearFailed.restored.length, 0);
assert.match(clearFailed.failed[0].reason, /archive mark could not be cleared/);
assert.match(clearFailed.failed[0].reason, /unpack rolled back/);
assert.equal(existsSync(join(root, 'sessions', ws, 'child-1')), false, 'the unpacked copy must be removed again');
assert.equal(existsSync(archivedAgain.archived[0].target), true, 'the verified package stays');
assert.equal(readManifest().some((row) => row.id === 'child-1'), true, 'the record stays, so restore can be retried');
// and the retry works once the registry accepts it
assert.equal((await restore({ ids: ['child-1'], registry })).restored.length, 1);

rmSync(root, { recursive: true, force: true });
console.log('self-check-archive: all assertions passed (noRegistry, dryRun, pack→verify→mark→delete, manifest, list, restore+sha256+unmark, refusals, corrupt package, mark failure moves nothing, unmark failure rolls back)');
