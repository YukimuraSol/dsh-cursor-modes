/**
 * Local incremental codebase search (`codebase_search`) for `dsh-cursor-modes`.
 *
 * Uses Node 24's built-in `node:sqlite` (DatabaseSync + FTS5 + BM25) with zero
 * third-party dependencies. Index databases are stored under
 * `<DSH_HOME>/code-intel-cache/<sha1(root)>.sqlite` so user workspaces stay clean.
 *
 * @module dsh-cursor-modes/codebase-index
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defineTool } from '@deepseek-ai/dsh-tools';

const INDEXABLE_EXTS = new Set([
	'.js', '.mjs', '.cjs', '.jsx',
	'.ts', '.tsx', '.py', '.go', '.rs', '.java',
	'.md', '.json', '.yml', '.yaml', '.css', '.html'
]);

// Build output and dependency dirs: skipped at ANY depth, everywhere.
const BUILD_DIRS = new Set([
	'.git', 'node_modules', 'dist', 'out', 'build', 'coverage',
	'__pycache__', '.next', '.turbo', '.cache', '.plugin-manager'
]);

// DSH instance runtime/data dirs: skipped ONLY when the search root is DSH_HOME
// (or an ancestor of it). A normal project may legitimately own a `logs/` or
// `sessions/` source directory, and skipping those by name alone made their code
// silently unsearchable -- no error, just missing hits.
const DSH_RUNTIME_DIRS = new Set([
	'.dsh-launcher-plugin-bodies', 'code-intel-cache', 'rewind-snapshots',
	'merge-snapshots', 'sessions', 'sessions-archive', 'logs', 'profiles',
	'storages', 'attachments', 'ui-blocks', 'ui-captures',
	'ai-browser-profile', 'ai-browser-shots', 'artifacts-uiblock-url'
]);

function samePathOrAncestor(ancestor, descendant) {
	if (!ancestor || !descendant) return false;
	const rel = relative(ancestor, descendant);
	if (rel === '') return true;
	return !rel.startsWith('..') && !isAbsolute(rel);
}

// Pick the skip set for one search root. DSH_HOME unset means we cannot tell this
// apart from a plain project, so only the build dirs are skipped.
function skipDirsForRoot(normRoot) {
	const home = process.env.DSH_HOME;
	if (!home) return BUILD_DIRS;
	const normHome = resolve(home);
	const same = process.platform === 'win32'
		? normRoot.toLowerCase() === normHome.toLowerCase()
		: normRoot === normHome;
	if (same || samePathOrAncestor(normRoot, normHome)) {
		return new Set([...BUILD_DIRS, ...DSH_RUNTIME_DIRS]);
	}
	return BUILD_DIRS;
}

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES_PER_WORKSPACE = 15000;
const CHUNK_FALLBACK_LINES = 60;
const CHUNK_OVERLAP_LINES = 8;

async function resolveAgentCwd(wdOrHost, exec) {
	const agent = exec && exec.agent;
	try {
		const candidate = typeof wdOrHost === 'function' ? wdOrHost() : wdOrHost;
		const wd = (candidate && typeof candidate.ensure === 'function')
			? candidate
			: ((candidate && candidate.workingDirectory) || (candidate && typeof candidate.get === 'function' && candidate.get('workingDirectory')));
		if (agent && wd && typeof wd.ensure === 'function') {
			const resolved = await wd.ensure(agent, exec.signal);
			if (typeof resolved === 'string' && resolved) return resolved;
		}
	} catch {}
	if (agent && typeof agent.cwd === 'string' && agent.cwd) return agent.cwd;
	return process.cwd();
}

const dbPool = new Map();

function resolveCacheDir(overrideDir) {
	if (overrideDir) return overrideDir;
	const home = process.env.DSH_HOME || process.cwd();
	return join(home, 'code-intel-cache');
}

function getDbForRoot(rootDir, cacheDirOverride) {
	const normRoot = resolve(rootDir);
	const key = `${cacheDirOverride || ''}::${normRoot}`;
	let db = dbPool.get(key);
	if (db) return db;

	const cacheDir = resolveCacheDir(cacheDirOverride);
	mkdirSync(cacheDir, { recursive: true });
	const hash = createHash('sha1').update(normRoot).digest('hex').slice(0, 16);
	const dbPath = join(cacheDir, `${hash}.sqlite`);
	db = new DatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		CREATE TABLE IF NOT EXISTS files (
			rel_path TEXT PRIMARY KEY,
			mtime_ms REAL NOT NULL,
			size INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS chunks_meta (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			rel_path TEXT NOT NULL,
			symbol TEXT NOT NULL,
			kind TEXT NOT NULL,
			start_line INTEGER NOT NULL,
			end_line INTEGER NOT NULL,
			preview TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_chunks_meta_path ON chunks_meta(rel_path);
		CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
			rel_path,
			symbol_tokens,
			body_tokens,
			tokenize='unicode61'
		);
	`);
	dbPool.set(key, db);
	return db;
}

/**
 * Split camelCase, PascalCase, snake_case, kebab-case identifiers while keeping
 * the original token so both exact and conceptual queries match.
 */
export function expandIdentifierTokens(text) {
	const raw = String(text || '');
	return raw.replace(/[A-Za-z_][A-Za-z0-9_-]{2,}/g, (ident) => {
		const split = ident
			.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
			.replace(/[_-]+/g, ' ')
			.trim();
		if (split === ident) return ident;
		return `${ident} ${split}`;
	});
}

function detectBoundary(line, ext) {
	const t = line.trim();
	if (!t) return null;
	if (ext === '.md') {
		const m = t.match(/^(#{1,4})\s+(.+)$/);
		if (m) return { kind: 'heading', symbol: m[2].trim().slice(0, 80) };
		return null;
	}
	if (ext === '.py') {
		const m = line.match(/^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
		if (m) return { kind: m[1], symbol: m[2] };
		return null;
	}
	let m = t.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
	if (m) return { kind: 'function', symbol: m[1] };
	m = t.match(/^(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
	if (m) return { kind: 'class', symbol: m[1] };
	m = t.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\(|function\b|class\b)/);
	if (m) return { kind: 'function', symbol: m[1] };
	m = t.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{$/);
	if (m && !/^(?:if|for|while|switch|catch|return)$/.test(m[1])) {
		return { kind: 'method', symbol: m[1] };
	}
	return null;
}

/**
 * Split a source file into structural chunks (functions/classes/headings),
 * falling back to ~60-line sliding windows for oversized blocks.
 */
export function chunkSourceFile(relPath, content) {
	const ext = extname(relPath).toLowerCase();
	const lines = String(content || '').split(/\r?\n/);
	const boundaries = [];

	for (let i = 0; i < lines.length; i++) {
		const b = detectBoundary(lines[i], ext);
		if (b) boundaries.push({ lineIdx: i, ...b });
	}

	const rawSections = [];
	if (boundaries.length === 0) {
		rawSections.push({ startIdx: 0, endIdx: lines.length - 1, symbol: relPath, kind: 'file' });
	} else {
		if (boundaries[0].lineIdx > 0) {
			rawSections.push({ startIdx: 0, endIdx: boundaries[0].lineIdx - 1, symbol: `${relPath}:top`, kind: 'module' });
		}
		for (let i = 0; i < boundaries.length; i++) {
			const startIdx = boundaries[i].lineIdx;
			const endIdx = i + 1 < boundaries.length ? boundaries[i + 1].lineIdx - 1 : lines.length - 1;
			rawSections.push({ startIdx, endIdx, symbol: boundaries[i].symbol, kind: boundaries[i].kind });
		}
	}

	const chunks = [];
	for (const sec of rawSections) {
		const len = sec.endIdx - sec.startIdx + 1;
		if (len <= CHUNK_FALLBACK_LINES) {
			const body = lines.slice(sec.startIdx, sec.endIdx + 1).join('\n');
			if (body.trim()) {
				chunks.push({
					relPath,
					symbol: sec.symbol,
					kind: sec.kind,
					startLine: sec.startIdx + 1,
					endLine: sec.endIdx + 1,
					body
				});
			}
			continue;
		}
		for (let cur = sec.startIdx; cur <= sec.endIdx; cur += (CHUNK_FALLBACK_LINES - CHUNK_OVERLAP_LINES)) {
			const winEnd = Math.min(sec.endIdx, cur + CHUNK_FALLBACK_LINES - 1);
			const body = lines.slice(cur, winEnd + 1).join('\n');
			if (body.trim()) {
				chunks.push({
					relPath,
					symbol: sec.symbol,
					kind: sec.kind,
					startLine: cur + 1,
					endLine: winEnd + 1,
					body
				});
			}
			if (winEnd === sec.endIdx) break;
		}
	}
	return chunks;
}

async function scanWorkspaceFiles(scanRoot, skipDirs, out = []) {
	if (out.length >= MAX_FILES_PER_WORKSPACE || !existsSync(scanRoot)) return out;
	let st;
	try { st = await stat(scanRoot); } catch { return out; }
	if (st.isFile()) {
		if (INDEXABLE_EXTS.has(extname(scanRoot).toLowerCase())) out.push(scanRoot);
		return out;
	}
	if (!st.isDirectory()) return out;
	let entries;
	try { entries = await readdir(scanRoot, { withFileTypes: true }); } catch { return out; }
	for (const ent of entries) {
		if (out.length >= MAX_FILES_PER_WORKSPACE) break;
		if (skipDirs.has(ent.name) || ent.name.includes('.bak-')) continue;
		const full = join(scanRoot, ent.name);
		if (ent.isDirectory()) {
			await scanWorkspaceFiles(full, skipDirs, out);
		} else if (ent.isFile() && INDEXABLE_EXTS.has(extname(ent.name).toLowerCase())) {
			out.push(full);
		}
	}
	return out;
}

/**
 * Incrementally sync workspace files into the FTS5 index.
 * When `opts.path` is set, only scans that subtree (while still storing
 * workspace-relative `rel_path`) so large workspaces don't truncate target dirs.
 */
export async function syncWorkspaceIndex(rootDir, opts = {}) {
	const normRoot = resolve(rootDir);
	const db = getDbForRoot(normRoot, opts.cacheDir);
	const subPath = opts.path ? String(opts.path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
	const scanRoot = subPath ? resolve(normRoot, subPath) : normRoot;
	const absFiles = await scanWorkspaceFiles(scanRoot, skipDirsForRoot(normRoot));

	const existingRows = db.prepare('SELECT rel_path, mtime_ms, size FROM files').all();
	const existingMap = new Map(existingRows.map((r) => [r.rel_path, r]));
	const seenRel = new Set();

	const delMeta = db.prepare('DELETE FROM chunks_meta WHERE rel_path = ?');
	const delFts = db.prepare('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks_meta WHERE rel_path = ?)');
	const delFile = db.prepare('DELETE FROM files WHERE rel_path = ?');
	const insFile = db.prepare('INSERT OR REPLACE INTO files(rel_path, mtime_ms, size) VALUES (?, ?, ?)');
	const insMeta = db.prepare('INSERT INTO chunks_meta(rel_path, symbol, kind, start_line, end_line, preview) VALUES (?, ?, ?, ?, ?, ?)');
	const insFts = db.prepare('INSERT INTO chunks_fts(rowid, rel_path, symbol_tokens, body_tokens) VALUES (?, ?, ?, ?)');

	let updatedFiles = 0;

	for (const abs of absFiles) {
		const rel = relative(normRoot, abs).replace(/\\/g, '/');
		seenRel.add(rel);
		let st;
		try { st = await stat(abs); } catch { continue; }
		if (st.size > MAX_FILE_BYTES || st.size === 0) continue;

		const prev = existingMap.get(rel);
		if (prev && Math.abs(prev.mtime_ms - st.mtimeMs) < 1 && prev.size === st.size) {
			continue;
		}

		let raw;
		try { raw = await readFile(abs, 'utf8'); } catch { continue; }
		if (raw.includes('\u0000')) continue; // binary guard

		const chunks = chunkSourceFile(rel, raw);
		db.exec('BEGIN');
		try {
			delFts.run(rel);
			delMeta.run(rel);
			for (const ch of chunks) {
				const preview = ch.body.split(/\r?\n/).slice(0, 12).join('\n').slice(0, 600);
				const metaRes = insMeta.run(ch.relPath, ch.symbol, ch.kind, ch.startLine, ch.endLine, preview);
				const rowId = Number(metaRes.lastInsertRowid);
				insFts.run(
					rowId,
					expandIdentifierTokens(ch.relPath),
					expandIdentifierTokens(ch.symbol),
					expandIdentifierTokens(ch.body)
				);
			}
			insFile.run(rel, st.mtimeMs, st.size);
			db.exec('COMMIT');
			updatedFiles++;
		} catch (e) {
			db.exec('ROLLBACK');
			throw e;
		}
	}

	for (const oldRel of existingMap.keys()) {
		if (seenRel.has(oldRel)) continue;
		if (subPath && oldRel !== subPath && !oldRel.startsWith(`${subPath}/`)) continue;
		db.exec('BEGIN');
		try {
			delFts.run(oldRel);
			delMeta.run(oldRel);
			delFile.run(oldRel);
			db.exec('COMMIT');
			updatedFiles++;
		} catch (e) {
			db.exec('ROLLBACK');
		}
	}

	return { db, indexedFiles: seenRel.size, updatedFiles };
}

function buildFtsQuery(rawQuery) {
	const expanded = expandIdentifierTokens(String(rawQuery || '').trim());
	const tokens = expanded
		.split(/[^A-Za-z0-9_\u4e00-\u9fa5]+/)
		.map((t) => t.trim())
		.filter((t) => t.length >= 2);
	const uniq = [...new Set(tokens)].slice(0, 12);
	if (uniq.length === 0) return null;
	// OR-join with prefix match on ASCII terms so conceptual multi-word queries rank by BM25 overlap
	return uniq.map((t) => (/^[A-Za-z0-9_]+$/.test(t) ? `${t}*` : `"${t.replace(/"/g, '')}"`)).join(' OR ');
}

/**
 * Search a workspace incrementally using FTS5 BM25 (symbol weight > path > body).
 */
export async function searchCodebase(rootDir, query, opts = {}) {
	const limit = Math.max(1, Math.min(20, Number(opts.limit) || 8));
	const { db, indexedFiles, updatedFiles } = await syncWorkspaceIndex(rootDir, opts);
	const matchExpr = buildFtsQuery(query);
	if (!matchExpr) return { indexedFiles, updatedFiles, results: [] };

	const pathFilter = opts.path ? String(opts.path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
	const sql = pathFilter
		? `
			SELECT m.rel_path AS path, m.start_line AS startLine, m.end_line AS endLine,
			       m.symbol AS symbol, m.kind AS kind, m.preview AS snippet,
			       bm25(chunks_fts, 2.0, 5.0, 1.0) AS rawScore
			FROM chunks_fts
			JOIN chunks_meta m ON chunks_fts.rowid = m.id
			WHERE chunks_fts MATCH ? AND (m.rel_path = ? OR m.rel_path LIKE ?)
			ORDER BY rawScore
			LIMIT ?
		`
		: `
			SELECT m.rel_path AS path, m.start_line AS startLine, m.end_line AS endLine,
			       m.symbol AS symbol, m.kind AS kind, m.preview AS snippet,
			       bm25(chunks_fts, 2.0, 5.0, 1.0) AS rawScore
			FROM chunks_fts
			JOIN chunks_meta m ON chunks_fts.rowid = m.id
			WHERE chunks_fts MATCH ?
			ORDER BY rawScore
			LIMIT ?
		`;

	let rows = [];
	try {
		rows = pathFilter
			? db.prepare(sql).all(matchExpr, pathFilter, `${pathFilter}/%`, limit)
			: db.prepare(sql).all(matchExpr, limit);
	} catch {
		rows = [];
	}

	return {
		indexedFiles,
		updatedFiles,
		results: rows.map((r) => ({
			path: r.path,
			startLine: r.startLine,
			endLine: r.endLine,
			symbol: r.symbol,
			kind: r.kind,
			score: Number((-r.rawScore).toFixed(4)),
			snippet: r.snippet
		}))
	};
}

/**
 * Close all open SQLite handles (called on plugin disposal & tests).
 */
export function closeAllCodebaseIndexes() {
	for (const db of dbPool.values()) {
		try { db.close(); } catch {}
	}
	dbPool.clear();
}

/**
 * Register the `codebase_search` tool on `host`.
 */
export function wireCodebaseSearch(host, getWorkingDirectory = null) {
	const searchTool = defineTool({
		name: 'codebase_search',
		description: 'Incremental local codebase search powered by SQLite FTS5 + BM25 with structural chunking and camelCase/snake_case symbol splitting. Use when you know a concept or feature description rather than an exact grep literal.',
		parameters: {
			query: {
				type: 'string',
				description: 'Conceptual search query or keywords (e.g. "sidebar hide suspend timer" or "element picker token").'
			},
			path: {
				type: 'string',
				description: 'Optional relative subdirectory or file path to restrict search scope.'
			},
			limit: {
				type: 'number',
				description: 'Maximum number of matching code chunks to return (default 8, max 20).'
			}
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				properties: {
					indexedFiles: { type: 'number' },
					updatedFiles: { type: 'number' },
					results: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: true
						}
					}
				}
			},
			render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
		},
		async execute(args, exec) {
			const cwd = await resolveAgentCwd(getWorkingDirectory || host, exec);
			let subPath = args && args.path ? String(args.path).trim() : '';
			if (subPath && isAbsolute(subPath)) {
				subPath = relative(cwd, subPath).replace(/\\/g, '/');
			}
			return searchCodebase(cwd, args && args.query, {
				path: subPath,
				limit: args && args.limit
			});
		}
	});

	const disposeTool = host.tools.register(searchTool);
	const disposeDb = host.effect(() => () => closeAllCodebaseIndexes(), 'dsh-cursor-modes: close codebase indexes');
	return () => {
		try { disposeTool(); } catch {}
		try { disposeDb(); } catch {}
	};
}
