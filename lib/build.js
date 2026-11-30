/**
 * The Build buttons' host half: the one message a Build click leaves behind.
 *
 * The mode half belongs to dsh-mode-switch, and the card stages it there first
 * (its pending bridge, `/stage`). This route then writes the user's decision into
 * the session with `agent.steer`, which splices the loop's own inbox and emits
 * `agent/inbox/inserted` — the exact hook dsh-mode-switch applies the staged mode
 * at, as a net change. So the mode is already committed when this message's step
 * assembles its prompt.
 *
 * Deliberately not a command. A resolved command execution appends
 * `command/run` + `command/done`, and the conversation renders that pair as a
 * persistent flow node (`dsh-commands`, `dsh-client-ui-chat`), which is the
 * receipt storm the mode control exists to avoid. A Build click therefore leaves
 * exactly one trace in the session: this message, which the model has to see anyway.
 *
 * @module dsh-cursor-plan/build
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { boardOf } from './board.js';
import { resolve, sep } from 'node:path';
import { NOTICE_PLUGIN } from './cursor-plan.js';
import { isLoopbackRequest } from './gate-settings.js';
import { markPlanDispatched, plansDir, readPlanDispatch } from './planfile.js';

/** Loopback bridge the two Build buttons call. */
export const BUILD_PATH = '/api/dsh-cursor-modes/build';

/**
 * Loopback read of one plan's dispatch stamp. The card asks this on mount, so a
 * plan that was already built comes back showing Dispatched instead of the two
 * buttons - across reloads, reopened sessions and other browsers.
 */
export const PLAN_STATE_PATH = '/api/dsh-cursor-modes/plan-state';

/**
 * Whether a client-supplied path is a plan file this plugin is allowed to touch.
 * The card passes the path the host itself embedded as `Plan file: <path>`, so
 * the only real job here is refusing everything outside `<plansDir>/`: no
 * traversal, no arbitrary reads, no writes anywhere else.
 *
 * @param {unknown} candidate the `path` query value.
 * @returns {string | undefined} the resolved absolute path, or undefined.
 */
export function planPathOf(candidate) {
	if (typeof candidate !== 'string' || candidate === '') return undefined;
	if (!candidate.endsWith('.plan.md')) return undefined;
	let root;
	try {
		root = resolve(plansDir());
	} catch {
		return undefined;
	}
	const abs = resolve(candidate);
	if (!abs.startsWith(root + sep)) return undefined;
	return abs;
}

/**
 * Button choice → the mode id dsh-mode-switch stages for it. The card keeps its
 * own copy because staging happens before this route is even called.
 */
export const BUILD_TARGETS = Object.freeze({ multi: 'multi', default: 'default' });

/** Button choice → the label printed on the button the user pressed. */
export const BUILD_LABELS = Object.freeze({ multi: 'Build in Multi', default: 'Build in Default' });

/** One bridge body cap: a session id, a choice and a plan path. */
const MAX_JSON_BODY_BYTES = 8192;

/** What a settled Build click tells the model. */
const BUILD_INSTRUCTION = 'Implement the plan as specified.'
	+ ' The plan file is in your context history; the plan body is NOT.'
	+ ' Read it before you start, do NOT edit the plan file itself, and do NOT create a new plan'
	+ ' — the plan file stays for reference.';

/**
 * The tail only "Build in Default" carries (2026-11-23). The execution checklist
 * is no longer a `create_plan` parameter and no longer frontmatter, so the plan
 * BODY is the only place it lives. One sentence asks for the conversion and
 * stops there: how the checklist is sliced into steps is the agent's own
 * judgement, which is exactly what the plugin must not pin down for it.
 */
const BUILD_DEFAULT_TAIL = ' Start by turning the plan\'s execution-checklist section into your own todo list (`todo_write`), then execute it.';

/**
 * The tail only "Build in Multi" carries. Multi is the Build that ends in
 * delegation, so its extra sentences say how the plan is handed over: the worker
 * gets the path, the slice it owns and its own slice of the checklist WRITTEN INTO
 * THE PROMPT, reads the plan file itself, and never receives a copy of the plan
 * body.
 *
 * 2026-11-29: what is handed over is the prompt's own checklist paragraph, not a
 * tool argument. The `subagent` `todos` parameter was never the official tool's,
 * our patch that added it is gone (lib/subagent-todos.js deleted), and the order
 * to "write those items as your own todo list, then work through it in order and
 * keep it current" is the only channel left - so it has to be said out loud.
 * The discipline sentence keeps the checklist out of this conversation for the
 * same reason as before: the workers do the work, the main thread only assigns it.
 * The leading space is what makes each piece render as one more sentence pinned to
 * BUILD_INSTRUCTION.
 *
 * 2026-11-30: the tail now names `subagent_fork`. A forked child already carries
 * this conversation, so its prompt should hold this job and its acceptance
 * criteria — not the background it can already see. Without that sentence the
 * click-time instruction said nothing about WHICH tool to dispatch with, and the
 * mode rules were the only place the fork was named.
 *
 * This is the variant for a host WITHOUT `team_task_create`; a host that mounts
 * the shared task board gets {@link PLAN_HANDOFF_BOARD} instead, because a board
 * carries the checklist better than a prompt paragraph does.
 */
const PLAN_HANDOFF = ' When you delegate, dispatch each worker with `subagent_fork`'
	+ ' — the child already carries this conversation, so its prompt holds this job and its acceptance criteria,'
	+ ' not the background it can already see.'
	+ ' Give it the plan file path, the part it owns, and its own slice of the checklist written into the prompt'
	+ ' — and have it read the plan file itself; never paste the plan body into a worker prompt.'
	+ ' Start every worker prompt with this order: before you touch anything, write those items as your own todo list,'
	+ ' then work through it in order and keep it current.'
	+ ' Keep the checklist in the workers\' hands: do not write your own todo list in this conversation'
	+ ' — the main thread assigns work and reports back.';

/**
 * {@link PLAN_HANDOFF} for a host that mounts the shared task board: the "write
 * the slice into the prompt and have the worker build its own todo list"
 * half-sentence is replaced by "write it on the board and have each worker claim
 * its item". The board IS the checklist, so asking every worker to list the same
 * items again would duplicate it — that is why this variant keeps the board
 * wording instead of the prompt-order wording (2026-11-29). Both variants keep
 * the same discipline sentence — do not write your own todo list in this
 * conversation — because that rule is about WHO works, not about where the
 * checklist sits.
 */
const PLAN_HANDOFF_BOARD = ' When you delegate, give each worker the plan file path and the part it owns,'
	+ ' and have it read the plan file itself; never paste the plan body into a worker prompt.'
	+ ' Put the checklist on the shared task board with `team_task_create`, and tell each worker to claim its item there'
	+ ' and keep the board updated — do not write your own todo list in this conversation.';

/**
 * The message text a Build click writes. One restrained opening line names the
 * button — that is the whole point, the model has to see which Build was pressed
 * — and the rest is the instruction the retired `/cursor-plan build` steered
 * with, so a click still means "leave planning and implement".
 *
 * The shared base is verbatim for both buttons. Each appends a tail of its own:
 * Default the one sentence that turns the checklist section into this session's
 * todo list, Multi the handover sentences (board variant when the board exists).
 *
 * @param {'multi' | 'default'} choice
 * @param {boolean} [onBoard] whether this host mounts `team_task_create`.
 * @returns {string}
 */
export function buildText(choice, onBoard = false) {
	if (choice === 'multi') {
		const handover = onBoard === true ? PLAN_HANDOFF_BOARD : PLAN_HANDOFF;
		return `The user clicked "${BUILD_LABELS[choice]}". ${BUILD_INSTRUCTION}` + handover;
	}
	return `The user clicked "${BUILD_LABELS[choice]}". ${BUILD_INSTRUCTION}` + BUILD_DEFAULT_TAIL;
}

/**
 * One Build click, as the loop wants to receive it: role `user` (dsh-mode-switch
 * only applies a staged mode to the user's own prompt) and stamped as this
 * plugin's notice, the same shape the command path used.
 *
 * @param {'multi' | 'default'} choice
 * @param {boolean} [onBoard] whether this host mounts `team_task_create`.
 * @returns {object} the user message to steer into the session.
 */
export function buildMessage(choice, onBoard = false) {
	return createUserMessage({
		content: [{ type: 'text', text: buildText(choice, onBoard) }],
		source: { kind: NOTICE_PLUGIN, form: 'notice', summary: `The user clicked ${BUILD_LABELS[choice]}.` }
	});
}

/** One JSON response; a refusal is a body with a `code`, never a transport error. */
function writeJson(res, status, body) {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' });
	res.end(JSON.stringify(body));
}

/** The parsed request body, or `undefined` for a malformed or oversized one. */
async function readJsonBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_JSON_BODY_BYTES) return undefined;
		chunks.push(chunk);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		return undefined;
	}
}

/**
 * Build the bridge route — one exact POST path, loopback-only. It never switches
 * the mode and never executes a command: the mode was staged by the card and the
 * message below is the only thing this route adds.
 *
 * @param {{ get: (sessionId: string) => object | undefined }} agents The live agent registry.
 * @param {((agent: object) => boolean) | unknown} [boardPredicate] Whether this
 *   agent has a usable shared task board — asked per click so the Agent Teams
 *   switch is followed live. Named apart from `boardOf` on purpose: that import
 *   is the predicate's own implementation and must not be shadowed here. Any
 *   non-function (an older caller passing the retired state bag) means "no board".
 * @returns {Array<{ kind: string, path: string, handler: Function }>}
 */
export function makeBuildRoutes(agents, boardPredicate) {
	// Read per click, never cached: a host whose tools service cannot answer is
	// simply a host with no shared task board.
	const isBoard = (agent) => {
		if (typeof boardPredicate !== 'function') return false;
		try {
			return boardPredicate(agent) === true;
		} catch {
			return false;
		}
	};
	return [{
		kind: 'exact',
		path: BUILD_PATH,
		handler: async (req, res) => {
			if (!isLoopbackRequest(req)) {
				writeJson(res, 403, { ok: false, code: 'loopback-only', message: 'loopback requests only' });
				return;
			}
			if (req.method !== 'POST') {
				writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed: ' + String(req.method ?? '') });
				return;
			}
			const body = await readJsonBody(req);
			if (body === undefined || typeof body !== 'object' || body === null || Array.isArray(body)) {
				writeJson(res, 400, { ok: false, code: 'malformed-request', message: 'a JSON object body is required' });
				return;
			}
			const sessionId = body.sessionId;
			if (typeof sessionId !== 'string' || sessionId === '') {
				writeJson(res, 400, { ok: false, code: 'malformed-request', message: 'sessionId must be a non-empty string' });
				return;
			}
			const choice = body.choice;
			if (typeof choice !== 'string' || !Object.hasOwn(BUILD_TARGETS, choice)) {
				writeJson(res, 400, { ok: false, code: 'unknown-choice', message: 'choice must be one of ' + Object.keys(BUILD_TARGETS).join(', ') });
				return;
			}
			// The plan file is optional (an older client sends none) but, when sent,
			// it must be one of OUR plan files and it is validated before anything is
			// steered: a bad path refuses the click instead of half-applying it.
			let planFile;
			if (body.planFile !== undefined && body.planFile !== null && body.planFile !== '') {
				planFile = planPathOf(body.planFile);
				if (planFile === undefined) {
					writeJson(res, 400, { ok: false, code: 'invalid-plan-path', message: 'planFile must be a plan file under ' + plansDir() });
					return;
				}
			}
			// A session with no live agent cannot be handed a message, and replying
			// ok there would leave the card believing a build started.
			const agent = agents?.get?.(sessionId);
			if (agent === undefined) {
				writeJson(res, 409, { ok: false, code: 'session-not-live', message: 'no live agent for session ' + sessionId });
				return;
			}
			try {
				// One message, no todo staging (2026-11-23): the checklist is a
				// section of the plan body now, so this route writes nothing else
				// into the session. "Build in Default" asks the agent to turn that
				// section into its own todo list; "Build in Multi" points the
				// workers at the plan (or at the shared task board when the host
				// mounts one) and orders each of them to build its own todo list
				// from the prompt. A `todos` field in the body is ignored.
				agent.steer(buildMessage(choice, isBoard(agent)));
			} catch (error) {
				writeJson(res, 500, { ok: false, code: 'steer-failed', message: error instanceof Error ? error.message : String(error) });
				return;
			}
			// The dispatch stamp lands in the plan file's frontmatter AFTER the message
			// is in the inbox: the card must never show a permanent Dispatched for a
			// build that never started. A failed write is reported, not fatal - the
			// build did start, only its receipt is missing.
			let dispatched = false;
			let dispatchError;
			if (planFile !== undefined) {
				try {
					markPlanDispatched(planFile, choice);
					dispatched = true;
				} catch (error) {
					dispatchError = error instanceof Error ? error.message : String(error);
					console.warn('[dsh-cursor-modes] build started but the plan dispatch stamp was not written: %s', dispatchError);
				}
			}
			writeJson(res, 200, {
				ok: true,
				value: {
					sessionId,
					choice,
					mode: BUILD_TARGETS[choice],
					dispatched,
					...dispatchError === undefined ? {} : { dispatchError }
				}
			});
		}
	}, {
			kind: 'exact',
			path: PLAN_STATE_PATH,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { ok: false, code: 'loopback-only', message: 'loopback requests only' });
					return;
				}
				if (req.method !== 'GET') {
					writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: 'method not allowed: ' + String(req.method ?? '') });
					return;
				}
				let url;
				try {
					url = new URL(req.url ?? '/', 'http://127.0.0.1');
				} catch {
					writeJson(res, 400, { ok: false, code: 'malformed-request', message: 'unreadable request url' });
					return;
				}
				const planFile = planPathOf(url.searchParams.get('path'));
				if (planFile === undefined) {
					writeJson(res, 400, { ok: false, code: 'invalid-plan-path', message: 'path must be a plan file under ' + plansDir() });
					return;
				}
				const value = readPlanDispatch(planFile);
				if (value.invalid !== undefined) {
					console.warn('[dsh-cursor-modes] invalid dispatched value in %s: %s', planFile, value.invalid);
				}
				writeJson(res, 200, { ok: true, value });
			}
		}];
}
