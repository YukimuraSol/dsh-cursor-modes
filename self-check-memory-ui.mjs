#!/usr/bin/env node
// self-check-memory-ui.mjs — 设置页「会话记忆」一栏：路由形状、slug 白名单、
// 归档排除、卡片摘录截断、节注册与中英词条（0.7.6）。
//
// 不碰真实例，也不开浏览器：假 workspaceRegistry + 临时知识库目录，直接驱动
// lib/memory-routes.js 的三个 handler。浏览器那一层由 4000 上的实机验证负责，
// 这里只保证「页面读到的数据和模型读到的是同一批文件」这条前提成立。
//
// Usage: node self-check-memory-ui.mjs

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	CARD_EXCERPT_CHARS,
	PROJECT_FILE,
	addMemoryCard,
	isCardSlug,
	memoryDirFor,
	memorySummaryFor,
	readMemoryView
} from './lib/memory.js';
import { MEMORY_CARD_PATH, MEMORY_CARDS_PATH, MEMORY_SESSIONS_PATH, isRootSessionHeader, makeMemoryRoutes } from './lib/memory-routes.js';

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

const here = dirname(fileURLToPath(import.meta.url));
const base = mkdtempSync(join(tmpdir(), 'dsh-memory-ui-'));

/** A fake host bag: memoryDirFor only needs `get('agents')` and may have neither. */
const host = { get: () => undefined };
const makeHost = () => host;

/** Two sessions in one workspace plus one archived session, all with headers. */
const WITH_MEMORY = 'session-aaaaaaaa-0000-4000-8000-000000000001';
const NO_MEMORY = 'session-bbbbbbbb-0000-4000-8000-000000000002';
const ARCHIVED = 'session-cccccccc-0000-4000-8000-000000000003';
const headerOf = (id) => ({ id, cwd: base, createdAt: 1_700_000_000_000 });

const seeded = memoryDirFor(base, { id: WITH_MEMORY }, host);
mkdirSync(seeded, { recursive: true });
addMemoryCard(seeded, { index: '第一条记忆', body: '正文一。' });
addMemoryCard(seeded, { index: '第二条记忆', body: '正文二。'.repeat(60) });
writeFileSync(join(seeded, PROJECT_FILE), '# 规矩\n\n## 一\n- 甲\n', 'utf8');

const registry = {
	archivedSessionIds: [ARCHIVED],
	list: () => [
		{ id: 'ws-1', title: '工作区1', sessionIds: [WITH_MEMORY, NO_MEMORY, ARCHIVED] },
		{ id: 'ws-2', title: '工作区2', sessionIds: [] }
	],
	readSessionHeader: async (id) => (id === WITH_MEMORY || id === NO_MEMORY || id === ARCHIVED ? headerOf(id) : undefined)
};
/** A stored title is a `session/title` event, so the fake resolver is the only source. */
const titleOf = async (id) => 'title of ' + id;

/** Run one route handler against a synthetic req/res pair. */
function call(route, url, method = 'GET') {
	return new Promise((resolve) => {
		const chunks = [];
		const req = { method, url, remoteAddress: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1' }, [Symbol.asyncIterator]: async function* () {} };
		const res = {
			writeHead(status) { this.status = status; },
			end(body) { resolve({ status: this.status, body: JSON.parse(body) }); }
		};
		Promise.resolve(route.handler(req, res)).then(() => {
			if (chunks.length === 0 && res.status === undefined) resolve({ status: 0, body: null });
		});
	});
}

// --- 1. 路由形状 ------------------------------------------------------------
{
	const routes = makeMemoryRoutes(registry, makeHost, titleOf);
	eq(routes.map((r) => r.path), [MEMORY_SESSIONS_PATH, MEMORY_CARDS_PATH, MEMORY_CARD_PATH], 'the three memory routes are registered in order');
	ok(routes.every((r) => r.kind === 'exact'), 'every memory route is an exact-path route');
	ok(routes.every((r) => typeof r.handler === 'function'), 'every memory route has a handler');
	eq(MEMORY_SESSIONS_PATH, '/api/dsh-cursor-modes/memory/sessions', 'sessions path');
	eq(MEMORY_CARDS_PATH, '/api/dsh-cursor-modes/memory/cards', 'cards path');
	eq(MEMORY_CARD_PATH, '/api/dsh-cursor-modes/memory/card', 'card path');
}

// --- 2. sessions: 排除已归档 + 只读 + 目录/计数 ------------------------------
{
	const routes = makeMemoryRoutes(registry, makeHost, titleOf);
	const answer = await call(routes[0], MEMORY_SESSIONS_PATH);
	eq(answer.status, 200, 'sessions answers 200');
	const rows = answer.body.value.sessions;
	eq(rows.length, 2, 'only the two unarchived sessions are listed');
	ok(!rows.some((r) => r.sessionId === ARCHIVED), 'the archived session is excluded');
	const withMemory = rows.find((r) => r.sessionId === WITH_MEMORY);
	eq(withMemory?.cardCount, 2, 'the seeded tree reports its two cards');
	eq(withMemory?.hasProject, true, 'the seeded tree reports its project.md');
	eq(withMemory?.memoryDir, seeded, 'the row carries the same directory the tools write to');
	eq(withMemory?.title, 'title of ' + WITH_MEMORY, 'the row carries the title the title resolver reports');
	const untitled = await call(makeMemoryRoutes({ ...registry, list: () => [{ id: 'ws-3', title: 'w', sessionIds: [NO_MEMORY] }] }, makeHost, async () => undefined)[0], MEMORY_SESSIONS_PATH);
	eq(untitled.body.value.sessions[0].title, null, 'a session with no session/title event reports null, not a guessed title');
	const empty = rows.find((r) => r.sessionId === NO_MEMORY);
	eq(empty?.cardCount, 0, 'a tree with no memory reports zero cards');
	eq(empty?.hasProject, false, 'a tree with no memory reports no project.md');

	const post = await call(routes[0], MEMORY_SESSIONS_PATH, 'POST');
	eq(post.status, 405, 'a non-GET is refused with 405');
	eq(post.body.code, 'method-not-allowed', 'and names the refusal');
}

// --- 3. cards: project.md 全文 + 摘要截断 -----------------------------------
{
	const routes = makeMemoryRoutes(registry, makeHost, titleOf);
	const answer = await call(routes[1], MEMORY_CARDS_PATH + '?session=' + WITH_MEMORY);
	eq(answer.status, 200, 'cards answers 200');
	const value = answer.body.value;
	ok(typeof value.project === 'string' && value.project.includes('# 规矩'), 'project.md comes back verbatim');
	eq(value.cards.length, 2, 'both cards come back');
	eq(value.cards[0].index, '第一条记忆', 'the card keeps the index title');
	ok(value.cards.every((c) => c.excerpt.length <= CARD_EXCERPT_CHARS), 'every excerpt is truncated to the cap');
	ok(value.cards[1].bytes > CARD_EXCERPT_CHARS, 'the long card reports its full size, not the excerpt size');
	ok(value.cards.some((c) => c.excerpt.length < c.bytes), 'at least one excerpt is shorter than its card');

	const unknown = await call(routes[1], MEMORY_CARDS_PATH + '?session=' + encodeURIComponent('session-nope-0000-4000-8000-000000000000'));
	eq(unknown.status, 400, 'an unknown session is refused with 400');
	eq(unknown.body.code, 'unknown-session', 'and names the refusal');
}

// --- 4. card: 白名单 + 全文 ------------------------------------------------
{
	const routes = makeMemoryRoutes(registry, makeHost, titleOf);
	const slug = readMemoryView(seeded).cards[0].slug;
	const answer = await call(routes[2], MEMORY_CARD_PATH + '?session=' + WITH_MEMORY + '&slug=' + slug);
	eq(answer.status, 200, 'card answers 200 for a valid slug');
	eq(answer.body.value.body, '正文一。', 'the full body comes back');
	for (const bad of ['../INDEX', '..\\INDEX', '/etc/passwd', 'C:\\x', 'Upper', 'index.md', '', 'a b']) {
		const refused = await call(routes[2], MEMORY_CARD_PATH + '?session=' + WITH_MEMORY + '&slug=' + encodeURIComponent(bad));
		eq(refused.status === 400 && refused.body.code === 'invalid-slug', true, 'slug ' + JSON.stringify(bad) + ' is refused');
	}
	ok(isCardSlug('abc-123') && !isCardSlug('Abc'), 'isCardSlug mirrors the route whitelist');

	const missing = await call(routes[2], MEMORY_CARD_PATH + '?session=' + WITH_MEMORY + '&slug=no-such-card');
	eq(missing.status, 404, 'a well-formed but absent slug is 404, not a path error');
	eq(missing.body.code, 'unknown-card', 'and names the refusal');
}

// --- 5. 与工具路径同一事实 --------------------------------------------------
{
	const summary = memorySummaryFor(base, { id: WITH_MEMORY }, host);
	eq(summary.memoryDir, seeded, 'memorySummaryFor resolves the same directory');
	eq(summary.cardCount, 2, 'and the same card count the routes report');
	const view = readMemoryView(seeded);
	eq(view.cards.length, 2, 'readMemoryView agrees with the index');
	ok(existsSync(join(seeded, PROJECT_FILE)), 'project.md exists on disk where the view says it does');
}

// --- 6. 客户端节注册与词条 --------------------------------------------------
{
	const client = readFileSync(join(here, 'lib/client.js'), 'utf8');
	ok(client.includes('name: "settings.section"'), 'the client registers a settings.section');
	ok(client.includes('id: "cursor-modes"'), 'with the unified cursor-modes id');
	ok(!client.includes('name: "settings.plugins.tab"'), 'settings.plugins.tab registration is removed');
	ok(!client.includes('id: "session-memory"'), 'standalone session-memory section is removed');
	const orderMatch = /id: "cursor-modes",\s*order: (\d+)/.exec(client);
	eq(orderMatch?.[1], '98', 'and the order that places it before unrestricted (99) and 侧边卡片 (100)');
	ok(/label: \(\) => t\("cm\.label"\)/.test(client), 'the label comes from the dictionary, not a literal');
	ok(client.includes('locale: NS'), 'the registration declares its locale namespace');
	ok(!/VOzbGW_/.test(client), 'the client never styles an official shell class');

	const keysOf = (from) => {
		const seg = client.slice(from, from + 9000);
		const end = seg.search(/\n\t\t\};/);
		const body = end > 0 ? seg.slice(0, end) : seg;
		return [...body.matchAll(/"([a-zA-Z0-9._]+)":/g)].map((m) => m[1]);
	};
	const zh = keysOf(client.indexOf('const zh = {'));
	const en = keysOf(client.indexOf('const en = {'));
	eq(zh.length, en.length, 'the two dictionaries have the same key count');
	const memoryZh = zh.filter((k) => k.startsWith('memory.'));
	eq(memoryZh.length, 15, 'fifteen memory.* keys exist');
	eq(memoryZh.every((k) => en.includes(k)), true, 'every memory.* key exists in both dictionaries');

	// The list has exactly ONE control beside the title: the search box. The
	// time-range select went on 2026-12-09 (0.7.7) and the project select went
	// the same day, because "全部项目/工作区2/工作区1" scrolled off the popover once
	// there were six workspaces — folding the groups covers the same ground.
	eq((client.match(/className: "cm-mem_search"/g) ?? []).length, 1, 'the search box is the only filter');
	ok(!/cm-mem_select/.test(client), 'no select survives in the panel');
	// Folding: the group head is a button that toggles one workspace, and a search
	// hit overrides the fold so a match can never hide inside a collapsed group.
	ok(client.includes('const folded = needle === "" && collapsed.has(group.name)'), 'a search hit overrides the fold');
	ok(/aria-expanded/.test(client) && client.includes('setCollapsed((current) =>'), 'the group head is an aria-expanded toggle');
	ok(!/withinRange/.test(client), 'the time-window predicate is gone');
	ok(!/setRange/.test(client) && !/value: range/.test(client), 'and so is the state its select was bound to');
	ok(!/className: "cm-mem_rowMeta"/.test(client), 'the session-memory list row omits the noisy age/path meta line');
	for (const key of ['memory.timeAll', 'memory.timeDay', 'memory.timeWeek', 'memory.timeMonth']) {
		ok(!client.includes('"' + key + '"'), 'no dictionary entry is left for the removed filter: ' + key);
		ok(!zh.includes(key) && !en.includes(key), 'and neither dictionary keeps it: ' + key);
	}

	const routesSource = readFileSync(join(here, 'lib/memory-routes.js'), 'utf8');
	ok(/isLoopbackRequest/.test(routesSource), 'every route goes through the loopback gate');
	ok(/if \(refuseIfNotReadable\(req, res\)\) return;/.test(routesSource), 'and returns early when the gate refuses');
	ok(!/writeFileSync|rmSync|unlink/.test(routesSource), 'the route module writes nothing');

	// --- 8. 只列主代理会话 ---------------------------------------------------
	{
		// The predicate itself: a root header carries neither field; one or both of
		// them marks a child (a spawned subagent, or a fork of its parent).
		eq(isRootSessionHeader(headerOf(WITH_MEMORY)), true, 'a plain header names a root session');
		eq(isRootSessionHeader({ ...headerOf('x'), origin: 'subagent' }), false, 'an origin marker alone marks a child');
		eq(isRootSessionHeader({ ...headerOf('x'), parentSession: WITH_MEMORY }), false, 'a parent link alone marks a child');
		eq(isRootSessionHeader({ ...headerOf('x'), origin: 'subagent', parentSession: WITH_MEMORY }), false, 'both markers still mark a child');
		eq(isRootSessionHeader(undefined), false, 'no header is not a row');

		// Driven through the routes, not just the predicate: a child sitting in the
		// registry must produce no list row and no detail answer.
		const CHILD = 'session-dddddddd-0000-4000-8000-000000000004';
		const STRANGER = 'session-eeeeeeee-0000-4000-8000-000000000005';
		const childHeader = { ...headerOf(CHILD), origin: 'subagent', parentSession: WITH_MEMORY };
		const childRegistry = {
			archivedSessionIds: [],
			list: () => [{ id: 'ws-1', title: '工作区1', sessionIds: [WITH_MEMORY, CHILD] }],
			readSessionHeader: async (id) => (id === CHILD ? childHeader : id === WITH_MEMORY ? headerOf(id) : undefined)
		};
		const childRoutes = makeMemoryRoutes(childRegistry, makeHost, titleOf);
		const listed = await call(childRoutes[0], MEMORY_SESSIONS_PATH);
		eq(listed.body.value.sessions.map((r) => r.sessionId), [WITH_MEMORY], 'the child gets no row while its parent keeps one');
		const childCards = await call(childRoutes[1], MEMORY_CARDS_PATH + '?session=' + CHILD);
		eq(childCards.status, 400, 'the cards route refuses a child session');
		const strangerCards = await call(childRoutes[1], MEMORY_CARDS_PATH + '?session=' + STRANGER);
		eq(childCards.body, strangerCards.body, 'the child refusal is identical to an unknown session refusal');

		ok(/export function isRootSessionHeader/.test(routesSource), 'the predicate is exported so the checks can drive it');
		ok(routesSource.includes("header.origin !== 'subagent'") && routesSource.includes('header.parentSession === undefined'), 'the predicate reads both header fields');
		const readAt = routesSource.indexOf('registry.readSessionHeader(sessionId)');
		const guardAt = routesSource.indexOf('if (!isRootSessionHeader(header)) return undefined;');
		ok(readAt > 0 && guardAt > readAt, 'describe guards the row right after it reads the header');
	}
}

rmSync(base, { recursive: true, force: true });
console.log('');
console.log(failures.length === 0 ? 'all ' + passed + ' checks passed' : failures.length + ' FAILED of ' + (passed + failures.length));
if (failures.length > 0) {
	for (const line of failures) console.log('  - ' + line);
	process.exitCode = 1;
}
