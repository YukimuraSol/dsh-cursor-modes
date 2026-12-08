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
import { memoryDirFor, memoryIndexPrompt, projectPrompt } from './memory.js';
import { takeMemoryNotice } from './memory-tools.js';

/** 消息源标识：索引。 */
export const MEMORY_INDEX_SOURCE = 'memory-index';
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
	/** sessionId -> { index?: string, project?: string } */
	const lastInjected = new Map();
	/** sessionId -> true，压缩之后需要重新确认 surface */
	const needsRecheck = new Map();

	host.on('session/event', (session, event) => {
		if (event?.type !== 'compaction/end') return;
		if (typeof session?.id === 'string') needsRecheck.set(session.id, true);
	});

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

		const notice = takeMemoryNotice(sessionId);
		if (notice !== undefined) {
			out.push(createUserMessage({
				content: [{ type: 'text', text: notice }],
				source: { kind: MEMORY_INDEX_SOURCE }
			}));
		}

		const indexText = memoryIndexPrompt(dir);
		const knownIndex = lastInjected.get(sessionId)?.index;
		const indexVisible = recheck ? visibleBaselineText(session, MEMORY_INDEX_SOURCE) : undefined;
		const indexNeedsInject = indexText !== knownIndex || (recheck && indexVisible !== indexText);
		if (indexNeedsInject) {
			out.push(createUserMessage({
				content: [{ type: 'text', text: indexText }],
				source: { kind: MEMORY_INDEX_SOURCE, baseline: true }
			}));
			rememberInjected(sessionId, 'index', indexText);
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
