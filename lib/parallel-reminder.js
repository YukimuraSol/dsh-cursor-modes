/**
 * Mid-turn parallel tool-call reminder for `dsh-cursor-modes` (PTC-only, two-phase):
 *
 * 1. `recordParallelToolStep(exec, result, isPtc)` runs in `tools/post-execute`
 *    and tracks top-level `run_code` calls when `run_code` is active (`isPtc`,
 *    regardless of preset name). Non-PTC / standard mode is intentionally left
 *    alone (no parallel reminder). A `run_code` call with
 *    `Promise.all` / `Promise.allSettled` / `Promise.any` / `Promise.race` OR
 *    `>= 2` `tools.*` invocations resets the counter; a `run_code` call that
 *    only invokes `todo_write` is ignored; otherwise increments `serialSteps`
 *    and arms the reminder at 8 / 16 / 24...
 *    Nested calls carry `parent.token === outerRunCode.token`; their actual
 *    post-execute count decides whether the enclosing program used >= 2
 *    sub-tools, regardless of tool type or source-code shape. Promise combinators
 *    remain a source fallback. One sub-tool (including todo_write) increments
 *    serialSteps and arms the reminder at 8 / 16 / 24...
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
const MAX_PENDING_RUNS = 256;
export const PARALLEL_REMINDER_SOURCE_KIND = 'dsh-cursor-modes';

const PROMISE_PARALLEL_RE = /\bPromise\.(?:all|allSettled|race|any)\s*\(/;

/**
 * @type {Map<string, {
 *   serialSteps: number,
 *   pendingSteps: number,
 *   pendingIsPtc: boolean,
 *   currentStepCalls: number,
 *   currentStepHasParallel: boolean,
 *   currentToolStep: object | undefined
 * }>}
 */
const stateBySession = new Map();
// Keyed by the outer run_code's opaque exec.token, never by callId. Each entry
// is deleted when that outer call settles; the cap also bounds orphaned runs.
const subCallCountByRun = new Map();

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
			seenRunCode: false,
			currentStepCalls: 0,
			currentStepHasParallel: false,
			currentToolStep: undefined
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

function clearSerial(entry) {
	entry.serialSteps = 0;
	entry.pendingSteps = 0;
}

function beginRecordStep(entry, toolStep) {
	if (toolStep !== undefined && entry.currentToolStep !== toolStep) {
		entry.currentToolStep = toolStep;
		entry.currentStepCalls = 0;
		entry.currentStepHasParallel = false;
	}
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
	if (!exec) return;
	// Every real nested post-execute counts, including todo_write and errors.
	if (exec.parent !== undefined) {
		const token = exec.parent.token;
		if (token !== undefined) {
			if (!subCallCountByRun.has(token) && subCallCountByRun.size >= MAX_PENDING_RUNS) {
				const oldest = subCallCountByRun.keys().next().value;
				if (oldest !== undefined) subCallCountByRun.delete(oldest);
			}
			subCallCountByRun.set(token, (subCallCountByRun.get(token) ?? 0) + 1);
		}
		return;
	}

	const sid = sessionKeyOf(exec.agent);
	const name = String(exec.name || '');

	// Non-PTC / standard mode (no `run_code`): do not remind on parallel calls.
	if (!isPtc && name !== 'run_code') return;
	if (name !== 'run_code') return;
	const entry = getEntry(sid);
	entry.seenRunCode = true;
	beginRecordStep(entry, exec.toolStep);
	try {
		if (entry.currentStepHasParallel) return;
		entry.currentStepCalls += 1;
		// Multiple top-level run_code calls in one assistant step are already
		// parallel from the model's perspective; never add them as serial steps.
		if (entry.currentStepCalls >= 2) {
			clearSerial(entry);
			entry.currentStepHasParallel = true;
			return;
		}
		const subCallCount = exec.token === undefined ? 0 : (subCallCountByRun.get(exec.token) ?? 0);
		const code = parseCodeArg(exec);
		if (subCallCount >= 2 || PROMISE_PARALLEL_RE.test(code)) {
			clearSerial(entry);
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
	} finally {
		// Success, tool error, and malformed input all settle the same run.
		if (exec.token !== undefined) subCallCountByRun.delete(exec.token);
	}
}

export function isNewTurnDelivery(message) {
	if (!message || message.role !== 'user') return false;
	const kind = message?.source?.kind;
	return message?.source === undefined || kind === 'user' || kind === 'agent-message' || kind === 'schedule' || isBuildClick(message);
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
	if (!isPtc && !entry.seenRunCode) return undefined;

	const messages = Array.isArray(decision.messages) ? decision.messages : [];
	if (messages.some((message) => isNewTurnDelivery(message))) {
		clearSerial(entry);
		entry.currentStepCalls = 0;
		entry.currentStepHasParallel = false;
		entry.currentToolStep = undefined;
		return undefined;
	}
	// The next assistant step starts a fresh top-level-call batch.
	entry.currentStepCalls = 0;
	entry.currentStepHasParallel = false;
	entry.currentToolStep = undefined;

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
	subCallCountByRun.clear();
}

/** Small observable snapshot for the runnable self-check. */
export function getParallelReminderDebugState(agent) {
	const entry = stateBySession.get(sessionKeyOf(agent));
	return {
		serialSteps: entry?.serialSteps ?? 0,
		pendingSteps: entry?.pendingSteps ?? 0,
		currentStepCalls: entry?.currentStepCalls ?? 0,
		currentStepHasParallel: entry?.currentStepHasParallel ?? false,
		pendingRunCount: subCallCountByRun.size
	};
}
