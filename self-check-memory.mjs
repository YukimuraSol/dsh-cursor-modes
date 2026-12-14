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
	renderIndex,
	countLineDelta,
	diffIndexEntries,
	renderIndexUpdate
} from './lib/memory.js';
import { memoryDirBlock } from './lib/memory-gate.js';
import { makeMemoryInjector } from './lib/memory-inject.js';
import { MEMORY_READONLY_ERROR, hasCompacted, takeMemoryNotices, wireMemoryTools } from './lib/memory-tools.js';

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
	const same = actual === expected || JSON.stringify(actual) === JSON.stringify(expected);
	ok(same, label, 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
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

// --- 6. 工具面：read 全员；add/edit 主代理 + 未压缩的 fork 子代理 ---------------
{
	const registered = [];
	const hooks = new Map();
	const host = {
		tools: { register: (def) => { registered.push(def.name); return () => {}; } },
		on: (key, fn) => { hooks.set(key, fn); return () => {}; },
		get: (name) => (name === 'agents' ? { list: () => [] } : undefined),
		logger: {}
	};
	const disposeAll = wireMemoryTools(host, () => null);
	eq(registered.join(','), 'read_memory', 'wireMemoryTools registers read_memory on the host');

	// 一个假 agent：工具注册表能数出挂上了谁，disposer 能数出谁被卸了。
	const makeAgent = (id, header, events) => {
		const defs = new Map();
		const disposed = [];
		const session = { id, header, snapshotEvents: () => events };
		const ctx = { tools: { register: (def) => { defs.set(def.name, def); return () => { disposed.push(def.name); defs.delete(def.name); }; } } };
		return { defs, disposed, session, ctx, agent: { session, cwd: base, ctx } };
	};
	const emitCreated = (a) => hooks.get('agent/created')({ agent: a });

	const main = makeAgent('session-main', {}, []);
	emitCreated(main.agent);
	eq([...main.defs.keys()].sort().join(','), 'add_memory,edit_memory', 'a main agent gets add_memory and edit_memory');

	// 普通子代理（非 fork）：一个都不挂
	const plain = makeAgent('session-plain', { origin: 'subagent', parentSession: 'session-main' }, []);
	emitCreated(plain.agent);
	eq(plain.defs.size, 0, 'a plain (non-fork) subagent mounts neither, as before');

	// 未压缩的 fork 子代理：临时挂两个，只为对齐前缀缓存
	const forkEvents = [];
	const fork = makeAgent('session-fork', { origin: 'subagent', isSeeded: true, parentSession: 'session-main' }, forkEvents);
	emitCreated(fork.agent);
	eq([...fork.defs.keys()].sort().join(','), 'add_memory,edit_memory', 'an uncompressed fork subagent temporarily mounts both so the tools:sdk prefix stays byte-identical');

	// 挂着也调不动：两个入口都硬拒，文案与常量逐字一致
	const beforeCards = readIndexEntries(dir).length;
	for (const [name, args] of [['add_memory', { index: 'fork try', body: 'b' }], ['edit_memory', { slug: 'nope', body: 'b' }]]) {
		let threw;
		try {
			await fork.defs.get(name).execute(args, { agent: fork.agent, cwd: base });
		} catch (error) {
			threw = String(error.message);
		}
		eq(threw, MEMORY_READONLY_ERROR, 'a mounted ' + name + ' still refuses a subagent with the documented wording');
	}
	eq(readIndexEntries(dir).length, beforeCards, 'the refused calls wrote nothing');

	// 收到 compaction/summary：两个工具立刻卸载
	forkEvents.push({ type: 'compaction/summary' });
	hooks.get('session/event')(fork.session, { type: 'compaction/summary' });
	eq(fork.disposed.slice().sort().join(','), 'add_memory,edit_memory', 'compaction/summary disposes both tools on that session');
	eq(fork.defs.size, 0, 'and they leave the agent catalog');
	hooks.get('session/event')(fork.session, { type: 'compaction/summary' });
	eq(fork.disposed.length, 2, 'a repeated compaction/summary does not dispose twice');
	emitCreated(fork.agent);
	eq(fork.defs.size, 0, 'a fork that already compacted is not remounted');

	// 已压缩会话重启恢复：一开始就不挂
	const restarted = makeAgent('session-restarted', { origin: 'subagent', isSeeded: true, parentSession: 'session-main' }, [{ type: 'compaction/summary' }]);
	emitCreated(restarted.agent);
	eq(restarted.defs.size, 0, 'a compacted fork restored after a restart is not mounted at all');
	ok(hasCompacted(restarted.session) === true, 'hasCompacted reads the log, not a memory flag');
	ok(hasCompacted({}) === false, 'hasCompacted is false when the session cannot be read');

	// 兜底：agent/created 时 ctx.tools 还没就绪，主 pre-step 里的 retryAttach 补挂一次
	const late = makeAgent('session-late', { origin: 'subagent', isSeeded: true, parentSession: 'session-main' }, []);
	const lateCtx = late.agent.ctx;
	late.agent.ctx = {};
	emitCreated(late.agent);
	eq(late.defs.size, 0, 'nothing mounts while ctx.tools is unavailable');
	late.agent.ctx = lateCtx;
	disposeAll.retryAttach(late.agent);
	eq([...late.defs.keys()].sort().join(','), 'add_memory,edit_memory', 'retryAttach mounts them once ctx.tools is ready');
	const mainBefore = main.defs.size;
	disposeAll.retryAttach(main.agent);
	eq(main.defs.size, mainBefore, 'retryAttach never duplicates a mount');

	// 主代理收到 compaction/summary：绝不能被误卸，两个工具必须继续保留
	hooks.get('session/event')(main.session, { type: 'compaction/summary' });
	eq(main.disposed.length, 0, 'compaction/summary on a main session never disposes its memory tools');
	eq([...main.defs.keys()].sort().join(','), 'add_memory,edit_memory', 'main session keeps add_memory and edit_memory after compaction');

	// agent/disposed 释放
	hooks.get('agent/disposed')({ agent: main.agent });
	eq(main.defs.size, 0, 'agent/disposed releases the mounted tools');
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

// --- 8. 注入：全文只在首次与压缩找回时下发，其余只发 diff -------------------
{
	const injectDir = join(base, '.dsh', 'knowledge', 'feedface');
	mkdirSync(injectDir, { recursive: true });
	const injectSession = { id: 'session-feedface-0000-4000-8000-000000000002', header: {}, surface: { nodes: [] }, eventAt: () => undefined };
	const hooks = new Map();
	const host = { on: (key, fn) => { hooks.set(key, fn); return () => {}; }, get: () => undefined, logger: {} };
	const inject = makeMemoryInjector(host, () => null);
	// 更新摘要只有走过工具才会攒下来，所以每次变动都直接调工具的 execute。
	const registered = new Map();
	const agentTools = { register: (tool) => { registered.set(tool.name, tool); return () => {}; } };
	const agent = { session: injectSession, cwd: base, ctx: { tools: agentTools } };
	// 工具面与注入器各有自己的 `session/event` 处理器，这里各用一张表，别互相覆盖。
	const toolHooks = new Map();
	const toolHost = { on: (key, fn) => { toolHooks.set(key, fn); return () => {}; }, get: () => undefined, logger: {}, tools: agentTools };
	wireMemoryTools(toolHost, () => null);
	toolHooks.get('agent/created')({ agent });
	const call = (name, args) => registered.get(name).execute(args, { agent, cwd: base });
	const kinds = (messages) => messages.map((m) => m.source?.kind);
	// 一条消息里的正文，拼起来看。
	const textOf = (message) => (message.content ?? []).map((part) => String(part?.text ?? '')).join('');
	const say = (messages) => textOf(messages[0] ?? {});

	const first = await inject(agent, undefined);
	eq(kinds(first).join(','), 'memory-index', 'the first step injects the full memory index as resident context');
	eq(first[0]?.source?.baseline, true, 'the full index is a baseline, so the compaction recheck can find it');
	ok(textOf(first[0]).includes('<memory_index>'), 'the first message carries the whole index block');
	const second = await inject(agent, undefined);
	eq(second.length, 0, 'an unchanged index is not injected again');

	const one = await call('add_memory', { index: '标题一', body: '第一行\n第二行' });
	const added = await inject(agent, undefined);
	eq(added.length, 1, 'an update is exactly ONE message, never a notice plus a full index');
	eq(kinds(added).join(','), 'memory-index-diff', 'and that message is the diff, not the full index');
	eq(added[0]?.source?.baseline, undefined, 'the diff is not a baseline, so the recheck cannot mistake it for one');
	ok(say(added).includes('Added: 标题一'), 'the diff names the added entry', say(added));
	ok(!say(added).includes('<memory_index>'), 'the diff does not re-print the whole index');
	const quiet = await inject(agent, undefined);
	eq(quiet.length, 0, 'with nothing new, the next step is quiet');

	// 正文末尾追加一行：删 0 行、加 1 行。
	const added2 = await call('add_memory', { index: '标题二', body: '乙' });
	await inject(agent, undefined);
	await call('edit_memory', { slug: added2.slug, body: '乙\n丙' });
	const appended = await inject(agent, undefined);
	eq(kinds(appended).join(','), 'memory-index-diff', 'a body change is a diff too');
	ok(say(appended).includes('index 2: -0,+1'), 'appending a line reads -0,+1 at the entry position', say(appended));
	ok(!say(appended).includes('Added') && !say(appended).includes('Deleted'), 'a body change is neither an add nor a delete');
	// 只有三类行：改正文 / 改标题都走 index N: -a,+b，没有单独的「正文更新」行类型。
	ok(!say(appended).includes('Updated'), 'there is no Updated line kind: a body edit is an index line, not an Updated line', say(appended));

	// 换掉那一行：删 1 行、加 1 行。
	await call('edit_memory', { slug: added2.slug, body: '乙\n丁' });
	const replaced = await inject(agent, undefined);
	ok(say(replaced).includes('index 2: -1,+1'), 'replacing a line reads -1,+1', say(replaced));
	ok(!say(replaced).includes('Updated'), 'a retitle or rewrite never produces an Updated line either');

	// 只改标题、正文没动：索引行换了一行，就是 -1,+1，不能报 -0,+0（那等于说这步什么都没改）。
	await call('edit_memory', { slug: added2.slug, index: '标题二改' });
	const retitled = await inject(agent, undefined);
	eq(kinds(retitled).join(','), 'memory-index-diff', 'a retitle is a diff too');
	ok(say(retitled).includes('index 2: -1,+1'), 'a retitle alone reads -1,+1, never -0,+0', say(retitled));
	ok(!say(retitled).includes('-0,+0'), 'the retitle line never claims nothing changed');
	ok(!say(retitled).includes('Updated'), 'a retitle is an index line, not an Updated line');

	// 上一步的 diff 已经消化完，删除落在干净的一步上。
	const drained = await inject(agent, undefined);
	eq(drained.length, 0, 'the replace diff was drained by the next step');

	// 删除：标题从删之前的那份索引里取。
	const deleted = await call('edit_memory', { slug: one.slug, delete: true });
	eq(deleted.deleted, true, 'the entry is gone from the index');
	const removed = await inject(agent, undefined);
	eq(kinds(removed).join(','), 'memory-index-diff', 'a delete is a diff');
	ok(say(removed).includes('Deleted: 标题一'), 'the delete names the entry by its title', say(removed));

	// 压缩之后全文被挤出 surface：重发整份，而不是补一段 diff。
	const beforeCompact = await inject(agent, undefined);
	eq(beforeCompact.length, 0, 'still quiet before the compaction');
	hooks.get('session/event')(injectSession, { type: 'compaction/end' });
	const afterCompact = await inject(agent, undefined);
	eq(kinds(afterCompact).join(','), 'memory-index', 'after compaction the full index is reinjected');
	eq(afterCompact[0]?.source?.baseline, true, 'and the reinjection is a baseline again');
	ok(textOf(afterCompact[0]).includes('<memory_index>'), 'the reinjection is the whole index, not a diff');

	writeFileSync(join(injectDir, 'project.md'), '这个对话在验证记忆系统。', 'utf8');
	const withProject = await inject(agent, undefined);
	eq(kinds(withProject).join(','), 'memory-project', 'project.md is injected once it exists');
	ok(projectPrompt(injectDir)?.includes('这个对话在验证记忆系统'), 'the project prompt carries the file text');
	const quietProject = await inject(agent, undefined);
	eq(quietProject.length, 0, 'and an unchanged project.md is not re-injected');
}

// --- 9. 摘要队列、行数口径与索引渲染 ----------------------------------------
{
	eq(takeMemoryNotices('session-none').length, 0, 'no notice is pending for a session that did nothing');
	eq(countLineDelta('a\nb', 'a\nb\nc'), { minus: 0, plus: 1 }, 'appending a line is -0,+1');
	eq(countLineDelta('a\nb', 'a\nc'), { minus: 1, plus: 1 }, 'replacing a line is -1,+1');
	eq(countLineDelta('a\nb', 'a\nb'), { minus: 0, plus: 0 }, 'an unchanged body is -0,+0 at the function level - the tool turns a title-only change into -1,+1 itself');

	const before = [{ slug: 'a-1', index: '甲' }, { slug: 'b-2', index: '乙' }];
	const after = [{ slug: 'a-1', index: '甲改' }, { slug: 'c-3', index: '丙' }];
	const delta = diffIndexEntries(before, after);
	eq(delta.changed.length, 1, 'diffIndexEntries reports the retitled entry');
	eq(delta.added.join(','), '丙', 'diffIndexEntries reports the new entry by title');
	eq(delta.deleted.join(','), '乙', 'diffIndexEntries reports the removed entry by title');

	eq(renderIndexUpdate([]), undefined, 'no rows renders nothing rather than an empty block');
	ok(renderIndexUpdate([{ kind: 'add', title: '丙' }]).includes('Added: 丙'), 'renderIndexUpdate renders an add row');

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