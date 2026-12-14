/**
 * The subagent role brief: one notice the child sees before its first task.
 *
 * ## Why a subagent needs to be told what it is
 *
 * A forked child inherits the parent's conversation, mode markers included. The
 * markers say "按 multi 的准则行动…" and the rules they name are written for the
 * agent that talks to the user. Nothing in that history says the reader is now a
 * CHILD, so the model can reasonably carry on as if it were the main agent:
 * writing plans, reporting to the user, delegating what it was told to do.
 *
 * ## Why it is a notice, not a chat message
 *
 * Same construct as the mode marker (`state.js`): handed to `agent/pre-step` as
 * one more `decision.messages` entry with `kind: 'dsh-cursor-modes'` and
 * `form: 'notice'`, so the plugin's own client renderer claims it and shows the
 * one line in `source.summary` instead of a user bubble. It IS persisted (a
 * `user/message` event with that source), which is what makes "only once"
 * checkable without any memory: the log itself says whether the brief went out.
 *
 * ## Where it lands
 *
 * Prepended, not appended: the child reads 「继承的对话 → 这条简报 → 主代理交给
 * 它的任务」. The task is the step's own delivered message, so it has to stay
 * last.
 *
 * @module dsh-cursor-modes/subagent-brief
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { isSubagentSession } from './subagent-scope.js'

/** Source kind: the plugin's own, the same one the mode marker stamps. */
export const BRIEF_SOURCE_KIND = 'dsh-cursor-modes'

/**
 * Source form: `'notice'`, the SAME one the mode marker stamps. That is not a
 * shortcut, it is the renderer's contract - this plugin's client half claims a
 * message only when `kind === 'dsh-cursor-modes' && form === 'notice'` (see
 * `lib/client.js`, `switchNoticeSummary`), and stamps the row with
 * `source.summary`. Any other form falls through to the plain chat renderer and
 * the brief shows up as a user bubble, which is exactly what it must not be.
 */
export const BRIEF_FORM = 'notice'

/** One line the conversation can show for the notice. */
const BRIEF_SUMMARY = '子代理角色简报'

/** One line the conversation can show for the subagent workstyle anchor. */
export const SUBAGENT_WORKSTYLE_SUMMARY = '子代理执行纪律'

/**
 * Recency anchor injected on initial subagent dispatch and `send_message` wakeups.
 * Same wording as the main agent's anchor except that "用户意图" becomes
 * "任务与上下文": a child follows the parent's explicit brief and acceptance
 * criteria, so what it has to understand is the task itself, not the user's
 * intent behind it. The other clauses (parallelism, todo, scope) are shared.
 */
export const SUBAGENT_WORKSTYLE_LINE = '请严格按照 <workstyle> 完成任务：仔细理解任务与上下文，建立整体大局理解，思考边界情况，遇到问题优先自己思考；执行过程中做到单步内最大化工具调用以提高效率；执行类任务先建 todo list，随进度及时推进状态，禁止积压；进入执行阶段前先调研，不盲目行动，但要明确范围与主线。'

/** Wording for a child that inherited the parent's history (a fork). */
export const BRIEF_SEEDED = '你现在是一个子代理。上面这些是主代理之前的对话记录，是背景，不是你的任务。'
	+ '从现在开始你只服从主代理：它交给你的任务、它给的验收条件，以及你要自己维护的那份 todo。'
	+ '继承自父会话的 <mode_rules> 与主代理模式准则（default / plan / multitask）束缚均不适用于你 —— 不要出计划，不要向用户汇报，做完把结果交回主代理。'
	+ '你对会话知识库只有只读权限（可用 read_memory）：工具列表里暂时保留的 add_memory / edit_memory 仅为对齐前缀缓存，子代理禁止调用（机制层面调用会直接报错），发现值得长期复用的操作规程、易踩坑点或概念口径请回报主代理决定是否写入。'

/** Wording for a child that starts with no history at all. */
export const BRIEF_FRESH = '你现在是一个子代理。从现在开始你只服从主代理：它交给你的任务和它给的验收条件。'
	+ '主代理的模式准则（default / plan / multitask）不适用于你 —— 不要出计划，不要向用户汇报，做完把结果交回主代理。'

/**
 * Whether the brief already went out in this session.
 *
 * Reads the log rather than a Set: a restart must not repeat the notice, and a
 * child that was woken again must not get a second copy.
 *
 * @param session the child Session
 * @returns true when a `subagent-brief` message is already logged
 */
function briefed(session) {
	if (typeof session?.snapshotEvents !== 'function') return false
	for (const event of session.snapshotEvents()) {
		if (event?.type !== 'user/message') continue
		const source = event?.data?.source
		// The SUMMARY is the discriminator, not the form (2026-11-30). The form is
		// `'notice'`, which the mode marker shares - and a fork inherits the
		// parent's own switch notices, so matching on form alone made an inherited
		// "switched to plan mode" row suppress the brief for good.
		if (source?.kind === BRIEF_SOURCE_KIND && source?.form === BRIEF_FORM
			&& source?.summary === BRIEF_SUMMARY) return true
	}
	return false
}

/**
 * The brief this step should carry, or undefined when it is not owed.
 *
 * @param session the agent's Session
 * @returns the message to prepend, or undefined
 */
export function subagentBrief(session) {
	if (!isSubagentSession(session)) return undefined
	if (briefed(session)) return undefined
	const seeded = session.header?.isSeeded === true
	return createUserMessage({
		content: [{ type: 'text', text: seeded ? BRIEF_SEEDED : BRIEF_FRESH }],
		source: { kind: BRIEF_SOURCE_KIND, form: BRIEF_FORM, summary: BRIEF_SUMMARY }
	})
}

function isSubagentTaskDelivery(message) {
	const kind = message?.source?.kind
	return message?.source === undefined || kind === 'user' || kind === 'agent-message'
}

/**
 * Append the subagent `<workstyle>` recency anchor whenever a step delivers a
 * fresh task or `send_message` wakeup (`user` / `agent-message`), never during
 * internal tool loops.
 *
 * @param {{ kind?: string, messages?: object[] }} decision
 * @returns the trailing notice message, or undefined
 */
export function subagentWorkstyleNotice(decision) {
	if (decision?.kind !== 'enter') return undefined
	const messages = Array.isArray(decision.messages) ? decision.messages : []
	if (!messages.some((message) => isSubagentTaskDelivery(message))) return undefined
	if (messages.some((message) => message?.source?.kind === BRIEF_SOURCE_KIND && message?.source?.summary === SUBAGENT_WORKSTYLE_SUMMARY)) {
		return undefined
	}
	return createUserMessage({
		content: [{ type: 'text', text: SUBAGENT_WORKSTYLE_LINE }],
		// Omit form:'notice' so DSH's context-injection header shows summary without SwitchNoticeLine duplicating it.
		source: { kind: BRIEF_SOURCE_KIND, summary: SUBAGENT_WORKSTYLE_SUMMARY }
	})
}
