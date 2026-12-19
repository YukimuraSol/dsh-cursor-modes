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
	countLineDelta,
	editMemoryCard,
	memoryDirFor,
	readIndexEntries,
	readMemoryCard,
	renderIndex
} from './memory.js';
import { isSubagentAgent, isSubagentSession } from './subagent-scope.js';

/**
 * 每次 add/edit 之后要注入的更新行（2026-12-08，0.7.3）。
 *
 * 一条一个对象，形状是 `{ kind: 'add' | 'delete' | 'update', slug?, title, minus?, plus? }`：
 * 索引行由注入器按当前索引算出来，这里只带"动过什么"的事实。
 */
const pendingNotices = new Map();

/**
 * 子代理调用 add/edit 的拒绝文案（2026-12-14，0.7.10）。
 *
 * fork 出来的子代理工具列表里会临时保留这两个工具（只为对齐父会话的前缀缓存），
 * 所以「注册面」这一层挡不住它，必须在这里硬拒。两个工具共用同一段话。
 */
export const MEMORY_READONLY_ERROR = '子代理对会话知识库只有只读权限：add_memory 与 edit_memory 归主代理独占，子代理禁止调用，调用会直接报错。'
	+ '这两个工具此刻还挂在你的工具列表里，只是为了与父会话的工具前缀逐字节一致、命中前缀缓存，不代表你可以使用。'
	+ '如果发现了值得长期复用的操作规程、易踩坑点或易歧义概念口径，请整理好自然语言陈述与具体路径锚点回报主代理，由主代理决定是否写入知识库。';

/**
 * 这个会话是否已经压缩过（2026-12-14，0.7.10）。
 *
 * 读日志而不是内存标志：重启后重放的会话不能再被挂上一次。判据、写法与
 * `subagent-brief.js` 的 `briefed()` 一致。
 *
 * @param {object | undefined} session 会话
 * @returns {boolean}
 */
export function hasCompacted(session) {
	if (typeof session?.snapshotEvents !== 'function') return false;
	for (const event of session.snapshotEvents()) {
		if (event?.type === 'compaction/summary') return true;
	}
	return false;
}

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

/** 记一条待注入的更新摘要。 */
function noteNotice(sessionId, item) {
	if (typeof sessionId !== 'string' || sessionId === '') return;
	const queue = pendingNotices.get(sessionId);
	if (queue === undefined) pendingNotices.set(sessionId, [item]);
	else queue.push(item);
}

/**
 * 取走本会话积攒的更新摘要（`agent/pre-step` 调用），取走即清空。
 *
 * @returns {{kind: string, slug?: string, title: string, minus?: number, plus?: number}[]} 空数组表示没动过
 */
export function takeMemoryNotices(sessionId) {
	const queue = pendingNotices.get(sessionId);
	if (queue === undefined) return [];
	pendingNotices.delete(sessionId);
	return queue;
}

/** 卡片正文，读不到当空串。 */
function bodyOf(dir, slug) {
	return readMemoryCard(dir, slug) ?? '';
}

/** slug 当前的标题：删除之后索引里已经没有它了，所以要在删之前取。 */
function titleOf(dir, slug) {
	return readIndexEntries(dir).find((e) => e.slug === slug)?.index ?? String(slug);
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
export function wireMemoryTools(host, getWorkingDirectory, isActive) {
	const disposers = [];

	const readTool = defineTool({
		name: 'read_memory',
		description: "Read this conversation tree's shared knowledge base — a per-session operations handbook / lightweight Skill shared across the main agent and all subagents (stored in .dsh/knowledge/<tree code>/ alongside project.md). Without arguments, returns the full index (one line per entry: slug and title). With a slug, returns that entry's body.",
		parameters: {
			slug: { type: 'string', description: 'Optional entry identifier. Omit to list the index.' }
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
		description: "USER APPROVAL REQUIRED BEFORE WRITING: Never call add_memory silently on your own initiative. Before calling it, show the user the proposed heading and full body (plain-language statement + concrete anchors) and wait for explicit approval — unless the user already asked you to record that exact content in the current turn. Add a reusable entry to this conversation tree's shared knowledge base (visible to the main agent and all subagents; stored in .dsh/knowledge/<tree code>/ alongside project.md). Treat this knowledge base as a per-session operations handbook / lightweight Skill — NOT a work diary or progress log. Most turns should NOT write to it. Only propose an entry when the knowledge is likely to be reused across future turns: (1) a recurring pitfall or fixed operating procedure (e.g., real service directory, restart discipline, fixed troubleshooting path), or (2) an easily confused concept, term, or boundary that needs a single authoritative definition. Never store project progress, one-off troubleshooting timelines, or unverified guesses. Before proposing a new entry, check the index: if an entry on the same topic already exists, propose an edit_memory merge/replacement instead of creating a duplicate card. Returns the entry's slug for later edit_memory / read_memory calls.",
		parameters: {
			index: { type: 'string', description: "A short, topic-level heading saying what this handbook entry covers — e.g. 'trae 4011 限流判定与探活口径'. Keep it under 20 characters; longer titles still save but the result flags it." },
			body: { type: 'string', description: 'Write two concise parts: (1) Plain-language statement — what the rule, pitfall, procedure, or concept definition is so the next agent can act on it directly without re-investigating; (2) Concrete anchors — exact file paths, config keys, ports, service names, or commands to locate and verify it. Hard limit: 2048 UTF-8 bytes; oversized bodies are rejected.' }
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
			if (isSubagentAgent(exec?.agent)) throw new Error(MEMORY_READONLY_ERROR);
			const { dir } = await memoryDirOf(host, getWorkingDirectory, exec);
			const saved = addMemoryCard(dir, { index: args?.index, body: args?.body });
			noteNotice(exec.agent?.session?.id, { kind: 'add', slug: saved.slug, title: String(args?.index ?? '').trim() });
			return saved;
		}
	});

	const editTool = defineTool({
		name: 'edit_memory',
		description: "USER APPROVAL REQUIRED BEFORE MODIFYING: Never call edit_memory silently on your own initiative. Before calling it (to revise, merge, or delete), show the user which entry you plan to change and the proposed new content (or deletion reason) and wait for explicit approval — unless the user already instructed that exact change in the current turn. Revise, merge, or delete an entry in this conversation tree's shared knowledge base (stored in .dsh/knowledge/<tree code>/). Prefer merging into or overwriting an existing topic entry over creating a new card with add_memory. When an entry is outdated or superseded, DELETE it or REPLACE the old text outright — never keep stale text with an 'outdated' note and never narrate what it used to say; every line in the handbook must remain currently true. Deleting removes both the entry and its index line.",
		parameters: {
			slug: { type: 'string', description: 'Entry identifier, from the index or an add_memory result.' },
			index: { type: 'string', description: 'New heading. Omit to keep the current one. Ignored when delete is true.' },
			body: { type: 'string', description: 'New content replacing the old body entirely (two parts: plain-language statement + concrete anchors). Hard limit: 2048 UTF-8 bytes. Ignored when delete is true.' },
			delete: { type: 'boolean', description: 'Set true to permanently remove this entry and its index line.' }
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
			if (isSubagentAgent(exec?.agent)) throw new Error(MEMORY_READONLY_ERROR);
			const { dir } = await memoryDirOf(host, getWorkingDirectory, exec);
			const slug = String(args?.slug ?? '').trim();
			// 删除会把卡片和索引行一起带走，所以标题与正文都得在写之前读。
			const beforeTitle = titleOf(dir, slug);
			const beforeBody = args?.delete === true ? undefined : bodyOf(dir, slug);
			const saved = editMemoryCard(dir, {
				slug,
				index: args?.index,
				body: args?.body,
				delete: args?.delete === true
			});
			if (saved.deleted === true) {
				noteNotice(exec.agent?.session?.id, { kind: 'delete', slug, title: beforeTitle });
			} else {
				const afterBody = bodyOf(dir, slug);
				const afterTitle = titleOf(dir, slug);
				// 行数口径：正文变了就按正文算；正文没变、标题换了，索引行换了一行 = -1,+1
				// （报 -0,+0 等于说「什么都没改」，跟索引已变的事实自相矛盾）。
				const bodyChanged = beforeBody !== undefined && beforeBody !== afterBody;
				const titleChanged = beforeTitle !== afterTitle;
				const delta = bodyChanged
					? countLineDelta(beforeBody, afterBody)
					: titleChanged ? { minus: 1, plus: 1 } : { minus: 0, plus: 0 };
				// `titleBefore` 就是"索引行有没有变"的判据——注入器不必再去比一遍（那时索引已经写好了）。
				noteNotice(exec.agent?.session?.id, {
					kind: 'update',
					slug,
					title: afterTitle,
					titleBefore: beforeTitle,
					minus: delta.minus,
					plus: delta.plus
				});
			}
			return saved;
		}
	});

	/**
	 * 把 add/edit 挂到该挂的地方（2026-12-14，0.7.10）。
	 *
	 * 三态：
	 *   1. 主代理 —— 照旧挂两个工具。
	 *   2. 普通子代理（非 fork）—— 不挂，它的工具目录里本来就没有这两个。
	 *   3. 未压缩的 fork 子代理 —— 临时挂两个，只为与父会话的工具前缀逐字节一致。
	 *      它继承了父会话的整段上下文，少这两个工具会让 PTC 的 `tools:sdk` 段整体
	 *      变化，DSH 追加一整块约 128K 的替换消息、系统提示词翻倍、前缀缓存全废。
	 *      挂上不代表能用：execute 里的守卫会直接拒绝。该会话一旦写入
	 *      `compaction/summary`，内核会重建系统提示词，这时立刻卸掉。
	 *   4. 已压缩过的 fork 子代理（含重启恢复的）—— 不挂。
	 *
	 * key 是 sessionId：一个 agent 一个会话，重启恢复时也能对上。
	 */
	const mountedBySession = new Map();

	const mount = (agent) => {
		const tools = agent.ctx?.tools;
		if (tools === undefined || typeof tools.register !== 'function') return false;
		try {
			const mounted = [tools.register(addTool), tools.register(editTool)];
			mountedBySession.set(agent.session.id, { agent, disposers: mounted });
			agent.__memoryToolsMounted = true;
			return true;
		} catch (error) {
			host.logger?.warn?.('dsh-cursor-modes: memory tools did not mount on an agent: ' + String(error));
			return false;
		}
	};

	const unmount = (sessionId) => {
		const entry = mountedBySession.get(sessionId);
		if (entry === undefined) return;
		mountedBySession.delete(sessionId);
		for (const dispose of entry.disposers) {
			try {
				if (typeof dispose === 'function') dispose();
			} catch {}
		}
		if (entry.agent !== undefined) entry.agent.__memoryToolsMounted = false;
	};

	const attachMemoryTools = (agent) => {
		if (agent === undefined || agent === null) return;
		const sessionId = agent.session?.id;
		if (typeof sessionId !== 'string' || sessionId === '') return;
		if (typeof isActive === 'function' && !isActive(agent)) {
			unmount(sessionId);
			return;
		}
		// 已挂过、或插件重载时旧标志还在，都不要重复注册。
		if (mountedBySession.has(sessionId) || agent.__memoryToolsMounted === true) return;
		if (!isSubagentAgent(agent)) {
			mount(agent);
			return;
		}
		if (agent.session?.header?.isSeeded !== true) return;
		if (isSubagentSession(agent.session) !== true) return;
		if (hasCompacted(agent.session)) return;
		mount(agent);
	};

	// 已在场的 agent 先补挂一次：插件重新加载时老会话不会再有 agent/created。
	try {
		for (const agent of host.get?.('agents')?.list?.() ?? []) attachMemoryTools(agent);
	} catch {}

	disposers.push(host.on('agent/created', ({ agent }) => {
		attachMemoryTools(agent);
	}, { global: true }));

	// fork 子代理压缩完成即卸载：内核在 compaction/summary 时置 needsRebuild，
	// 下一步用 surfaceOp: replace 原地重建 node 0，那时工具集已经不是 200 了。
	disposers.push(host.on('session/event', (session, event) => {
		if (event?.type !== 'compaction/summary') return;
		if (isSubagentSession(session) !== true) return;
		if (typeof session?.id !== 'string') return;
		unmount(session.id);
	}, { global: true }));

	disposers.push(host.on('agent/disposed', ({ agent }) => {
		const sessionId = agent?.session?.id;
		if (typeof sessionId === 'string') unmount(sessionId);
	}, { global: true }));

	const disposeAll = () => {
		for (const sessionId of [...mountedBySession.keys()]) unmount(sessionId);
		for (const dispose of disposers) {
			try {
				if (typeof dispose === 'function') dispose();
			} catch {}
		}
	};
	// 兜底挂载：`agent/created` 时 `ctx.tools` 还没就绪的极端情况，由主 pre-step 调一次。
	// 不注册自己的 `agent/pre-step` —— 那会排在主 pre-step 前面，破坏「模式处理器永远在
	// 同一个 key 上排第一」的既有约定。
	disposeAll.retryAttach = (agent) => {
		try {
			attachMemoryTools(agent);
		} catch {}
	};
	disposeAll.reconcile = (agents) => {
		try {
			for (const agent of agents ?? []) attachMemoryTools(agent);
		} catch {}
	};
	return disposeAll;
}