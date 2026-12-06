/**
 * Lightweight post-edit diagnostics & `read_lints` tool for `dsh-cursor-modes`.
 *
 * - Hooks `tools/post-execute` (both main agent & subagents, Native & PTC):
 *   when a write/edit tool succeeds on `.json` / `.js` / `.mjs` / `.cjs` / `.py`,
 *   runs a sub-100ms syntax check. Zero output on clean files; on errors,
 *   attaches a concise `<system_reminder>` via `additionalContexts` and trips a
 *   3-strike circuit breaker per session + file.
 * - Registers read-only `read_lints` tool for on-demand syntax/tsconfig checks.
 *
 * @module dsh-cursor-modes/diagnostics
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { defineTool } from '@deepseek-ai/dsh-tools';

const execFileAsync = promisify(execFile);

const EDIT_TOOL_NAMES = new Set(['edit', 'write', 'apply_patch', 'str_replace_editor']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'out', 'build', '__pycache__', '.next', '.turbo']);
const CHECK_TIMEOUT_MS = 3000;
const TSC_TIMEOUT_MS = 12000;
const MAX_ERROR_LINES = 8;
const CIRCUIT_BREAKER_LIMIT = 3;

const recentEditedBySession = new Map();
const consecutiveErrorsByKey = new Map();

function stripAnsi(text) {
	return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function trimLines(text, maxLines = MAX_ERROR_LINES) {
	const lines = stripAnsi(text)
		.split(/\r?\n/)
		.map((l) => l.trimEnd())
		.filter((l) => l.length > 0);
	if (lines.length <= maxLines) return lines.join('\n');
	return `${lines.slice(0, maxLines).join('\n')}\n…(${lines.length - maxLines} more lines omitted)`;
}

function sessionKeyOf(agent) {
	if (agent && agent.session && agent.session.id) return String(agent.session.id);
	if (agent && agent.id) return String(agent.id);
	return '__default__';
}

function cwdOf(agent) {
	if (agent && typeof agent.cwd === 'string' && agent.cwd) return agent.cwd;
	return process.cwd();
}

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
	return cwdOf(agent);
}

function extractPathsFromResultContent(result, cwd) {
	const out = [];
	const blocks = Array.isArray(result && result.content) ? result.content : [];
	for (const b of blocks) {
		if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
		const m1 = b.text.match(/<path>([^<\r\n]+)<\/path>/i);
		if (m1) {
			const abs = toAbsPath(m1[1], cwd);
			if (abs && !out.includes(abs)) out.push(abs);
		}
		const m2 = b.text.match(/The file\s+(.+?)\s+has been updated successfully/i);
		if (m2) {
			const abs = toAbsPath(m2[1], cwd);
			if (abs && !out.includes(abs)) out.push(abs);
		}
	}
	return out;
}

function toAbsPath(rawPath, cwd) {
	const p = String(rawPath || '').trim();
	if (!p) return null;
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/**
 * Extract target file paths from write/edit/apply_patch tool arguments.
 */
export function extractEditedPaths(toolName, args, cwd) {
	if (!args || typeof args !== 'object') return [];
	const out = [];
	const push = (raw) => {
		const abs = toAbsPath(raw, cwd);
		if (abs && !out.includes(abs)) out.push(abs);
	};
	if (toolName === 'apply_patch') {
		const patchText = String(args.patch ?? args.input ?? args.text ?? '');
		for (const m of patchText.matchAll(/^\*\*\*\s+(?:Update|Add)\s+File:\s*(.+)$/gm)) {
			push(m[1]);
		}
		return out;
	}
	push(args.path ?? args.file_path ?? args.filePath ?? args.target_file);
	return out;
}

function recordEditedPath(sessionId, filePath) {
	let list = recentEditedBySession.get(sessionId);
	if (!list) {
		list = [];
		recentEditedBySession.set(sessionId, list);
	}
	const idx = list.indexOf(filePath);
	if (idx >= 0) list.splice(idx, 1);
	list.unshift(filePath);
	if (list.length > 30) list.length = 30;
}

/**
 * Run a fast syntax/lint check on a single file based on extension.
 * Returns null when clean or unsupported, or `{ tool, message }` on error.
 */
export async function checkFileSyntax(filePath) {
	if (!filePath || !existsSync(filePath)) return null;
	const ext = extname(filePath).toLowerCase();
	if (ext === '.json') {
		try {
			const raw = await readFile(filePath, 'utf8');
			JSON.parse(raw);
			return null;
		} catch (err) {
			return { tool: 'JSON.parse', message: trimLines(err && err.message ? err.message : String(err)) };
		}
	}
	if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
		try {
			await execFileAsync(process.execPath, ['--check', filePath], { timeout: CHECK_TIMEOUT_MS, windowsHide: true });
			return null;
		} catch (err) {
			const raw = (err && (err.stderr || err.stdout || err.message)) || String(err);
			return { tool: 'node --check', message: trimLines(raw) };
		}
	}
	if (ext === '.py') {
		try {
			await execFileAsync('python', ['-m', 'py_compile', filePath], { timeout: CHECK_TIMEOUT_MS, windowsHide: true });
			return null;
		} catch (err) {
			if (err && err.code === 'ENOENT') return null;
			const raw = (err && (err.stderr || err.stdout || err.message)) || String(err);
			return { tool: 'py_compile', message: trimLines(raw) };
		}
	}
	return null;
}

function findTsconfigUp(startDir) {
	let cur = resolve(startDir);
	for (let i = 0; i < 6; i++) {
		const candidate = join(cur, 'tsconfig.json');
		if (existsSync(candidate)) return candidate;
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return null;
}

async function checkTsconfigProject(tsconfigPath) {
	const projDir = dirname(tsconfigPath);
	const localTsc = join(projDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
	const cmd = existsSync(localTsc) ? localTsc : 'tsc';
	try {
		await execFileAsync(cmd, ['--noEmit', '--pretty', 'false', '-p', tsconfigPath], {
			cwd: projDir,
			timeout: TSC_TIMEOUT_MS,
			windowsHide: true
		});
		return [];
	} catch (err) {
		if (err && err.code === 'ENOENT') return [];
		const raw = stripAnsi((err && (err.stdout || err.stderr || err.message)) || '');
		const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		if (lines.length === 0) return [];
		return [{ path: tsconfigPath, tool: 'tsc --noEmit', message: trimLines(lines.join('\n'), 12) }];
	}
}

async function collectFilesFromPath(targetPath, out, cap = 80) {
	if (out.length >= cap || !existsSync(targetPath)) return;
	let st;
	try { st = await stat(targetPath); } catch { return; }
	if (st.isFile()) {
		out.push(targetPath);
		return;
	}
	if (!st.isDirectory()) return;
	let entries;
	try { entries = await readdir(targetPath, { withFileTypes: true }); } catch { return; }
	for (const ent of entries) {
		if (out.length >= cap) break;
		if (SKIP_DIRS.has(ent.name) || ent.name.includes('.bak-')) continue;
		const full = join(targetPath, ent.name);
		if (ent.isDirectory()) await collectFilesFromPath(full, out, cap);
		else if (ent.isFile()) out.push(full);
	}
}

/**
 * Post-execute hook: appends a `<system_reminder>` context ONLY when an edited
 * file has a syntax error. Clean edits return `decision` untouched.
 */
export async function attachPostEditDiagnostics(exec, result, decision, host = null) {
	if (!exec || !result || result.isError) return decision;
	if (decision && decision.kind === 'block') return decision;
	if (!EDIT_TOOL_NAMES.has(String(exec.name || ''))) return decision;

	const cwd = await resolveAgentCwd(host, exec);
	const sid = sessionKeyOf(exec.agent);
	let paths = extractEditedPaths(exec.name, exec.args, cwd);
	const fromResult = extractPathsFromResultContent(result, cwd);
	for (const p of fromResult) {
		if (!paths.includes(p)) paths.push(p);
	}
	// Prefer existing absolute paths if args gave a non-existent path under fallback cwd
	if (fromResult.length > 0) {
		paths = paths.filter((p) => existsSync(p));
		if (paths.length === 0) paths = fromResult;
	}
	if (paths.length === 0) return decision;

	const reminders = [];
	for (const fp of paths) {
		recordEditedPath(sid, fp);
		const err = await checkFileSyntax(fp);
		const errKey = `${sid}::${fp}`;
		if (!err) {
			consecutiveErrorsByKey.delete(errKey);
			continue;
		}
		const count = (consecutiveErrorsByKey.get(errKey) || 0) + 1;
		consecutiveErrorsByKey.set(errKey, count);
		const breakerNote = count >= CIRCUIT_BREAKER_LIMIT
			? `\n[熔断提醒] 该文件已连续 ${count} 次出现语法/诊断错误，请停下来通读上下文或向用户说明阻塞，不要继续盲改。`
			: '';
		reminders.push(
			`<system_reminder>\n[Post-Edit Check: ${err.tool}] ${fp}\n${err.message}${breakerNote}\n</system_reminder>`
		);
	}

	if (reminders.length === 0) return decision;
	const base = decision && typeof decision === 'object' ? decision : { kind: 'accept' };
	const reminderText = reminders.join('\n');
	const prevBlocks = Array.isArray(base.content)
		? base.content
		: (Array.isArray(result.content) ? result.content : []);
	return {
		...base,
		content: [...prevBlocks, { type: 'text', text: `\n${reminderText}` }]
	};
}

/**
 * Clear in-memory diagnostics tracking (for tests or session cleanup).
 */
export function resetDiagnosticsState() {
	recentEditedBySession.clear();
	consecutiveErrorsByKey.clear();
}

/**
 * Register the `read_lints` tool on `host`.
 */
export function wireDiagnostics(host, getWorkingDirectory = null) {
	const readLintsTool = defineTool({
		name: 'read_lints',
		description: 'Read syntax/linter diagnostics for specific files or directories (or recently edited files in this session when paths are omitted). Runs lightweight checks (.json/.js/.mjs/.cjs/.py, plus tsc --noEmit if tsconfig.json exists for .ts/.tsx).',
		parameters: {
			paths: {
				type: 'array',
				items: { type: 'string' },
				description: 'Optional file or directory paths to check. Omit to check recently edited files in the current session.'
			}
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				properties: {
					checked: { type: 'number' },
					errors: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							properties: {
								path: { type: 'string' },
								tool: { type: 'string' },
								message: { type: 'string' }
							}
						}
					}
				}
			},
			render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
		},
		async execute(args, exec) {
			const cwd = await resolveAgentCwd(getWorkingDirectory || host, exec);
			const sid = sessionKeyOf(exec && exec.agent);
			const rawPaths = Array.isArray(args && args.paths) ? args.paths : [];
			const targets = [];

			if (rawPaths.length > 0) {
				for (const rp of rawPaths) {
					const abs = toAbsPath(rp, cwd);
					if (abs) await collectFilesFromPath(abs, targets, 80);
				}
			} else {
				const recent = recentEditedBySession.get(sid) || [];
				for (const fp of recent) {
					if (existsSync(fp)) targets.push(fp);
				}
			}

			const errors = [];
			const tsconfigsChecked = new Set();
			for (const fp of targets) {
				const ext = extname(fp).toLowerCase();
				if (ext === '.ts' || ext === '.tsx') {
					const tsconfig = findTsconfigUp(dirname(fp));
					if (tsconfig && !tsconfigsChecked.has(tsconfig)) {
						tsconfigsChecked.add(tsconfig);
						const tsErrs = await checkTsconfigProject(tsconfig);
						errors.push(...tsErrs);
					}
					continue;
				}
				const err = await checkFileSyntax(fp);
				if (err) errors.push({ path: fp, ...err });
			}

			return { checked: targets.length, errors };
		}
	});

	return host.tools.register(readLintsTool);
}
