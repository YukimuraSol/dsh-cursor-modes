/**
 * 记忆注入：索引与 project.md 常驻上下文，压缩后自动找回（2026-12-08，0.7.0）。
 *
 * 照 `@deepseek-ai/dsh-agent-instructions` 的三段式复刻，但用本插件自己的消息源
 * （`memory-index` / `memory-project`），这样扫 surface 时能认出自己那一条：
 *
 * 1. **基线**：内容变了（或从没注入过）就追加一条 `user/message`，
 *    `source.baseline === true`。
 * 2. **每步校准**：`agent/pre-step` 每步重算；内容没变就不重复注入——常驻不等于
 *    每步重发，重发的代价是每一步的 token。
 * 3. **压缩后找回**：`compaction/end` 记一个 needs-recheck 标志，下一步扫
 *    `session.surface.nodes` 找不到自己那一条就补一次。压缩把早期消息挤出
 *    surface 是正常行为，模型必须重新看得见自己记过什么。
 *
 * 为什么不能只靠"内容没变就不注入"：压缩之后内容确实没变，但 surface 上那条已经
 * 没了。所以判断分两路——内容变了必注入；内容没变时只有 needs-recheck 才去查
 * surface、丢了才补。
 *
 * @module dsh-cursor-modes/memory-inject
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { join } from 'node:path';
import { diffIndexEntries, memoryDirFor, memoryIndexPrompt, projectPrompt, readIndexEntries, renderIndexUpdate } from './memory.js';
import { takeMemoryNotices } from './memory-tools.js';

/** 消息源标识：索引全文（唯一带 baseline 的那一种）。 */
export const MEMORY_INDEX_SOURCE = 'memory-index';
/** 消息源标识：索引的变化行。刻意与全文分开：扫 surface 找全文时不该命中它。 */
export const MEMORY_INDEX_DIFF_SOURCE = 'memory-index-diff';
/** 消息源标识：project.md。 */
export const MEMORY_PROJECT_SOURCE = 'memory-project';

/** 正文里的纯文本。 */
function textOf(content) {
	if (!Array.isArray(content)) return '';
	return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
}

/** 解析 agent 的工作目录。 */
async function resolveAgentCwd(wdOrHost, agent, signal) {
	try {
		const candidate = typeof wdOrHost === 'function' ? wdOrHost() : wdOrHost;
		const wd = (candidate && typeof candidate.ensure === 'function')
			? candidate
			: ((candidate && candidate.workingDirectory) || (candidate && typeof candidate.get === 'function' && candidate.get('workingDirectory')));
		if (agent && wd && typeof wd.ensure === 'function') {
			const resolved = await wd.ensure(agent, signal);
			if (typeof resolved === 'string' && resolved) return resolved;
		}
	} catch {}
	if (agent && typeof agent.cwd === 'string' && agent.cwd) return agent.cwd;
	return process.cwd();
}

/**
 * surface 上最后一条该 source 的基线正文，没有就是 undefined。
 *
 * @param {object} session
 * @param {string} kind 消息源标识
 * @returns {string | undefined}
 */
export function visibleBaselineText(session, kind) {
	const nodes = session?.surface?.nodes;
	if (!Array.isArray(nodes)) return undefined;
	for (let i = nodes.length - 1; i >= 0; i--) {
		const event = session.eventAt?.(nodes[i]);
		if (event?.type !== 'user/message') continue;
		const source = event.data?.source;
		if (source?.kind !== kind || source?.baseline !== true) continue;
		return textOf(event.data?.content);
	}
	return undefined;
}

/**
 * 建一个注入器：`agent/pre-step` 每步调用一次。
 *
 * @param {object} host 注入组 host
 * @param {() => object} getWorkingDirectory 取 workingDirectory 服务
 * @returns {(agent: object, signal: object) => Promise<object[]>} 要追加的消息（可能为空数组）
 */
export function makeMemoryInjector(host, getWorkingDirectory) {
	/** sessionId -> { entries?: {slug, index}[], project?: string }；entries 是"模型手里那份索引" */
	const lastInjected = new Map();
	/** sessionId -> true，压缩之后需要重新确认 surface */
	const needsRecheck = new Map();

	host.on('session/event', (session, event) => {
		if (event?.type !== 'compaction/end') return;
		if (typeof session?.id === 'string') needsRecheck.set(session.id, true);
	}, { global: true });

	const rememberInjected = (sessionId, kind, text) => {
		let entry = lastInjected.get(sessionId);
		if (entry === undefined) {
			entry = {};
			lastInjected.set(sessionId, entry);
		}
		entry[kind] = text;
	};

	return async (agent, signal) => {
		const session = agent?.session;
		const sessionId = session?.id;
		if (typeof sessionId !== 'string') return [];
		let cwd;
		try {
			cwd = await resolveAgentCwd(getWorkingDirectory, agent, signal);
		} catch {
			return [];
		}
		const dir = memoryDirFor(cwd, session, host);
		const recheck = needsRecheck.get(sessionId) === true;
		if (recheck) needsRecheck.delete(sessionId);

		const out = [];

		// 索引三态（2026-12-08，0.7.3）：全文只在两处下发——从没有过基线、以及压缩把
		// 全文挤出 surface 之后找回；其余每次变动只发变了的那几行。
		const current = readIndexEntries(dir);
		const noticed = takeMemoryNotices(sessionId);
		const indexText = memoryIndexPrompt(dir);
		const known = lastInjected.get(sessionId)?.entries;
		const indexVisible = recheck ? visibleBaselineText(session, MEMORY_INDEX_SOURCE) : undefined;
		// 没有快照（会话第一次 / 插件重启）或压缩后全文不在了，都要重发整份。
		const needsFull = known === undefined || (recheck && indexVisible !== indexText);
		if (needsFull) {
			out.push(createUserMessage({
				content: [{ type: 'text', text: indexText }],
				source: { kind: MEMORY_INDEX_SOURCE, baseline: true }
			}));
			rememberInjected(sessionId, 'entries', current);
		} else {
			const delta = diffIndexEntries(known, current);
			const rows = [];
			// 行数只有工具知道（注入器拿不到旧正文），所以按提示的顺序出，行号用当前索引。
			for (const item of noticed) {
				if (item.kind !== 'update') continue;
				const n = current.findIndex((e) => e.slug === item.slug) + 1;
				if (n === 0) continue;
				rows.push({ kind: 'update', n, minus: item.minus ?? 0, plus: item.plus ?? 0 });
			}
			// 工具自己报过的改动（新增后紧接着改名、改名后紧接着删除）要从快照 diff 里扣掉，
			// 否则会重复一行 Added / 丢掉一行 index。
			const covered = new Set(noticed.filter((item) => item.kind === 'update').map((item) => item.slug).filter((slug) => slug !== undefined));
			const knownSlugs = new Set((known ?? []).map((e) => e.slug));
			for (const change of delta.changed) {
				// 工具没报过、标题却变了（盘上直接改的）：索引行换了一行。
				if (covered.has(change.slug)) continue;
				const n = current.findIndex((e) => e.slug === change.slug) + 1;
				rows.push({ kind: 'update', n, minus: 1, plus: 1 });
			}
			rows.sort((a, b) => a.n - b.n);
			// 新增与删除都按「快照里有没有这一条」算，不看工具报了什么：工具报的标题与索引里的可能
			// 不一致（改名后删、删完再建），拿标题去重会把该出的行吞掉。
			for (const { slug, index: title } of current) {
				if (!knownSlugs.has(slug)) rows.push({ kind: 'add', title, slug });
			}
			const currentSlugs = new Set(current.map((e) => e.slug));
			for (const { slug, index: title } of known ?? []) {
				if (!currentSlugs.has(slug)) rows.push({ kind: 'delete', title });
			}
			const updateText = renderIndexUpdate(rows);
			if (updateText !== undefined) {
				out.push(createUserMessage({
					content: [{ type: 'text', text: updateText }],
					source: { kind: MEMORY_INDEX_DIFF_SOURCE }
				}));
				rememberInjected(sessionId, 'entries', current);
			}
		}

		const projectText = projectPrompt(dir);
		if (projectText !== undefined) {
			const knownProject = lastInjected.get(sessionId)?.project;
			const projectVisible = recheck ? visibleBaselineText(session, MEMORY_PROJECT_SOURCE) : undefined;
			const projectNeedsInject = projectText !== knownProject || (recheck && projectVisible !== projectText);
			if (projectNeedsInject) {
				out.push(createUserMessage({
					content: [{ type: 'text', text: projectText }],
					source: { kind: MEMORY_PROJECT_SOURCE, baseline: true }
				}));
				rememberInjected(sessionId, 'project', projectText);
			}
		} else {
			// project.md 被删掉了：忘掉上一次的正文，下次建出来才会重新注入。
			const entry = lastInjected.get(sessionId);
			if (entry !== undefined) delete entry.project;
		}

		return out;
	};
}

/**
 * 记忆目录下的 project.md 绝对路径（拦截门禁与自检共用）。
 */
export function projectPathIn(dir) {
	return join(dir, 'project.md');
}
