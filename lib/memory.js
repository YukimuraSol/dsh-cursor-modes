/**
 * 会话树共享的结构化记忆：索引 + 卡片（2026-12-08，0.7.0）。
 *
 * 存储形如：
 *
 *   <cwd>/.dsh/knowledge/<rootKey>/
 *     INDEX.md        ← 每行一条 `- <slug>: <index>`
 *     project.md      ← 会话树级工作规范，主代理直接 write/edit
 *     <slug>.md       ← 卡片正文
 *
 * `rootKey` 是**会话树的根**（沿 header.parentSession 上溯）的前 8 位 id，所以
 * 一个会话和它派出的子代理、它 fork 出来的会话读到的是同一份记忆。上溯只走
 * 活着的 Agent 注册表：一个读不到 header 的祖先就是链的尽头，这时以能读到的
 * 最远祖先为准。ponytail: 链断了就退化成"以最近的可见祖先为根"，代价是那种
 * 情况下子代理可能建出第二个目录；升级路径是读 session store。
 *
 * 记忆**不放在插件包目录**：那里每次升级被整包替换，用户的记忆会跟着没。
 *
 * @module dsh-cursor-modes/memory
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sessionShortCode } from './state.js';

/** The knowledge root, relative to a session's working directory. */
export const KNOWLEDGE_DIR_NAME = '.dsh';
export const KNOWLEDGE_SUBDIR = 'knowledge';

/** 索引行的正文上限（字符数，超了只提醒不拒绝）。 */
export const INDEX_SOFT_CHARS = 20;

/** 卡片正文上限（UTF-8 字节，硬校验）。 */
export const BODY_MAX_BYTES = 2048;

/** `project.md`：会话树级工作规范，不走记忆工具。 */
export const PROJECT_FILE = 'project.md';
export const INDEX_FILE = 'INDEX.md';

/** 会话树上溯的最大深度：防环，也给一条失控的链封顶。 */
const MAX_ANCESTOR_DEPTH = 16;

/** 读文本，读不到返回 undefined（不存在、是目录、权限）。 */
function readTextSafe(path) {
	try {
		if (!statSync(path).isFile()) return undefined;
		return readFileSync(path, 'utf8');
	} catch {
		return undefined;
	}
}

/**
 * 一棵会话树的根会话 id。
 *
 * @param {object} session 当前 session
 * @param {object} [host] 注入组 host，用于读活着的 Agent 注册表
 * @returns {string} 根会话 id（读不到任何祖先时就是它自己）
 */
export function sessionRootId(session, host) {
	const selfId = String(session?.id ?? '');
	if (selfId === '') return selfId;
	const agents = host?.get?.('agents');
	const seen = new Set([selfId]);
	let id = selfId;
	for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
		const live = id === selfId ? session : agents?.get?.(id)?.session;
		const header = live?.header !== undefined && live?.header !== null
			? live.header
			: (typeof live?.requestHeader === 'function' ? live.requestHeader() : undefined);
		const parent = header?.parentSession;
		if (typeof parent !== 'string' || parent === '' || seen.has(parent)) break;
		seen.add(parent);
		id = parent;
	}
	return id;
}

/**
 * 本会话树的记忆目录。
 *
 * @param {string} baseDir 会话的工作目录
 * @param {object} session 当前 session
 * @param {object} [host] 注入组 host
 * @returns {string} 绝对路径
 */
export function memoryDirFor(baseDir, session, host) {
	const key = sessionShortCode(sessionRootId(session, host));
	return resolve(join(baseDir, KNOWLEDGE_DIR_NAME, KNOWLEDGE_SUBDIR, key));
}

/** 一个路径是否落在记忆目录里（含子路径）。 */
export function isInsideMemoryDir(path, dir) {
	if (typeof path !== 'string' || path.trim() === '') return false;
	const abs = resolve(path.trim());
	const base = resolve(dir);
	const fold = process.platform === 'win32' ? (v) => v.toLowerCase() : (v) => v;
	return fold(abs).startsWith(fold(base) + (process.platform === 'win32' ? '\\' : '/'));
}

/** 索引条目：从 INDEX.md 解析出的 `- slug: 标题`。 */
export function parseIndex(text) {
	const entries = [];
	for (const line of String(text ?? '').split(/\r?\n/)) {
		const match = /^\s*-\s*([a-z0-9][a-z0-9-]*)\s*:\s*(.*)$/.exec(line);
		if (match === null) continue;
		entries.push({ slug: match[1], index: match[2].trim() });
	}
	return entries;
}

/** 把条目渲染成 INDEX.md 的正文。 */
export function renderIndex(entries) {
	if (entries.length === 0) return '# Memory index\n\n(empty)\n';
	return '# Memory index\n\n' + entries.map((e) => `- ${e.slug}: ${e.index}`).join('\n') + '\n';
}

/** 读一个目录的索引条目。 */
export function readIndexEntries(dir) {
	return parseIndex(readTextSafe(join(dir, INDEX_FILE)));
}

/** 写回 INDEX.md（全量重排，不做增量）。 */
export function writeIndexEntries(dir, entries) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, INDEX_FILE), renderIndex(entries), 'utf8');
}

/**
 * 由标题生成 slug：ASCII 部分当作可读前缀，哈希保证唯一。
 *
 * 中文标题没有可用的 ASCII 前缀，退化成 `m-<hash>`；同一标题重复 add 会撞上
 * 同一个 slug，这时报错让调用方改用 edit_memory，而不是悄悄覆盖一条卡片。
 */
export function slugFor(index) {
	const text = String(index ?? '').trim();
	const base = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
	const hash = createHash('sha1').update(text).digest('hex').slice(0, 8);
	return base === '' ? `m-${hash}` : `${base}-${hash}`;
}

/** 一张卡片的绝对路径。 */
export function cardPathFor(dir, slug) {
	return join(dir, `${slug}.md`);
}

/** 字符数（按 code point，中文一个字算一个）。 */
export function charCount(text) {
	return [...String(text ?? '')].length;
}

/** UTF-8 字节数。 */
export function byteLength(text) {
	return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/**
 * 新增一条记忆卡片。
 *
 * @returns {{ slug: string, warning?: string }}
 * @throws {Error} 正文超限、标题为空、slug 已被占用
 */
export function addMemoryCard(dir, { index, body }) {
	const title = String(index ?? '').trim();
	if (title === '') throw new Error('add_memory needs a non-empty index (the one-line title).');
	const text = String(body ?? '');
	if (byteLength(text) > BODY_MAX_BYTES) {
		throw new Error(`memory body is ${byteLength(text)} bytes; the limit is ${BODY_MAX_BYTES}. Split it or trim it.`);
	}
	const slug = slugFor(title);
	const entries = readIndexEntries(dir);
	if (entries.some((e) => e.slug === slug)) {
		throw new Error(`a card with this title already exists (${slug}); use edit_memory to revise it.`);
	}
	mkdirSync(dir, { recursive: true });
	writeFileSync(cardPathFor(dir, slug), text, 'utf8');
	writeIndexEntries(dir, [...entries, { slug, index: title }]);
	const chars = charCount(title);
	if (chars > INDEX_SOFT_CHARS) {
		return { slug, warning: `index is ${chars} characters; keep it under ${INDEX_SOFT_CHARS} so the index stays scannable.` };
	}
	return { slug };
}

/**
 * 修改或删除一条记忆卡片。
 *
 * @returns {{ slug: string, deleted?: boolean, warning?: string }}
 * @throws {Error} 找不到 slug、正文超限
 */
export function editMemoryCard(dir, { slug, index, body, delete: remove }) {
	const key = String(slug ?? '').trim();
	const entries = readIndexEntries(dir);
	const at = entries.findIndex((e) => e.slug === key);
	if (at === -1) throw new Error(`no memory card named "${key}". Call read_memory for the current index.`);
	if (remove === true) {
		rmSync(cardPathFor(dir, key), { force: true });
		writeIndexEntries(dir, entries.filter((_, i) => i !== at));
		return { slug: key, deleted: true };
	}
	const nextTitle = index === undefined || index === null || String(index).trim() === ''
		? entries[at].index
		: String(index).trim();
	let warning;
	if (body !== undefined && body !== null) {
		const text = String(body);
		if (byteLength(text) > BODY_MAX_BYTES) {
			throw new Error(`memory body is ${byteLength(text)} bytes; the limit is ${BODY_MAX_BYTES}. Split it or trim it.`);
		}
		writeFileSync(cardPathFor(dir, key), text, 'utf8');
	}
	const chars = charCount(nextTitle);
	if (chars > INDEX_SOFT_CHARS) warning = `index is ${chars} characters; keep it under ${INDEX_SOFT_CHARS} so the index stays scannable.`;
	const next = entries.slice();
	next[at] = { slug: key, index: nextTitle };
	writeIndexEntries(dir, next);
	return warning === undefined ? { slug: key } : { slug: key, warning };
}

/** 读一张卡片的正文，没有就是 undefined。 */
export function readMemoryCard(dir, slug) {
	const key = String(slug ?? '').trim();
	if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) return undefined;
	return readTextSafe(cardPathFor(dir, key));
}

/** 记忆目录下的卡片文件名（自检用）。 */
export function listCardFiles(dir) {
	try {
		return readdirSync(dir).filter((name) => name.endsWith('.md') && name !== INDEX_FILE && name !== PROJECT_FILE);
	} catch {
		return [];
	}
}

/**
 * 两份正文的行级差异：删了几行、加了几行。
 *
 * 剥掉公共前缀与公共后缀，中间剩下的才是真改动——末尾追加一行是 `{0,1}`，
 * 换掉一行是 `{1,1}`，不会因为整段重排而报成 `{-10,+10}`。
 *
 * ponytail: 只做公共前后缀，不做逐行对齐；一张卡片 2KB 上限，报大一点也不影响
 * 判断"改了多少"。升级路径是引一段真正的 diff。
 */
export function countLineDelta(before, after) {
	const a = String(before ?? '').split('\n');
	const b = String(after ?? '').split('\n');
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	return { minus: a.length - head - tail, plus: b.length - head - tail };
}

/**
 * 索引层面的变化：标题改了几条、加了哪些、删了哪些。
 *
 * @returns {{ changed: {slug: string, before: string, after: string}[], added: string[], deleted: string[] }}
 */
export function diffIndexEntries(prev, next) {
	const before = new Map((prev ?? []).map((e) => [e.slug, e.index]));
	const after = new Map((next ?? []).map((e) => [e.slug, e.index]));
	const changed = [];
	const added = [];
	const deleted = [];
	for (const [slug, title] of after) {
		const old = before.get(slug);
		if (old === undefined) added.push(title);
		else if (old !== title) changed.push({ slug, before: old, after: title });
	}
	for (const [slug, title] of before) {
		if (!after.has(slug)) deleted.push(title);
	}
	return { changed, added, deleted };
}

/**
 * 注入用的更新块：一行描述一处变化，没有变化就是 undefined。
 *
 * @param {{kind: string, title: string, minus?: number, plus?: number}[]} rows
 * @returns {string | undefined}
 */
export function renderIndexUpdate(rows) {
	const lines = [];
	for (const row of rows ?? []) {
		const title = String(row?.title ?? '').trim();
		if (row?.kind === 'update') lines.push(`index ${String(row.n)}: -${String(row.minus ?? 0)},+${String(row.plus ?? 0)}`);
		else if (row?.kind === 'add') lines.push(`Added: ${title}`);
		else if (row?.kind === 'delete') lines.push(`Deleted: ${title}`);
	}
	if (lines.length === 0) return undefined;
	return `<memory_update>\n这是本会话树知识库目录的变化，按行号应用到你手里那份目录上（第 N 条指改动后的序号）；正文缺了哪一条就用 read_memory 读。\n\n${lines.join('\n')}\n</memory_update>`;
}

/** 注入用的索引正文：条目清单 + 一句怎么维护。 */
export function memoryIndexPrompt(dir) {
	const entries = readIndexEntries(dir);
	const body = entries.length === 0
		? '(no entries yet)'
		: entries.map((e) => `- ${e.slug}: ${e.index}`).join('\n');
	return `<memory_index>\n这是本会话树的共享知识库目录（${entries.length} 条），落在 ${dir} ——条目正文与 project.md 都放在这个目录里。它相当于本会话专属的操作手册 / 轻量 Skill，只收可复用的操作规程、易踩坑点与易歧义概念（不是进度日记）。按需用 read_memory 展开正文；主代理负责维护（add_memory / edit_memory 写入、修改或删除前须先展示内容征得用户许可，同主题优先合并覆盖），子代理只读。\n\n${body}\n</memory_index>`;
}

/** `project.md` 的正文，没有就 undefined（不存在就不注入）。 */
export function projectPrompt(dir) {
	const text = readTextSafe(join(dir, PROJECT_FILE));
	if (text === undefined || text.trim() === '') return undefined;
	return `<project_doc>\n这是本会话树的工作规范（project.md），位于 ${join(dir, PROJECT_FILE)}，由主代理直接 write / edit 维护，不走记忆工具。\n\n${text.trim()}\n</project_doc>`;
}

/** 目录是否存在（自检与提示用）。 */
export function memoryDirExists(dir) {
	return existsSync(dir);
}

/** 设置页「会话记忆」一栏里一条卡片摘要的实际截断长度（字符）。 */
export const CARD_EXCERPT_CHARS = 160;

/**
 * 设置页读一栏用的纯函数：一个记忆目录的只读视图。
 *
 * 与工具路径读的是同一批文件、同一套解析，页面上看到的和模型拿到的那份
 * 永远是同一个事实——没有第二份缓存。
 *
 * @param {string} dir 记忆目录
 * @returns {{ dir: string, project: string | null, cards: Array<{ slug: string, index: string, bytes: number, excerpt: string }> }}
 */
export function readMemoryView(dir) {
	const project = readTextSafe(join(dir, PROJECT_FILE));
	const entries = readIndexEntries(dir);
	const cards = [];
	for (const entry of entries) {
		const body = readMemoryCard(dir, entry.slug);
		if (body === undefined) continue;
		cards.push({
			slug: entry.slug,
			index: entry.index,
			bytes: byteLength(body),
			excerpt: body.slice(0, CARD_EXCERPT_CHARS)
		});
	}
	return {
		dir,
		project: project === undefined || project.trim() === '' ? null : project,
		cards
	};
}

/**
 * 一个会话的记忆摘要（列表页每一行用）。
 *
 * @param {string} cwd 会话的 working directory
 * @param {{ id: string }} session 只用到 id
 * @param {object} [host] 注入组 host，memoryDirFor 上溯会话树要用
 * @returns {{ memoryDir: string, cardCount: number, hasProject: boolean }}
 */
export function memorySummaryFor(cwd, session, host) {
	const dir = memoryDirFor(cwd, session, host);
	return {
		memoryDir: dir,
		cardCount: readIndexEntries(dir).length,
		hasProject: existsSync(join(dir, PROJECT_FILE))
	};
}

/** 卡片能否按 slug 读出来——路由层拒绝任意路径依赖的就是这条。 */
export function isCardSlug(slug) {
	return typeof slug === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(slug);
}
