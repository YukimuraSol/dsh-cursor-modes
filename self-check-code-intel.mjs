#!/usr/bin/env node
// self-check-code-intel.mjs — verifies #1 post-edit diagnostics + read_lints
// and #3 incremental SQLite FTS5 codebase_search inside dsh-cursor-modes.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	attachPostEditDiagnostics,
	resetDiagnosticsState,
	wireDiagnostics
} from './lib/diagnostics.js';
import {
	closeAllCodebaseIndexes,
	searchCodebase,
	wireCodebaseSearch
} from './lib/codebase-index.js';

let passed = 0;
let failed = 0;
function check(cond, name) {
	if (cond) passed++;
	else {
		failed++;
		console.error('FAIL:', name);
	}
}

const workDir = mkdtempSync(join(tmpdir(), 'dsh-ci-work-'));
const cacheDir = mkdtempSync(join(tmpdir(), 'dsh-ci-cache-'));

try {
	resetDiagnosticsState();

	// 1. Post-edit diagnostics: clean JS -> zero noise
	const jsFile = join(workDir, 'sample.mjs');
	writeFileSync(jsFile, 'export function hello(x) { return x + 1; }\n', 'utf8');
	const cleanRes = await attachPostEditDiagnostics(
		{ name: 'edit', args: { path: 'sample.mjs' }, agent: { cwd: workDir, session: { id: 's1' } } },
		{ isError: false, content: [{ type: 'text', text: 'ok' }] },
		{ kind: 'accept' }
	);
	check(!cleanRes.content, 'clean JS produces zero appended reminder');

	// 2. Broken JSON -> instant JSON.parse diagnostic via workingDirectory.ensure
	const jsonFile = join(workDir, 'bad.json');
	writeFileSync(jsonFile, '{ "a": 1, }\n', 'utf8');
	const mockHostWd = { workingDirectory: { async ensure() { return workDir; } } };
	const badJsonRes = await attachPostEditDiagnostics(
		{ name: 'write', args: { file_path: 'bad.json' }, agent: { session: { id: 's1' } } },
		{ isError: false, content: [{ type: 'text', text: 'Created file' }] },
		{ kind: 'accept' },
		mockHostWd
	);
	check(
		Array.isArray(badJsonRes.content) && badJsonRes.content.some((b) => b.text.includes('JSON.parse')),
		'broken JSON triggers JSON.parse reminder via workingDirectory.ensure'
	);

	// 3. Broken JS -> 3-strike circuit breaker + reset on fix
	writeFileSync(jsFile, 'export function broken( { return 1 }\n', 'utf8');
	const execJs = { name: 'edit', args: { path: jsFile }, agent: { cwd: workDir, session: { id: 's1' } } };
	const r1 = await attachPostEditDiagnostics(execJs, { isError: false, content: [{ type: 'text', text: 'updated' }] }, { kind: 'accept' });
	const r2 = await attachPostEditDiagnostics(execJs, { isError: false, content: [{ type: 'text', text: 'updated' }] }, { kind: 'accept' });
	const r3 = await attachPostEditDiagnostics(execJs, { isError: false, content: [{ type: 'text', text: 'updated' }] }, { kind: 'accept' });
	check(r1.content.some((b) => b.text.includes('node --check')), 'broken JS triggers node --check');
	check(!r2.content.some((b) => b.text.includes('熔断提醒')), '2nd error does not trip 3-strike breaker yet');
	check(r3.content.some((b) => b.text.includes('熔断提醒')), '3rd consecutive error trips 3-strike breaker');

	// Fix JS -> breaker resets
	writeFileSync(jsFile, 'export function fixed() { return 42; }\n', 'utf8');
	const rFix = await attachPostEditDiagnostics(execJs, { isError: false, content: [{ type: 'text', text: 'updated' }] }, { kind: 'accept' });
	check(!rFix.content, 'fixing JS clears diagnostics');

	// 4. read_lints tool registration & execution
	const registeredTools = [];
	const mockHost = {
		tools: {
			register(def) {
				registeredTools.push(def);
				return () => {};
			}
		},
		effect() { return () => {}; }
	};
	wireDiagnostics(mockHost);
	wireCodebaseSearch(mockHost);
	const readLintsTool = registeredTools.find((t) => t.name === 'read_lints');
	const codebaseTool = registeredTools.find((t) => t.name === 'codebase_search');
	check(!!readLintsTool && !!codebaseTool, 'read_lints and codebase_search tools registered');

	const lintReport = await readLintsTool.execute({ paths: [workDir] }, { agent: { cwd: workDir, session: { id: 's1' } } });
	check(lintReport.checked === 2 && lintReport.errors.length === 1 && lintReport.errors[0].path === jsonFile, 'read_lints directory scan catches only bad.json');

	// 5. codebase_search: indexing, camelCase concept match, incremental update, deletion, clean workspace
	const helperFile = join(workDir, 'sidebar_manager.js');
	writeFileSync(
		helperFile,
		'export function scheduleSuspendCheck(tab) {\n  // Wait 3s before suspending hidden sidebar page\n  return tab;\n}\n',
		'utf8'
	);
	const s1 = await searchCodebase(workDir, 'sidebar suspend check', { cacheDir });
	check(s1.indexedFiles === 3 && s1.updatedFiles === 3, 'initial index builds all 3 files');
	check(s1.results.length > 0 && s1.results[0].symbol === 'scheduleSuspendCheck', 'camelCase concept query ranks scheduleSuspendCheck first');

	// Second query without edits -> 0 updatedFiles
	const s2 = await searchCodebase(workDir, 'fixed', { cacheDir });
	check(s2.updatedFiles === 0, 'warm search skips unchanged files');

	// Modify file -> incremental reindex
	writeFileSync(
		helperFile,
		'export function handleElementPickerOverlay(rect) {\n  // Draw highlight box over canvas\n  return rect;\n}\n',
		'utf8'
	);
	const s3 = await searchCodebase(workDir, 'element picker overlay', { cacheDir });
	check(s3.updatedFiles === 1 && s3.results[0]?.symbol === 'handleElementPickerOverlay', 'modified file reindexed incrementally');
	const sOld = await searchCodebase(workDir, 'scheduleSuspendCheck', { cacheDir });
	check(!sOld.results.some((r) => r.path === 'sidebar_manager.js'), 'removed symbol no longer matches after update');

	// Delete file -> removed from index
	unlinkSync(helperFile);
	const sDel = await searchCodebase(workDir, 'element picker overlay', { cacheDir });
	check(sDel.updatedFiles === 1 && sDel.results.length === 0, 'deleted file pruned from FTS5 index');

	// 6. Directory skip rules: in a plain project `logs/`/`sessions/`/`profiles/` are
	//    ordinary source dirs and must be indexed; only a DSH_HOME root drops them.
	//    (2026-12-06: skipping them by name alone made such code silently unfindable.)
	const skipRoot = mkdtempSync(join(tmpdir(), 'dsh-ci-skip-'));
	const skipCache = mkdtempSync(join(tmpdir(), 'dsh-ci-skip-cache-'));
	const savedHome = process.env.DSH_HOME;
	try {
		for (const d of ['logs', 'sessions', 'profiles', 'packages/logs', 'src', 'node_modules']) {
			mkdirSync(join(skipRoot, d), { recursive: true });
			writeFileSync(join(skipRoot, d, 'thing.js'), 'export function realBusinessLogic() { return 1; }\n', 'utf8');
		}
		delete process.env.DSH_HOME;
		const plain = await searchCodebase(skipRoot, 'realBusinessLogic', { cacheDir: skipCache });
		const plainPaths = plain.results.map((r) => r.path).sort().join(',');
		process.env.DSH_HOME = skipRoot;
		const atHome = await searchCodebase(skipRoot, 'realBusinessLogic', { cacheDir: skipCache });
		const homePaths = atHome.results.map((r) => r.path);
		check(
			plain.indexedFiles === 5
				&& plainPaths === 'logs/thing.js,packages/logs/thing.js,profiles/thing.js,sessions/thing.js,src/thing.js'
				&& atHome.indexedFiles === 1
				&& homePaths.length === 1 && homePaths[0] === 'src/thing.js',
			'dir skip: logs/sessions/profiles indexed in a plain project, dropped only when the root is DSH_HOME'
		);
	} finally {
		if (savedHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = savedHome;
		closeAllCodebaseIndexes();
		rmSync(skipRoot, { recursive: true, force: true });
		rmSync(skipCache, { recursive: true, force: true });
	}

	closeAllCodebaseIndexes();
	console.log(`self-check-code-intel: ${passed} passed, ${failed} failed`);
	assert.equal(failed, 0);
} finally {
	closeAllCodebaseIndexes();
	rmSync(workDir, { recursive: true, force: true });
	rmSync(cacheDir, { recursive: true, force: true });
}
