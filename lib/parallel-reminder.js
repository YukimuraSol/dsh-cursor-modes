/**
 * Mid-turn parallel tool-call reminder for `dsh-cursor-modes` (two-phase):
 *
 * 1. `recordParallelToolStep(exec, result, isPtc)` runs in `tools/post-execute`
 *    and records whether top-level steps used parallel calls.
 *    - PTC mode (when `run_code` is registered on `agent.ctx`, regardless of
 *      preset name): inspects top-level `run_code` calls. A call with
 *      `Promise.all` / `Promise.allSettled` / `Promise.any` / `Promise.race`
 *      OR `>= 2` `tools.*` invocations resets the counter; a `run_code` call
 *      that only invokes `todo_write` is ignored; otherwise increments
 *      `serialSteps` and arms the reminder at 8 / 16 / 24...
 *    - Non-PTC mode: counts non-`todo_write` top-level calls in the current
 *      step (`currentStepCalls`). When the next `agent/pre-step` settles the
 *      step, `>= 2` calls resets `serialSteps`, `=== 1` increments it and
 *      emits the reminder at 8 / 16 / 24...
 * 2. `consumeParallelReminderMessage(agent, decision, isPtc)` runs in
 *    `agent/pre-step` (for both main agents and subagents) and emits a
 *    standalone `user/message` (`source: { kind: 'dsh-cursor-modes' }`),
 *    rendering as "上下文注入 · dsh-cursor-modes" in the UI.
 *
 * @module dsh-cursor-modes/parallel-reminder
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { isBuildClick } from './switch.js';

export const PARALLEL_REMIND_INTERVAL = 8;
const MAX_TRACKED_SESSIONS = 256;
export const PARALLEL_REMINDER_SOURCE_KIND = 'dsh-cursor-modes';

const PROMISE_PARALLEL_RE = /\bPromise\.(?:all|allSettled|race|any)\s*\(/;
const TOOL_CALL_RE = /\btools\.([a-zA-Z0-9_]+)/g;

/**
 * @type {Map<string, {
 *   serialSteps: number,
 *   pendingSteps: number,
 *   pendingIsPtc: boolean,
 *   currentStepCalls: number,
 *   currentStepHasParallel: boolean
 * }>}
 */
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
		entry = {
			serialSteps: 0,
			pendingSteps: 0,
			pendingIsPtc: false,
			currentStepCalls: 0,
			currentStepHasParallel: false
		};
		stateBySession.set(sid, entry);
	}
	return entry;
}

function parseCodeArg(exec) {
	const args = exec?.arguments ?? exec?.args;
	if (args && typeof args === 'object') {
		return typeof args.code === 'string' ? args.code : '';
	}
	if (typeof args === 'string') {
		try {
			const parsed = JSON.parse(args);
			return typeof parsed?.code === 'string' ? parsed.code : '';
		} catch {
			return '';
		}
	}
	return '';
}

function parseRunCodeTools(code) {
	const names = [];
	for (const match of code.matchAll(TOOL_CALL_RE)) {
		names.push(match[1]);
	}
	return names;
}

/**
 * Format the parallel-call reminder text for PTC vs non-PTC.
 *
 * @param {number} steps
 * @param {boolean} isPtc
 * @returns {string}
 */
export function formatParallelReminderText(steps, isPtc) {
	if (isPtc) {
		return `<system_reminder>你已经连续 ${steps} 次在runcode中没有并行子工具调用，请根据workstyle反思效率与行为，在接下来的任务中发挥PTC的优势，按需并行提效，具体以实际工作内容为准</system_reminder>`;
	}
	return `<system_reminder>你已经连续 ${steps} 次在工具调用时没有并行，请根据workstyle反思效率与行为，在接下来的任务中按需并行提效，具体以实际工作内容为准</system_reminder>`;
}

/**
 * Post-execute tracker: updates per-session serial tool-call counters.
 *
 * @param {object} exec
 * @param {object} result
 * @param {boolean} isPtc whether `run_code` is active for this agent
 */
export function recordParallelToolStep(exec, result, isPtc) {
	if (!exec || !result) return;
	// Ignore nested PTC sub-calls; we judge the enclosing `run_code` program.
	if (exec.parent !== undefined) return;

	const sid = sessionKeyOf(exec.agent);
	const name = String(exec.name || '');

	if (isPtc || name === 'run_code') {
		if (name !== 'run_code') {
			// Direct non-run_code top-level call (e.g. direct tool in hybrid/PTC):
			// ignore todo_write, otherwise track in currentStepCalls.
			if (name === 'todo_write') return;
			const entry = getEntry(sid);
			entry.currentStepCalls += 1;
			return;
		}
		if (result.isError) return;
		const code = parseCodeArg(exec);
		if (!code) return;
		const calledTools = parseRunCodeTools(code);
		if (calledTools.length > 0 && calledTools.every((n) => n === 'todo_write')) return;

		const entry = getEntry(sid);
		if (PROMISE_PARALLEL_RE.test(code) || calledTools.length >= 2) {
			entry.serialSteps = 0;
			entry.pendingSteps = 0;
			entry.currentStepHasParallel = true;
			return;
		}
		entry.serialSteps += 1;
		if (
			entry.serialSteps >= PARALLEL_REMIND_INTERVAL
			&& entry.serialSteps % PARALLEL_REMIND_INTERVAL === 0
		) {
			entry.pendingSteps = entry.serialSteps;
			entry.pendingIsPtc = true;
		}
		return;
	}

	// Non-PTC native tool mode: accumulate calls within the current step;
	// `consumeParallelReminderMessage` settles the batch at next `agent/pre-step`.
	if (name === 'todo_write') return;
	const entry = getEntry(sid);
	entry.currentStepCalls += 1;
}

function isNewTurnDelivery(message) {
	if (!message || message.role !== 'user') return false;
	const kind = message?.source?.kind;
	return message?.source === undefined || kind === 'user' || kind === 'agent-message' || isBuildClick(message);
}

/**
 * Pre-step injector: resets the serial counter when a new turn begins
 * (user message / Build click / subagent dispatch / `send_message`), otherwise
 * settles any finished non-PTC step batch and returns a standalone
 * `user/message` (`source: { kind: 'dsh-cursor-modes' }`) when the serial
 * counter hits `8 / 16 / 24...`, or `undefined`.
 *
 * @param {object} agent
 * @param {object} decision
 * @param {boolean} isPtc
 */
export function consumeParallelReminderMessage(agent, decision, isPtc) {
	if (decision?.kind !== 'enter') return undefined;
	const sid = sessionKeyOf(agent);
	const entry = stateBySession.get(sid);
	if (!entry) return undefined;

	const messages = Array.isArray(decision.messages) ? decision.messages : [];
	if (messages.some((message) => isNewTurnDelivery(message))) {
		entry.serialSteps = 0;
		entry.pendingSteps = 0;
		entry.currentStepCalls = 0;
		entry.currentStepHasParallel = false;
		return undefined;
	}

	// Settle any non-run_code step batch first
	if (entry.currentStepHasParallel) {
		entry.currentStepHasParallel = false;
		entry.currentStepCalls = 0;
	} else if (entry.currentStepCalls >= 2) {
		entry.serialSteps = 0;
		entry.pendingSteps = 0;
		entry.currentStepCalls = 0;
	} else if (entry.currentStepCalls === 1) {
		entry.currentStepCalls = 0;
		entry.serialSteps += 1;
		if (
			entry.serialSteps >= PARALLEL_REMIND_INTERVAL
			&& entry.serialSteps % PARALLEL_REMIND_INTERVAL === 0
		) {
			entry.pendingSteps = entry.serialSteps;
			entry.pendingIsPtc = Boolean(isPtc);
		}
	}

	if (entry.pendingSteps <= 0) return undefined;
	const steps = entry.pendingSteps;
	const msgIsPtc = entry.pendingIsPtc;
	entry.pendingSteps = 0;

	return createUserMessage({
		content: [{ type: 'text', text: formatParallelReminderText(steps, msgIsPtc) }],
		source: { kind: PARALLEL_REMINDER_SOURCE_KIND }
	});
}

/**
 * Clear in-memory parallel reminder state (for tests).
 */
export function resetParallelReminderState() {
	stateBySession.clear();
}
