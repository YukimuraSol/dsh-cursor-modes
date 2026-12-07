/**
 * Mid-turn todo progress reminder for `dsh-cursor-modes` (two-phase):
 *
 * 1. `recordTodoReminderStep(exec, result)` runs in `tools/post-execute` and
 *    tracks top-level tool steps since the last `todo_write`. When pending
 *    todos remain and the step count hits 8 / 16 / 24..., it arms
 *    `pendingSteps` without mutating tool results.
 * 2. `consumeTodoReminderMessage(agent, decision)` runs in `agent/pre-step`
 *    (for both main agents and subagents) and appends a standalone
 *    `user/message` with `source: { kind: 'dsh-cursor-modes' }` (no `form`),
 *    so the UI renders a native "上下文注入 · dsh-cursor-modes" collapsible row
 *    and the model receives it at the end of the step's messages.
 *
 * @module dsh-cursor-modes/todo-reminder
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { isNewTurnDelivery } from './parallel-reminder.js';

export const TODO_REMIND_INTERVAL = 10;
const MAX_TRACKED_SESSIONS = 256;
export const TODO_REMINDER_SOURCE_KIND = 'dsh-cursor-modes';

/** @type {Map<string, { hasPending: boolean, stepsSinceTodo: number, updatedInCurrentStep: boolean, pendingSteps: number }>} */
const stateBySession = new Map();

function sessionKeyOf(agent) {
	return String(agent?.session?.id ?? '__default__');
}

function getEntry(sid) {
	let entry = stateBySession.get(sid);
	if (!entry) {
		if (stateBySession.size >= MAX_TRACKED_SESSIONS) {
			const oldest = stateBySession.keys().next().value;
			if (oldest !== undefined) stateBySession.delete(oldest);
		}
		entry = { hasPending: false, stepsSinceTodo: 0, updatedInCurrentStep: false, pendingSteps: 0 };
		stateBySession.set(sid, entry);
	}
	return entry;
}

function hasActiveTodoItems(args) {
	const todos = args && typeof args === 'object' ? args.todos : undefined;
	if (!Array.isArray(todos)) return false;
	return todos.some((item) => {
		if (!item || typeof item !== 'object') return false;
		const status = String(item.status || '').toLowerCase();
		return status !== 'completed' && status !== 'cancelled' && status !== 'canceled';
	});
}

/**
 * Format the reminder message text for a given step count.
 *
 * @param {number} steps
 * @returns {string}
 */
export function formatTodoReminderText(steps) {
	return `<system_reminder>距上次更新 todo 已过 ${steps} 步，请根据任务进度及时同步to do状态，并反思当前任务阶段是否存在过度执行/重心聚焦错误的情况</system_reminder>`;
}

/**
 * Post-execute tracker: updates step count and arms `pendingSteps` every
 * `TODO_REMIND_INTERVAL` top-level steps while pending todos remain.
 */
export function recordTodoReminderStep(exec, result) {
	if (!exec || !result) return;
	const sid = sessionKeyOf(exec.agent);
	const name = String(exec.name || '');

	if (name === 'todo_write') {
		if (!result.isError) {
			const entry = getEntry(sid);
			const args = exec.arguments ?? exec.args;
			entry.hasPending = hasActiveTodoItems(args);
			entry.stepsSinceTodo = 0;
			entry.pendingSteps = 0;
			entry.updatedInCurrentStep = exec.parent !== undefined;
		}
		return;
	}

	// Only count top-level executions so nested PTC sub-calls inside `run_code`
	// never inflate the step counter.
	if (exec.parent !== undefined) return;

	const entry = stateBySession.get(sid);
	if (!entry) return;

	if (entry.updatedInCurrentStep) {
		entry.updatedInCurrentStep = false;
		return;
	}

	if (!entry.hasPending) return;

	entry.stepsSinceTodo += 1;

	if (
		entry.stepsSinceTodo >= TODO_REMIND_INTERVAL
		&& entry.stepsSinceTodo % TODO_REMIND_INTERVAL === 0
	) {
		entry.pendingSteps = entry.stepsSinceTodo;
	}
}

/**
 * Pre-step injector: consumes any armed reminder for `agent.session` and
 * returns a standalone `user/message` (`source: { kind: 'dsh-cursor-modes' }`),
 * or `undefined` when no reminder is pending.
 */
export function consumeTodoReminderMessage(agent, decision) {
	if (decision?.kind !== 'enter') return undefined;
	const sid = sessionKeyOf(agent);
	const entry = stateBySession.get(sid);
	if (!entry) return undefined;

	const messages = Array.isArray(decision.messages) ? decision.messages : [];
	if (messages.some((message) => isNewTurnDelivery(message))) {
		entry.hasPending = false;
		entry.stepsSinceTodo = 0;
		entry.pendingSteps = 0;
		entry.updatedInCurrentStep = false;
		return undefined;
	}

	if (entry.pendingSteps <= 0) return undefined;
	const steps = entry.pendingSteps;
	entry.pendingSteps = 0;
	return createUserMessage({
		content: [{ type: 'text', text: formatTodoReminderText(steps) }],
		source: { kind: TODO_REMINDER_SOURCE_KIND }
	});
}

/**
 * Append a message to `decision.messages` if `extra` is defined.
 */
export function appendDecisionMessage(decision, extra) {
	if (extra === undefined) return decision;
	const messages = Array.isArray(decision?.messages) ? decision.messages : [];
	return { ...decision, messages: [...messages, extra] };
}

/**
 * Clear todo reminder tracking for a single session.
 */
export function clearTodoReminderSession(sessionId) {
	if (typeof sessionId === 'string' && sessionId !== '') {
		stateBySession.delete(sessionId);
	}
}

/**
 * Clear in-memory todo reminder state (for tests).
 */
export function resetTodoReminderState() {
	stateBySession.clear();
}
