#!/usr/bin/env node
// self-check-memory.mjs — 记忆系统的存储、工具面、门禁与注入（0.7.0）。
//
// 八个场景，一行一条。Node 直接跑，不引框架：临时目录当知识库，假 session 当
// agent，host 只提供注入器需要的 `on` / `get`。
//
// Usage: node self-check-memory.mjs

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	BODY_MAX_BYTES,
	INDEX_SOFT_CHARS,
	addMemoryCard,
	editMemoryCard,
	memoryDirFor,
	memoryIndexPrompt,
	parseIndex,
	projectPrompt,
	readIndexEntries,
	readMemoryCard,
	renderIndex
} from './lib/memory.js';
import { memoryDirBlock } from './lib/memory-gate.js';
import { makeMemoryInjector } from './lib/memory-inject.js';
import { takeMemoryNotice, wireMemoryTools } from './lib/memory-tools.js';

let passed = 0;
const failures = [];
function ok(condition, label, detail) {
	if (condition) {
		passed++;
		console.log('ok   ' + label);
	} else {
		failures.push(label + (detail === undefined ? '' : ' (' + detail + ')'));
		console.log('FAIL ' + label + (detail === undefined ? '' : ' (' + detail + ')'));
	}
}
function eq(actual, expected, label) {
	ok(actual === expected, label, 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

const base = mkdtempSync(join(tmpdir(), 'dsh-memory-'));
const session = { id: 'session-4f5909b6-0000-4000-8000-000000000001', header: {}, surface: { nodes: [] } };
const dir = memoryDirFor(base, session);
mkdirSync(dir, { recursive: true });

// --- 1. add: 一条索引行 + 一张卡片 -----------------------------------------
{
	const added = addMemoryCard(dir, { index: 'xhx 429 作为判死的设计原因以及合理性', body: '429 是限流，不是故障。' });
	const entries = readIndexEntries(dir);
	eq(entries.length, 1, 'add writes exactly one index line');
	eq(entries[0].slug, added.slug, 'the index line carries the slug add_memory returned');
	eq(readMemoryCard(dir, added.slug), '429 是限流，不是故障。', 'the card body is the text that was passed');
	eq(added.warning === undefined, false, 'a 21-character index is flagged but still saved (soft limit)');
	ok(readFileSync(join(dir, 'INDEX.md'), 'utf8').includes(added.slug), 'INDEX.md on disk names the card');
}

// --- 2. body 超 2KB 被拒 ----------------------------------------------------
{
	const before = readIndexEntries(dir).length;
	let threw;
	try {
		addMemoryCard(dir, { index: 'too big', body: 'x'.repeat(BODY_MAX_BYTES + 1) });
	} catch (error) {
		threw = String(error.message);
	}
	ok(typeof threw === 'string' && threw.includes(String(BODY_MAX_BYTES)), 'a body over the byte limit is rejected', threw);
	eq(readIndexEntries(dir).length, before, 'and nothing was written');
}

// --- 3. 短标题不报警 --------------------------------------------------------
{
	const added = addMemoryCard(dir, { index: 'probe short', body: 'b' });
	eq(added.warning, undefined, 'an index within the soft limit is not flagged');
	eq(INDEX_SOFT_CHARS, 20, 'the soft limit is 20 characters');
}

// --- 4. edit 覆盖 / delete 删除 --------------------------------------------
{
	const slug = readIndexEntries(dir)[0].slug;
	editMemoryCard(dir, { slug, body: '429 是限流；判死是设计选择。' });
	eq(readMemoryCard(dir, slug), '429 是限流；判死是设计选择。', 'edit replaces the body outright');
	const renamed = editMemoryCard(dir, { slug, index: 'xhx 429 判死' });
	eq(renamed.warning, undefined, 'a shorter replacement index is not flagged');
	eq(readIndexEntries(dir)[0].index, 'xhx 429 判死', 'edit rewrites the index line');
	const gone = editMemoryCard(dir, { slug, delete: true });
	eq(gone.deleted, true, 'delete reports what it did');
	ok(readMemoryCard(dir, slug) === undefined, 'the card file is gone');
	eq(readIndexEntries(dir).some((e) => e.slug === slug), false, 'and its index line is gone');
}

// --- 5. 不存在的 slug 报错 --------------------------------------------------
{
	let threw;
	try {
		editMemoryCard(dir, { slug: 'no-such-card', body: 'x' });
	} catch (error) {
		threw = String(error.message);
	}
	ok(typeof threw === 'string' && threw.includes('no-such-card'), 'editing an unknown slug throws a nameable error', threw);
}

// --- 6. 工具面：read 全员，add/edit 只在主代理 ------------------------------
{
	const registered = [];
	const created = [];
	const host = {
		tools: { register: (def) => { registered.push(def.name); return () => {}; } },
		on: (key, fn) => { if (key === 'agent/created') created.push(fn); return () => {}; },
		get: (name) => (name === 'agents' ? { list: () => [] } : undefined),
		logger: {}
	};
	wireMemoryTools(host, () => null);
	eq(registered.join(','), 'read_memory', 'wireMemoryTools registers read_memory on the host');

	const mounted = [];
	const mainAgent = {
		session: { id: 'session-main', header: {} },
		ctx: { tools: { register: (def) => { mounted.push(def.name); return () => {}; } } }
	};
	for (const fn of created) fn({ agent: mainAgent });
	eq(mounted.sort().join(','), 'add_memory,edit_memory', 'a main agent gets add_memory and edit_memory');

	const childMounted = [];
	const childAgent = {
		session: { id: 'session-child', header: { origin: 'subagent', parentSession: 'session-main' } },
		ctx: { tools: { register: (def) => { childMounted.push(def.name); return () => {}; } } }
	};
	for (const fn of created) fn({ agent: childAgent });
	eq(childMounted.length, 0, 'a subagent mounts neither: its catalog has read_memory only');
}

// --- 7. 门禁：卡片拦，project.md 放行，目录外放行 --------------------------
{
	const cardPath = join(dir, 'xhx-429.md');
	const projectPath = join(dir, 'project.md');
	const blocked = await memoryDirBlock({ name: 'write', arguments: { file_path: cardPath }, agent: { session, cwd: base } }, { get: () => undefined }, () => null);
	ok(typeof blocked === 'string' && blocked.includes('add_memory'), 'writing a card by hand is denied and points at add_memory', blocked);
	const allowedProject = await memoryDirBlock({ name: 'write', arguments: { file_path: projectPath }, agent: { session, cwd: base } }, { get: () => undefined }, () => null);
	eq(allowedProject, undefined, 'project.md in the same directory is allowed');
	const allowedOutside = await memoryDirBlock({ name: 'edit', arguments: { file_path: join(base, 'src', 'a.js') }, agent: { session, cwd: base } }, { get: () => undefined }, () => null);
	eq(allowedOutside, undefined, 'a file outside the memory directory is allowed');
	const allowedShell = await memoryDirBlock({ name: 'pwsh', arguments: { command: 'echo hi' }, agent: { session, cwd: base } }, { get: () => undefined }, () => null);
	eq(allowedShell, undefined, 'shell tools are outside this gate by design');
}

// --- 8. 注入：内容变了才注入，压缩丢了才补 ----------------------------------
{
	const injectDir = join(base, '.dsh', 'knowledge', 'feedface');
	mkdirSync(injectDir, { recursive: true });
	const injectSession = { id: 'session-feedface-0000-4000-8000-000000000002', header: {}, surface: { nodes: [] }, eventAt: () => undefined };
	const agent = { session: injectSession, cwd: base };
	const hooks = new Map();
	const host = { on: (key, fn) => { hooks.set(key, fn); return () => {}; }, get: () => undefined, logger: {} };
	const inject = makeMemoryInjector(host, () => null);
	const kinds = (messages) => messages.map((m) => m.source?.kind);

	const first = await inject(agent, undefined);
	eq(kinds(first).join(','), 'memory-index', 'the first step injects the memory index as resident context');
	const second = await inject(agent, undefined);
	eq(second.length, 0, 'an unchanged index is not injected again');

	addMemoryCard(injectDir, { index: 'probe', body: 'b' });
	const third = await inject(agent, undefined);
	eq(kinds(third).join(','), 'memory-index', 'a changed index is injected again');

	const beforeCompact = await inject(agent, undefined);
	eq(beforeCompact.length, 0, 'and then goes quiet again');
	hooks.get('session/event')(injectSession, { type: 'compaction/end' });
	const afterCompact = await inject(agent, undefined);
	eq(kinds(afterCompact).join(','), 'memory-index', 'after compaction the missing index is reinjected');

	writeFileSync(join(injectDir, 'project.md'), '这个对话在验证记忆系统。', 'utf8');
	const withProject = await inject(agent, undefined);
	eq(kinds(withProject).join(','), 'memory-project', 'project.md is injected once it exists');
	ok(projectPrompt(injectDir)?.includes('这个对话在验证记忆系统'), 'the project prompt carries the file text');
	const quiet = await inject(agent, undefined);
	eq(quiet.length, 0, 'and an unchanged project.md is not re-injected');
}

// --- 9. 更新提示：add/edit 之后一次性取走 ----------------------------------
{
	ok(takeMemoryNotice('session-none') === undefined, 'no notice is pending for a session that did nothing');
	const parsed = parseIndex('- a-1234: 标题一\n- b-5678: 标题二\n');
	eq(parsed.length, 2, 'parseIndex reads one entry per line');
	eq(renderIndex([]).includes('(empty)'), true, 'an empty index renders a placeholder, not a blank string');
	ok(memoryIndexPrompt(dir).includes('read_memory'), 'the injected index names the tool that reads a card');
	eq(existsSync(dir), true, 'the memory directory exists');
}

rmSync(base, { recursive: true, force: true });

console.log('');
if (failures.length === 0) {
	console.log('self-check-memory: ' + passed + ' passed, 0 failed');
	process.exit(0);
}
console.log('self-check-memory: ' + passed + ' passed, ' + failures.length + ' failed');
process.exit(1);
