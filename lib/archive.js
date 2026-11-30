/**
 * `archive`, `list`, `restore`: move a finished subagent session into one tar
 * per session, and put it back.
 *
 * The candidate set is never "the workspace". It is exactly the calling
 * session's descendants (the same `descendantsOf` the scan uses), so a tool call
 * cannot reach a session this caller did not delegate. There is no scope switch.
 *
 * The move is four steps and every one of them can refuse:
 *
 *   ① build the candidate list from the caller's descendants — five refusals
 *      run per candidate, in `guards.js`, and a refusal is reported by name
 *   ② `tar -cf <out>.tar -C <parent> <dirname>` (Windows bsdtar, 30 s, no
 *      third-party compression library — the log is already zstd, packing is
 *      for moving, not for shrinking)
 *   ③ verify the package structurally (first member is the session directory,
 *      total member bytes > 0) and hash it (sha256, stored in the manifest)
 *   ④ only then remove the original directory
 *
 * If any of ②–④ fails, the original directory is left in place and the id is
 * reported in `failed`. Nothing is ever deleted before a verified package owns
 * its bytes.
 *
 * `dryRun` defaults to true at the tool layer and is honoured here: with it on,
 * this module reads directories but opens nothing for writing — no archive dir,
 * no manifest, no tar.
 *
 * ## The archive mark: the official API, never the file
 *
 * Archiving a child does not erase it from the parent's conversation: the
 * subagent cards come from the parent's own durable catalog projection
 * (dsh-subagent lib/types/catalog.js, "Parent-owned durable subagent catalog
 * events"). What hides a Session everywhere the UI and the listing tools show
 * it is the workspace registry's archive set, so this module asks the registry
 * for it through the supported entry points — `workspaceRegistry.archiveSession`
 * and `workspaceRegistry.unarchiveSession` (dsh-workspace lib/index.js:526-568,
 * service key `workspaceRegistry`) — and never writes that state itself: a
 * second writer racing dsh-archive-manager would lose one of the two updates.
 * It never edits workspace.json.
 *
 * Mark and move are ONE operation. The mark is written while the session
 * directory still exists, because `archiveSession` checks existence through
 * `sessionKnown` (dsh-workspace lib/index.js:620-625), whose fallback is a
 * fresh persistence listing that a deleted directory no longer appears in; a
 * directory that cannot be removed afterwards rolls the mark back. `restore`
 * is the mirror: unpack and verify the bytes first, then clear the mark, and a
 * mark that cannot be cleared puts the directory back from the verified
 * package, so the two halves never split.
 *
 * @module dsh-subagent-archive/archive
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { dirBytes, listSessionDirs } from './layout.js';
import { firstRefusal, refuseRootByDirName } from './guards.js';
import { descendantsOf, headersOf } from './scan.js';
import { archiveRoot, isoLocal, monthKeyOf, readManifest, tarPathFor, writeManifest } from './manifest.js';

const MB = 1048576;
const DAY_MS = 86400000;
/** Per-package timeout for tar, as specified: a stuck tar must not hang a tool call. */
export const TAR_TIMEOUT_MS = 30000;

/** sha256 of a file, streamed so a 348 MB package is not held in memory. */
function sha256File(path) {
	const hash = createHash('sha256');
	const fd = openSync(path, 'r');
	try {
		const buffer = Buffer.alloc(1 << 20);
		let read;
		while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest('hex');
}

/** Last write of the session log, else of the newest file in its directory. */
function lastWriteOf(logPath, dir) {
	if (typeof logPath === 'string' && logPath !== '') {
		try {
			return statSync(logPath).mtimeMs;
		} catch {
			/* fall through to the directory */
		}
	}
	let newest = Number.NaN;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return newest;
	}
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		try {
			const mtime = statSync(join(dir, entry.name)).mtimeMs;
			if (!Number.isFinite(newest) || mtime > newest) newest = mtime;
		} catch {
			/* a file that vanished mid-check contributes nothing */
		}
	}
	return newest;
}

/**
 * Structural verification of a freshly written package, without spawning tar a
 * second time: the first 512-byte header must name the session directory, and
 * the member sizes recorded in the headers must add up to more than zero.
 *
 * @param path - the tar file.
 * @param dirName - the session directory name packed into it.
 */
export function verifyTar(path, dirName) {
	let fd;
	try {
		const size = statSync(path).size;
		if (size < 1024) return { ok: false, reason: 'tar is ' + size + ' bytes: no member was written' };
		fd = openSync(path, 'r');
		const block = Buffer.alloc(512);
		if (readSync(fd, block, 0, 512, 0) !== 512) return { ok: false, reason: 'tar header truncated' };
		if (block.every((b) => b === 0)) return { ok: false, reason: 'first tar block is empty' };
		const name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
		if (name !== dirName && !name.startsWith(dirName + '/')) {
			return { ok: false, reason: 'first member is "' + name + '", expected "' + dirName + '/…"' };
		}
		let offset = 0;
		let total = 0;
		let members = 0;
		while (offset + 512 <= size) {
			if (readSync(fd, block, 0, 512, offset) !== 512) break;
			if (block.every((b) => b === 0)) break;
			const octal = block.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
			const memberSize = Number.parseInt(octal || '0', 8);
			members += 1;
			if (Number.isFinite(memberSize) && memberSize > 0) total += memberSize;
			offset += 512 + (Number.isFinite(memberSize) ? Math.ceil(memberSize / 512) * 512 : 0);
		}
		if (members === 0) return { ok: false, reason: 'no tar member headers parsed' };
		if (total === 0) return { ok: false, reason: 'every member in the tar is empty' };
		return { ok: true, members, bytes: total };
	} catch (error) {
		return { ok: false, reason: String(error?.message ?? error) };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* already closed */
			}
		}
	}
}

/** Why an explicitly named id was not a candidate, in the guards' own voice. */
function outOfScopeReason(id, callerId, liveIds, headers) {
	if (id === callerId) return '④ session is the caller itself';
	if (liveIds.has(id)) return '③ session is loaded in this process (a live agent): it may still be writing, refused';
	// A root session named `session-<uuid>` is refused by ① even when it is not a
	// descendant: that is the strongest reason and the one the operator expects.
	const rootRefusal = refuseRootByDirName(id);
	if (rootRefusal !== undefined) return rootRefusal;
	if (headers.has(id)) {
		return 'not a descendant of the calling session: the scope is exactly the caller\'s own subtree, so this session is never touched';
	}
	return 'unknown session id in this instance (no header, no directory): nothing to archive';
}

/** Round bytes to the MB figure the operator reads. */
function mb(bytes) {
	return Math.round((bytes / MB) * 10) / 10;
}

/**
 * Archive the caller's eligible descendant sessions.
 *
 * @param options - `{ persistence, callerId, liveIds, olderThanDays, keepLatest, ids, dryRun }`.
 * @returns the report described in the plugin's README.
 */
export async function archive(options) {
	const { persistence, callerId, liveIds, olderThanDays, keepLatest, ids, registry } = options;
	const dryRun = options.dryRun !== false;
	if (typeof callerId !== 'string' || callerId === '') {
		return { error: 'archive needs the calling session id (exec.agent was undefined): the descendant set is the scope' };
	}
	// The mark and the move are one operation, so a host without the official
	// registry moves nothing: reporting candidates it could never mark would be
	// the half state this plugin exists to avoid.
	if (typeof registry?.archiveSession !== 'function' || typeof registry?.unarchiveSession !== 'function') {
		return {
			error: 'the workspace registry is not mounted in this host (ctx.get("workspaceRegistry") exposes no archiveSession/unarchiveSession): '
				+ 'the archive mark cannot be written, so nothing is moved'
		};
	}
	const now = Date.now();
	const headers = await headersOf(persistence);
	if (headers.size === 0) {
		return {
			dryRun,
			error: 'no readable session headers: lineage is unavailable, so nothing is considered'
		};
	}

	const descendants = descendantsOf(headers, callerId);
	const explicit = Array.isArray(ids) && ids.length > 0 ? new Set(ids.map(String)) : undefined;
	const dirById = new Map();
	for (const entry of listSessionDirs()) dirById.set(entry.id, entry);

	const report = {
		dryRun,
		considered: 0,
		skipped: [],
		archived: [],
		failed: [],
		freedBytes: 0
	};
	if (dryRun) {
		report.wouldArchive = [];
		report.note = 'dry run: directories were inspected, nothing was written, moved or deleted. Pass dryRun:false to actually archive.';
	}

	// Explicitly named ids outside the caller's subtree are reported (and refused
	// with the real reason), never silently dropped and never archived: the scope
	// stays exactly the caller's descendants.
	if (explicit) {
		for (const id of explicit) {
			if (!descendants.has(id)) report.skipped.push({ id, reason: outOfScopeReason(id, callerId, liveIds, headers) });
		}
	}

	let candidates = [];
	for (const id of descendants) {
		if (explicit && !explicit.has(id)) continue;
		report.considered += 1;
		const entry = dirById.get(id);
		if (entry === undefined) {
			report.skipped.push({ id, reason: 'no session directory on disk (already archived, or not stored by this instance)' });
			continue;
		}
		const known = headers.get(id);
		const mtimeMs = lastWriteOf(known?.path, entry.dir);
		const refusal = firstRefusal(
			{ id, dirName: basename(entry.dir), header: known?.header, mtimeMs },
			{ callerId, liveIds, now }
		);
		if (refusal !== undefined) {
			report.skipped.push({ id, reason: refusal });
			continue;
		}
		if (Number.isFinite(olderThanDays) && olderThanDays > 0 && now - mtimeMs < olderThanDays * DAY_MS) {
			report.skipped.push({ id, reason: 'written less than ' + olderThanDays + ' day(s) ago (olderThanDays): left in place' });
			continue;
		}
		candidates.push({
			id,
			dir: entry.dir,
			workspace: entry.workspace,
			header: known.header,
			mtimeMs,
			bytes: dirBytes(entry.dir)
		});
	}

	if (Number.isFinite(keepLatest) && keepLatest > 0 && candidates.length > keepLatest) {
		const newest = [...candidates].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, keepLatest);
		const keep = new Set(newest.map((c) => c.id));
		for (const c of newest) {
			report.skipped.push({ id: c.id, reason: 'kept in place as one of the most recent ' + keepLatest + ' (keepLatest)' });
		}
		candidates = candidates.filter((c) => !keep.has(c.id));
	}

	if (dryRun) {
		report.wouldArchive = candidates.map((c) => ({
			id: c.id,
			workspace: c.workspace,
			bytes: c.bytes,
			wouldFreeMB: mb(c.bytes)
		}));
		report.candidateBytes = candidates.reduce((sum, c) => sum + c.bytes, 0);
		report.wouldFreeMB = mb(report.candidateBytes);
		report.candidateCount = candidates.length;
		return report;
	}

	let entries;
	try {
		entries = readManifest();
	} catch (error) {
		// Never move a file whose archive cannot be recorded: an unreadable
		// manifest is reported instead of being replaced.
		return { ...report, error: 'archive manifest is unreadable, refusing to move anything: ' + String(error?.message ?? error) };
	}

	for (const candidate of candidates) {
		const archivedAt = isoLocal(new Date());
		const targetDir = join(archiveRoot(), monthKeyOf(archivedAt), candidate.workspace);
		const target = join(targetDir, candidate.id + '.tar');
		// Whether the official mark is currently written for this candidate; the
		// catch clause needs it to keep the two halves together.
		let marked = false;
		try {
			mkdirSync(targetDir, { recursive: true });
			if (existsSync(target)) throw new Error('package already exists, refusing to overwrite: ' + target);

			// ② pack
			const packed = spawnSync('tar', ['-cf', target, '-C', dirname(candidate.dir), basename(candidate.dir)], {
				timeout: TAR_TIMEOUT_MS,
				windowsHide: true,
				encoding: 'utf8'
			});
			if (packed.error) throw new Error('tar could not run: ' + String(packed.error.message ?? packed.error));
			if (packed.status !== 0) {
				throw new Error('tar exited with ' + packed.status + ': ' + String(packed.stderr ?? '').trim().slice(0, 300));
			}

			// ③ verify before the original may go
			const verified = verifyTar(target, basename(candidate.dir));
			if (!verified.ok) throw new Error('package verification failed: ' + verified.reason);
			const sha256 = sha256File(target);

			// ④ the official archive mark, written while the directory still exists:
			//    the registry checks existence, and its fallback listing cannot see
			//    a directory that is already gone. Re-archiving an id that is
			//    already marked resolves without writing.
			await registry.archiveSession(candidate.id);
			marked = true;

			// ⑤ the package owns the bytes now: remove the original
			rmSync(candidate.dir, { recursive: true, force: true });
			if (existsSync(candidate.dir)) throw new Error('session directory still exists after removal: ' + candidate.dir);

			// One record per id: re-archiving a session that was archived and
			// restored before replaces its historical record instead of growing
			// duplicates.
			const previous = entries.findIndex((entry) => entry.id === candidate.id);
			if (previous >= 0) entries.splice(previous, 1);
			entries.push({
				id: candidate.id,
				workspace: candidate.workspace,
				cwd: candidate.header?.cwd ?? '',
				createdAt: candidate.header?.createdAt ?? null,
				parentSession: candidate.header?.parentSession ?? null,
				bytes: candidate.bytes,
				sha256,
				archivedAt,
				originalPath: candidate.dir
			});
			writeManifest(entries);
			report.archived.push({ id: candidate.id, bytes: candidate.bytes, target, mark: 'archived' });
			report.freedBytes += candidate.bytes;
		} catch (error) {
			// Never leave half an operation: while the directory is still on disk
			// the mark is rolled back, so a failed archive is "nothing moved"
			// rather than "files moved, still listed". A directory that is gone
			// keeps its mark: the archive itself completed (the manifest write is
			// what failed) and dropping the mark would leave a session that is
			// neither on disk nor archived.
			const stillOnDisk = existsSync(candidate.dir);
			let rollback = '';
			if (marked && stillOnDisk) {
				try {
					await registry.unarchiveSession(candidate.id);
					rollback = ' (archive mark rolled back)';
				} catch (unmarkError) {
					rollback = ' (archive mark rollback FAILED: ' + String(unmarkError?.message ?? unmarkError) + ')';
				}
			}
			report.failed.push({ id: candidate.id, reason: String(error?.message ?? error) + rollback });
			// If the package was written but the original survived, drop the
			// package so disk and manifest keep describing the same state.
			if (existsSync(target) && stillOnDisk) {
				try {
					rmSync(target, { force: true });
				} catch {
					/* leaving it is harmless: it is not in the manifest */
				}
			}
		}
	}
	report.freedMB = mb(report.freedBytes);
	return report;
}

/**
 * Read the manifest, reduced to the four facts a session list needs.
 *
 * A record exists only while its package does: `restore` removes both together,
 * so the manifest is the CURRENT archive inventory, not an archive history.
 *
 * @returns `{ count, entries }` with id / bytes / archivedAt / workspace.
 */
export function listArchived() {
	let entries;
	try {
		entries = readManifest();
	} catch (error) {
		return { error: 'archive manifest is unreadable: ' + String(error?.message ?? error) };
	}
	return {
		count: entries.length,
		entries: entries.map((entry) => ({
			id: entry.id,
			bytes: entry.bytes,
			archivedAt: entry.archivedAt,
			workspace: entry.workspace
		}))
	};
}

/**
 * Put sessions back where they came from.
 *
 * Verification order matters: the package's sha256 is checked against the
 * manifest BEFORE anything is written, and an existing original directory is
 * never overwritten. A package whose hash does not match is reported as corrupt
 * and left untouched. The archive mark is cleared through the official registry
 * only after the unpacked bytes match the manifest again; a mark that cannot be
 * cleared removes the unpacked copy, so disk and mark never disagree.
 *
 * The kernel does not see the restored directory until it rescans: this process
 * keeps its in-memory catalog, so the tool says so in `note` instead of letting
 * the operator think restore failed.
 *
 * @param options - `{ ids }`.
 */
export async function restore(options) {
	const ids = Array.isArray(options?.ids) ? options.ids.map(String) : [];
	if (ids.length === 0) return { error: 'restore needs ids: the session ids to put back' };
	const registry = options?.registry;
	// Unpacking without clearing the mark would leave the session on disk and
	// hidden — the state this plugin exists to prevent — so nothing is unpacked
	// without the official entry point.
	if (typeof registry?.unarchiveSession !== 'function') {
		return {
			error: 'the workspace registry is not mounted in this host (ctx.get("workspaceRegistry") exposes no unarchiveSession): '
				+ 'the archive mark cannot be cleared, so nothing is unpacked'
		};
	}
	let entries;
	try {
		entries = readManifest();
	} catch (error) {
		return { error: 'archive manifest is unreadable: ' + String(error?.message ?? error) };
	}
	const restored = [];
	const failed = [];
	const packages = [];
	let changed = false;
	for (const id of ids) {
		const index = entries.findIndex((entry) => entry.id === id);
		if (index < 0) {
			failed.push({ id, reason: 'not in the archive manifest' });
			continue;
		}
		const entry = entries[index];
		const target = tarPathFor(entry.workspace, entry.id, entry.archivedAt);
		if (!existsSync(target)) {
			failed.push({ id, reason: 'package missing on disk: ' + target });
			continue;
		}
		const sha256 = sha256File(target);
		if (sha256 !== entry.sha256) {
			failed.push({
				id,
				reason: 'sha256 mismatch: the package is corrupt or was modified (manifest ' + String(entry.sha256).slice(0, 12)
					+ '…, file ' + sha256.slice(0, 12) + '…); nothing was written'
			});
			continue;
		}
		if (existsSync(entry.originalPath)) {
			failed.push({ id, reason: 'original directory already exists, refusing to overwrite: ' + entry.originalPath });
			continue;
		}
		mkdirSync(dirname(entry.originalPath), { recursive: true });
		const unpacked = spawnSync('tar', ['-xf', target, '-C', dirname(entry.originalPath)], {
			timeout: TAR_TIMEOUT_MS,
			windowsHide: true,
			encoding: 'utf8'
		});
		if (unpacked.error || unpacked.status !== 0) {
			failed.push({
				id,
				reason: 'tar -xf failed: ' + String(unpacked.error?.message ?? 'exit ' + unpacked.status) + ' '
					+ String(unpacked.stderr ?? '').trim().slice(0, 200)
			});
			continue;
		}
		const bytes = dirBytes(entry.originalPath);
		if (bytes !== entry.bytes) {
			failed.push({
				id,
				reason: 'restored ' + bytes + ' bytes but the manifest recorded ' + entry.bytes
					+ '; the directory is left in place for inspection, the package is kept'
			});
			continue;
		}
		// Clear the official archive mark only now that the bytes are back and
		// verified. A mark that cannot be cleared is not left behind half-done:
		// the restored copy goes away (the verified package still owns those
		// bytes) and the record stays, so the next restore can try again.
		try {
			await registry.unarchiveSession(id);
		} catch (error) {
			let rollback = '';
			try {
				rmSync(entry.originalPath, { recursive: true, force: true });
				rollback = 'unpack rolled back, the package and its record are intact';
			} catch (removeError) {
				rollback = 'unpack rollback FAILED (' + String(removeError?.message ?? removeError) + '): the directory is back and still marked archived';
			}
			failed.push({
				id,
				reason: 'the archive mark could not be cleared: ' + String(error?.message ?? error) + '; ' + rollback
			});
			continue;
		}
		// The record is removed together with the package: once the tar is gone a
		// record would point at nothing, so the manifest only ever describes what is
		// CURRENTLY archived. It is a live inventory, not an archive history — the
		// restored directory itself is the evidence that the session came back.
		entries.splice(index, 1);
		changed = true;
		packages.push(target);
		restored.push({ id, bytes, path: entry.originalPath, sha256, mark: 'cleared' });
	}
	if (changed) {
		try {
			writeManifest(entries);
			for (const target of packages) {
				try {
					rmSync(target, { force: true });
				} catch {
					/* the manifest no longer names it; a leftover package is only disk */
				}
			}
		} catch (error) {
			return {
				restored,
				failed,
				error: 'directories are back on disk, but the manifest could not be rewritten: ' + String(error?.message ?? error)
			};
		}
	}
	return {
		restored,
		failed,
		note: 'restored directories are on disk, but this kernel only sees them after a restart or the next index scan: the session list and session search are NOT updated yet'
	};
}
