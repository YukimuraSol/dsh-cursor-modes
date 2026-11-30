/**
 * The archive manifest: one JSON array at
 * `<DSH_HOME>/sessions-archive/manifest.json`.
 *
 * One entry per archived session, exactly the fields an operator needs to find
 * the package again:
 *
 *   id / workspace / cwd / createdAt / parentSession / bytes / sha256 /
 *   archivedAt / originalPath
 *
 * `tarPathFor` reconstructs the package path from the entry alone
 * (`<month of archivedAt>/<workspace>/<id>.tar`), so no absolute package path
 * has to be stored — moving `sessions-archive` as a whole keeps working.
 *
 * Writes are atomic (temp file + rename): a crash leaves either the old manifest
 * or the new one, never half of one. A corrupt manifest is reported, never
 * overwritten silently.
 *
 * @module dsh-subagent-archive/manifest
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Directory name of the archive, directly under DSH_HOME. */
export const ARCHIVE_ROOT_NAME = 'sessions-archive';

/** `<DSH_HOME>/sessions-archive`. */
export function archiveRoot() {
	const home = process.env.DSH_HOME;
	if (!home) throw new Error('DSH_HOME is not set; cannot locate the archive directory');
	return join(home, ARCHIVE_ROOT_NAME);
}

/** `<DSH_HOME>/sessions-archive/manifest.json`. */
export function manifestPath() {
	return join(archiveRoot(), 'manifest.json');
}

/**
 * The one cache: `{ path, mtimeMs, size, rows }`.
 *
 * A MISS costs one stat + the file read; a HIT costs only the stat. mtime + size
 * is the invalidation rule, deliberately with NO TTL: the archive action itself
 * moves mtime, so a time window would hand list_agents a pre-archive set between
 * two archive calls. `writeManifest` clears the entry, so this process never even
 * waits for mtime.
 */
const CACHE = { path: '', mtimeMs: -1, size: -1, rows: [] };

/**
 * How the reads were answered: `fileReads` is the expensive count (readFileSync
 * + JSON.parse), `cacheHits` is a stat that answered without touching the file.
 * Exported for the self-check; the wrap's `cached:` log flag rides the same
 * verdict ({@link readManifestInfo}).
 */
export const manifestReadStats = { fileReads: 0, cacheHits: 0, statCalls: 0 };

/**
 * Read the manifest AND say whether the cache answered. A missing file is an
 * empty archive, not an error.
 *
 * @param path - manifest path (tests pass a temp one).
 * @returns `{ rows, cached }`.
 */
export function readManifestInfo(path = manifestPath()) {
	let stat;
	try {
		manifestReadStats.statCalls++;
		stat = statSync(path);
	} catch {
		CACHE.path = '';
		return { rows: [], cached: false };
	}
	if (CACHE.path === path && CACHE.mtimeMs === stat.mtimeMs && CACHE.size === stat.size) {
		manifestReadStats.cacheHits++;
		return { rows: CACHE.rows, cached: true };
	}
	manifestReadStats.fileReads++;
	const parsed = JSON.parse(readFileSync(path, 'utf8'));
	if (!Array.isArray(parsed)) throw new Error('manifest is not a JSON array: ' + path);
	CACHE.path = path;
	CACHE.mtimeMs = stat.mtimeMs;
	CACHE.size = stat.size;
	CACHE.rows = parsed;
	return { rows: parsed, cached: false };
}

/**
 * Read the manifest. A missing file is an empty archive, not an error.
 *
 * Cached — see {@link readManifestInfo}. The returned array is the cached one:
 * the only writers in this package mutate it and then call `writeManifest`, which
 * clears the entry, so a read can never see an unwritten edit.
 *
 * @param path - manifest path (tests pass a temp one).
 * @returns the entry array.
 */
export function readManifest(path = manifestPath()) {
	return readManifestInfo(path).rows;
}

/**
 * Replace the manifest atomically.
 *
 * @param entries - the full entry array.
 * @param path - manifest path.
 */
export function writeManifest(entries, path = manifestPath()) {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = path + '.tmp-' + process.pid;
	writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n');
	renameSync(tmp, path);
	CACHE.path = '';
	CACHE.rows = [];
}

/** `YYYY-MM` of a timestamp, in local time. */
export function monthKeyOf(when) {
	const date = when instanceof Date ? when : new Date(when);
	if (Number.isNaN(date.getTime())) return monthKeyOf(new Date());
	const pad = (n) => String(n).padStart(2, '0');
	return date.getFullYear() + '-' + pad(date.getMonth() + 1);
}

/** Local ISO-8601 with the machine's offset, e.g. `2026-11-22T11:30:00+08:00`. */
export function isoLocal(when = new Date()) {
	const date = when instanceof Date ? when : new Date(when);
	const pad = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
	const offsetMinutes = -date.getTimezoneOffset();
	const sign = offsetMinutes >= 0 ? '+' : '-';
	return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
		+ 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
		+ sign + pad(Math.trunc(offsetMinutes / 60)) + ':' + pad(offsetMinutes % 60);
}

/**
 * Package path for one archived session, reconstructed from its manifest entry.
 *
 * @param workspace - workspace key.
 * @param id - session id.
 * @param archivedAt - the entry's `archivedAt`.
 * @param root - archive root (tests pass a temp one).
 */
export function tarPathFor(workspace, id, archivedAt, root = archiveRoot()) {
	return join(root, monthKeyOf(archivedAt), workspace, id + '.tar');
}
