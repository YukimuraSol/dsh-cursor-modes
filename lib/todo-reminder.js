/**
 * Lightweight mid-turn todo progress reminder for `dsh-cursor-modes`.
 *
 * Zero-noise when no active todo list exists or when the agent updates todos
 * regularly. Only when a session has pending todo items and goes
 * `TODO_REMIND_INTERVAL` top-level steps without calling `todo_write`, appends
 * a single `<system_reminder>` to the top-level tool result (`run_code` in PTC
 * or top-level tool in native mode).
 *
 * @module dsh-cursor-modes/todo-reminder
 */

export const TODO_REMIND_INTERVAL = 8;
const MAX_TRACKED_SESSIONS = 256;

/** @type {Map<string, { hasPending: boolean, stepsSinceTodo: number, updatedInCurrentStep: boolean }>} */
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
		entry = { hasPending: false, stepsSinceTodo: 0, updatedInCurrentStep: false };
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
 * Post-execute hook: tracks `todo_write` calls and appends a concise reminder
 * every `TODO_REMIND_INTERVAL` top-level steps while pending todos remain.
 */
export function attachTodoReminder(exec, result, decision) {
	if (!exec || !result) return decision;
	const sid = sessionKeyOf(exec.agent);
	const name = String(exec.name || '');

	if (name === 'todo_write') {
		if (!result.isError) {
			const entry = getEntry(sid);
			const args = exec.arguments ?? exec.args;
			entry.hasPending = hasActiveTodoItems(args);
			entry.stepsSinceTodo = 0;
			entry.updatedInCurrentStep = exec.parent !== undefined;
		}
		return decision;
	}

	// Only count top-level executions so nested PTC sub-calls inside `run_code`
	// never inflate the step counter or receive hidden reminders.
	if (exec.parent !== undefined) return decision;

	const entry = stateBySession.get(sid);
	if (!entry) return decision;

	if (entry.updatedInCurrentStep) {
		entry.updatedInCurrentStep = false;
		return decision;
	}

	if (!entry.hasPending) return decision;

	entry.stepsSinceTodo += 1;

	if (
		entry.stepsSinceTodo < TODO_REMIND_INTERVAL
		|| entry.stepsSinceTodo % TODO_REMIND_INTERVAL !== 0
	) {
		return decision;
	}

	if (result.isError || (decision && decision.kind === 'block')) return decision;

	const reminderText = `<system_reminder>距上次更新 todo 已过 ${entry.stepsSinceTodo} 步，请根据任务进度及时同步to do状态，并反思当前任务阶段是否存在过度执行/重心聚焦错误的情况</system_reminder>`;
	const base = decision && typeof decision === 'object' ? decision : { kind: 'accept' };
	const prevBlocks = Array.isArray(base.content)
		? base.content
		: (Array.isArray(result.content) ? result.content : []);
	return {
		...base,
		content: [...prevBlocks, { type: 'text', text: `\n${reminderText}` }]
	};
}

/**
 * Clear todo reminder tracking for a single disposed session.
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
