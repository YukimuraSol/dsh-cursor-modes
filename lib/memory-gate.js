/**
 * 记忆目录的写入门禁（2026-12-08，0.7.0）。
 *
 * 记忆卡片只能走 `add_memory` / `edit_memory`：那是唯一会顺手重写 INDEX.md、
 * 顺手做 2KB 校验、顺手通知注入层的入口。绕过它直接 write/edit 一张卡片，会
 * 留下一个索引里没有的文件——记忆的完整性就靠这道门守着。
 *
 * **`project.md` 例外**：它不是卡片，是 AGENTS.md 式的规范文档，主代理就该直接
 * write/edit 它。同一个目录，两种待遇，判据是文件名。
 *
 * 与已派发计划门禁同款局限：只覆盖 `write` / `edit` / `str_replace_editor`，
 * shell 工具改文件拦不住。这是护栏，不是沙箱。
 *
 * @module dsh-cursor-modes/memory-gate
 */

import { basename, resolve } from 'node:path';
import { PROJECT_FILE, isInsideMemoryDir, memoryDirFor } from './memory.js';
import { WRITE_TOOLS } from './plan.js';

/**
 * 解析 agent 的工作目录。
 */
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
 * 这次写入落在本会话树的记忆目录里就拒绝。
 *
 * @param {object} exec `tools/pre-execute` 的执行体
 * @param {object} host 注入组 host
 * @param {() => object} getWorkingDirectory 取 workingDirectory 服务
 * @returns {Promise<string | undefined>} 拒绝原因，放行就是 undefined
 */
export async function memoryDirBlock(exec, host, getWorkingDirectory) {
	const write = WRITE_TOOLS.find((tool) => tool.name === exec?.name);
	if (write === undefined) return undefined;
	const args = exec.arguments;
	if (typeof args !== 'object' || args === null) return undefined;
	if (write.commands !== undefined && !write.commands.includes(args.command)) return undefined;
	const path = args[write.field];
	if (typeof path !== 'string' || path.trim() === '') return undefined;
	const cwd = await resolveAgentCwd(getWorkingDirectory, exec.agent, exec.signal);
	const dir = memoryDirFor(cwd, exec.agent?.session, host);
	if (!isInsideMemoryDir(path, dir)) return undefined;
	if (basename(resolve(path.trim())).toLowerCase() === PROJECT_FILE) return undefined;
	return `${exec.name} on ${path} is blocked because memory cards are managed by this plugin. `
		+ 'Use add_memory to create one and edit_memory to revise or delete one — those also rewrite the index, so the '
		+ 'always-loaded index stays in step. Editing a card by hand leaves a file the index does not know about. '
		+ `${PROJECT_FILE} in this directory is the exception: it is a document, not a card, and is edited directly.`;
}
