/**
 * 「这是不是一个子代理」的唯一判据（2026-11-23）。
 *
 * 口径与 `dsh-cursor-modes/lib/list-running-agent.js` 里那个 `isSubagent(header)`
 * 完全一致，也跟 `dsh-subagent-wake` 用的一样：
 *
 *   header.origin === 'subagent' || header.delegationDepth > 0
 *
 * `parentSession` 单独不能当判据 —— fork 也用同一个字段记录它被播种自哪个会话，
 * 只看它会把一个顶层 fork 当成子代理。`origin` 是持久标记，`delegationDepth`
 * 覆盖标记出现之前写下的委派记录，两者取或。
 *
 * 为什么单独一个文件：cursor-modes 现在只服务主代理，三个挂点（policy 段文本、
 * 每步的模式标记、两个门禁钩子）都要问同一件事。判据散成三份就会漂。
 *
 * @module dsh-cursor-modes/subagent-scope
 */

/**
 * 这个 session header 是不是一个子代理。
 *
 * @param {object | undefined} header 会话头（`session.header`）
 * @returns {boolean}
 */
export function isSubagentHeader(header) {
	if (header === undefined || header === null) return false;
	if (header.origin === 'subagent') return true;
	return typeof header.delegationDepth === 'number' && header.delegationDepth > 0;
}

/**
 * 这个 session 是不是一个子代理。`header` 优先，其次 `requestHeader()`
 * （两者在不同内核版本上各有一个是实的）。
 *
 * @param {object | undefined} session
 * @returns {boolean}
 */
export function isSubagentSession(session) {
	if (session === undefined || session === null) return false;
	const header = session.header !== undefined && session.header !== null
		? session.header
		: (typeof session.requestHeader === 'function' ? session.requestHeader() : undefined);
	return isSubagentHeader(header);
}

/**
 * 这个 agent 是不是一个子代理（`exec.agent` / `context.agent` 都直接收）。
 *
 * @param {object | undefined} agent
 * @returns {boolean}
 */
export function isSubagentAgent(agent) {
	return isSubagentSession(agent?.session);
}
