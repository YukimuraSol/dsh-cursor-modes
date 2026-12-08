/**
 * 记忆工具：`read_memory` 全员，`add_memory` / `edit_memory` 只挂主代理
 * （2026-12-08，0.7.0）。
 *
 * 权限不是靠运行时检查做的，而是靠**注册面**：`read_memory` 注册在 host 上，
 * 每个 agent 都看得见；`add_memory` / `edit_memory` 只在主代理的
 * `agent.ctx.tools.register` 上挂一份，子代理的工具目录里根本没有它们。子代理
 * 看不见的东西不会去调用，这比拒绝调用少一轮往返。
 *
 * 描述文案见计划定稿：`index` 是像标题一样的一句话（20 字软约束），`body` 是
 * 简洁的具体内容（2048 字节硬校验）；过时直接删，不留"已过时"的补丁。
 *
 * @module dsh-cursor-modes/memory-tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import {
	addMemoryCard,
	editMemoryCard,
	memoryDirFor,
	readIndexEntries,
	readMemoryCard,
	renderIndex
} from './memory.js';
import { isSubagentAgent } from './subagent-scope.js';

/** 每次 add/edit 之后要注入的更新提示（tool 结果之外的那条 notice）。 */
const pendingNotices = new Map();

/** 解析 agent 的工作目录（与会话一致，不是进程 cwd）。 */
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

/** 本次调用要用到的记忆目录。 */
async function memoryDirOf(host, wdOrHost, exec) {
	const cwd = await resolveAgentCwd(wdOrHost, exec);
	return { cwd, dir: memoryDirFor(cwd, exec.agent?.session, host) };
}

/** 记一条待注入的更新提示。 */
function noteNotice(sessionId, text) {
	if (typeof sessionId === 'string' && sessionId !== '') pendingNotices.set(sessionId, text);
}

/**
 * 取走本会话的更新提示（`agent/pre-step` 调用）。
 *
 * @returns {string | undefined} 提示正文，没有就是 undefined
 */
export function takeMemoryNotice(sessionId) {
	const text = pendingNotices.get(sessionId);
	if (text === undefined) return undefined;
	pendingNotices.delete(sessionId);
	return text;
}

/** 三个工具的 output 渲染：纯文本，模型读一段就够。 */
const textRender = (build) => (args, value) => [{ type: 'text', text: build(args, value) }];

/**
 * 注册记忆工具。
 *
 * @param {object} host 注入组 host（`tools`，以及读活的 `agents`）
 * @param {() => object} getWorkingDirectory 取 workingDirectory 服务
 * @returns {Function} disposer
 */
export function wireMemoryTools(host, getWorkingDirectory) {
	const disposers = [];

	const readTool = defineTool({
		name: 'read_memory',
		description: "Read this conversation tree's shared memory. Without arguments, returns the full index (one line per entry: slug and title). With a slug, returns that card's body.",
		parameters: {
			slug: { type: 'string', description: 'Optional card identifier. Omit to list the index.' }
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				properties: { index: { type: 'string' }, body: { type: 'string' } }
			},
			render: textRender((args, value) => (value && typeof value.body === 'string'
				? `${String(args?.slug)}: \n\n${value.body}`
				: String(value?.index ?? '(empty index)')))
		},
		async execute(args, exec) {
			const { dir } = await memoryDirOf(host, getWorkingDirectory, exec);
			const slug = args && typeof args.slug === 'string' ? args.slug.trim() : '';
			if (slug === '') return { index: renderIndex(readIndexEntries(dir)) };
			const body = readMemoryCard(dir, slug);
			if (body === undefined) throw new Error(`no memory card named "${slug}". Omit slug to list the index.`);
			return { index: renderIndex(readIndexEntries(dir)), body };
		}
	});
	disposers.push(host.tools.register(readTool));

	const addTool = defineTool({
		name: 'add_memory',
		description: "Add one memory card to this conversation tree's shared memory (visible to this agent and all its subagents). The index becomes a line in the always-loaded memory index; the body carries the substance. Returns the card's slug for later edit_memory / read_memory calls.",
		parameters: {
			index: { type: 'string', description: "A short title saying what this entry is about, like a heading — e.g. 'xhx 429 作为判死的设计原因以及合理性'. Keep it under 20 characters; longer titles still save but the result flags it." },
			body: { type: 'string', description: 'The concrete content, kept brief and to the point — what is true, why, and anything needed to act on it. Hard limit: 2048 UTF-8 bytes; oversized bodies are rejected.' }
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				properties: { slug: { type: 'string' }, warning: { type: 'string' } }
			},
			render: textRender((_args, value) => {
				const lines = [`stored as ${String(value?.slug)}`];
				if (typeof value?.warning === 'string') lines.push(value.warning);
				return lines.join('\n');
			})
		},
		async execute(args, exec) {
			const { dir } = await memoryDirOf(host, getWorkingDirectory, exec);
			const saved = addMemoryCard(dir, { index: args?.index, body: args?.body });
			noteNotice(exec.agent?.session?.id, `记忆已更新：+ 新增「${String(args?.index ?? '').trim()}」`);
			return saved;
		}
	});

	const editTool = defineTool({
		name: 'edit_memory',
		description: "Revise or delete one memory card in this conversation tree's shared memory. When an entry is out of date, DELETE IT — never keep the old text with an 'outdated' note attached and never describe what it used to say. A correction REPLACES the old content outright; the memory's value is that every line in it is currently true. Deleting removes both the card and its index line.",
		parameters: {
			slug: { type: 'string', description: 'Card identifier, from the index or an add_memory result.' },
			index: { type: 'string', description: 'New title. Omit to keep the current one. Ignored when delete is true.' },
			body: { type: 'string', description: 'New content, replacing the old body entirely. Hard limit: 2048 UTF-8 bytes. Ignored when delete is true.' },
			delete: { type: 'boolean', description: 'Set true to permanently remove this card and its index line.' }
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				properties: {
					slug: { type: 'string' },
					deleted: { type: 'boolean' },
					warning: { type: 'string' }
				}
			},
			render: textRender((_args, value) => {
				const lines = [value?.deleted === true ? `deleted ${String(value?.slug)}` : `updated ${String(value?.slug)}`];
				if (typeof value?.warning === 'string') lines.push(value.warning);
				return lines.join('\n');
			})
		},
		async execute(args, exec) {
			const { dir } = await memoryDirOf(host, getWorkingDirectory, exec);
			const saved = editMemoryCard(dir, {
				slug: args?.slug,
				index: args?.index,
				body: args?.body,
				delete: args?.delete === true
			});
			noteNotice(exec.agent?.session?.id, saved.deleted === true
				? `记忆已更新：- 删除「${String(args?.slug)}」`
				: `记忆已更新：~ 修改「${String(args?.slug)}」`);
			return saved;
		}
	});

	/**
	 * 把 add/edit 挂到某个主代理身上。子代理不挂——它的工具目录里根本没有这两个。
	 * 返回的 disposer 由 agent 的生命周期负责调用（agent 结束时一起释放）。
	 */
	const attachToMainAgent = (agent) => {
		if (agent === undefined || agent === null) return;
		if (isSubagentAgent(agent)) return;
		if (agent.__memoryToolsMounted === true) return;
		const tools = agent.ctx?.tools;
		if (tools === undefined || typeof tools.register !== 'function') return;
		try {
			tools.register(addTool);
			tools.register(editTool);
			agent.__memoryToolsMounted = true;
		} catch (error) {
			host.logger?.warn?.('dsh-cursor-modes: memory tools did not mount on an agent: ' + String(error));
		}
	};

	// 已在场的 agent 先补挂一次：插件重新加载时老会话不会再有 agent/created。
	try {
		for (const agent of host.get?.('agents')?.list?.() ?? []) attachToMainAgent(agent);
	} catch {}

	disposers.push(host.on('agent/created', ({ agent }) => {
		attachToMainAgent(agent);
	}));

	return () => {
		for (const dispose of disposers) {
			try {
				if (typeof dispose === 'function') dispose();
			} catch {}
		}
	};
}
