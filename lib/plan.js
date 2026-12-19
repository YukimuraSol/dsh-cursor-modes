/**
 * Plan mode's half of `dsh-cursor-modes`: the `cursorPlan:policy` section
 * (order 502), the `create_plan` tool, the markdown edit gate, the plan-mode
 * delegation branch, and the `plugin:cursormodes/plandoc` record append.
 *
 * Moved here from `dsh-cursor-plan/lib/index.js` (blueprint §1.5, §4.2):
 *
 *   isMarkdown / isExistingUiBlock / isUiCapture / isPlanFile / scanPlanFiles /
 *   planModeBlock
 *   delegationBlock                                                              :252-303
 *   firstHeading                                                                 :306-311
 *   section `cursorPlan:policy` order 502                                        :435-449
 *   `create_plan` registration                                                  :457-540
 *   `agent/pre-step` pending commit                                              :421-433
 *   planDoc mount: pre-execute clock / post-execute scan + append
 *
 * ## Boundary discipline (blueprint §1.5)
 *
 * - This file never reads `state.pending` itself: it asks for the mode in
 *   force through {@link selectedMode}, which since 2026-11-03 answers the
 *   LOGGED mode only — a staged selection counts once it lands, so no pending
 *   entry gates or re-labels anything here. The one pending touch is
 *   {@link commitPending}, whose map `state.js` owns as the single writer; I2
 *   still forbids reading `stateOf(session, 'mode').mode` here.
 * - This file registers the section and the tool in {@link wirePlan}; it never
 *   calls `host.on`. The four hook bodies (pre-step commit / pre-execute clock /
 *   pre-execute gate / post-execute scan + append) are exported as
 *   plain functions so `index.js` owns the single registration point of each hook.
 *
 * @module dsh-cursor-modes/plan
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { PLAN_MODE_ID, PLAN_TOOL, judgeBackend } from './cursor-plan.js';
import { GATE_TOOLS, gateDelegation } from './delegation-gate.js';
import { plansDir, readPlanDispatch, writePlanFile } from './planfile.js';
import { CREATE_PLAN_DESCRIPTION, buildModeRules } from './prompts.js';
import { appendPlanDocEvent } from './projection.js';
import { commitPending, loggedMode, selectedMode } from './state.js';
import { isSubagentSession } from './subagent-scope.js';

/**
 * Extensions whose edits stay legal in plan mode: the plan document itself.
 * Plan mode restricts edits to the artifact it produces, not to "writes the
 * plan tool performs" — the model edits the plan file directly to iterate.
 */
const PLAN_EXTENSIONS = ['.md', '.markdown', '.mdown', '.mkd', '.mkdn', '.mdx'];

/** Write-shaped tools and the argument naming the file they will change. */
export const WRITE_TOOLS = [
	{ name: 'write', field: 'file_path' },
	{ name: 'edit', field: 'file_path' },
	{ name: 'str_replace_editor', field: 'path', commands: ['create', 'str_replace', 'insert'] }
];

/** True when `path` names a markdown file. */
export function isMarkdown(path) {
	const lower = String(path).toLowerCase();
	return PLAN_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * True when `path` is an EXISTING .uiblock draft under the active Harness home
 * (added 2026-10-17). Boundary check, not a suffix check: `../../x.uiblock`
 * cannot escape the dir. Creation stays `create_ui_block`'s job (it registers
 * the block); only the in-place revision of an existing draft is a plain edit.
 */
export function isExistingUiBlock(path) {
	if (typeof path !== 'string' || !path.toLowerCase().endsWith('.uiblock')) return false;
	const dir = resolve(join(harnessHome(), 'ui-blocks'));
	const abs = resolve(path);
	if (!abs.startsWith(dir + sep)) return false;
	try { return statSync(abs).isFile(); } catch { return false; }
}

/** Absolute `<DSH_HOME>`: the base every path exemption below must read. */
function harnessHome() {
	return process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
		? process.env.DSH_HOME
		: join(homedir(), '.dsh');
}

/**
 * True when `path` resolves INSIDE the generated-material tree
 * `<DSH_HOME>/ui-captures` (added 2026-11-11): the pages and dumps a UI block is
 * assembled from. A capture is a product, not source, so writing it is not
 * execution — and refusing it only pushed the model onto `run_code`, which paid
 * a second block build for the same bytes.
 *
 * Boundary check on the RESOLVED absolute path, never a substring: a `..` escape
 * resolves into the block directory and stops matching, and a lookalike sibling
 * (`ui-captures-x`) fails because the prefix must end on a separator. Case is
 * folded only where the filesystem folds it (Windows); on a POSIX host
 * `UI-CAPTURES` is a different directory and stays out.
 */
export function isUiCapture(path) {
	if (typeof path !== 'string' || path === '') return false;
	const dir = resolve(join(harnessHome(), 'ui-captures'));
	const abs = resolve(path);
	const fold = process.platform === 'win32' ? (value) => value.toLowerCase() : (value) => value;
	return fold(abs).startsWith(fold(dir) + sep);
}

/** True when `path` is a create_plan landing file (`*.plan.md`). */
export function isPlanFile(path) {
	return typeof path === 'string' && path.toLowerCase().endsWith('.plan.md');
}

/**
 * Every `*.plan.md` in `plansDir()`, with the stat the mount decision needs.
 *
 * The directory is the whole search space: `create_plan` writes there and this
 * package writes a plan file nowhere else. A missing directory is an empty list
 * (the first `create_plan` makes it); a file that vanishes between `readdir`
 * and `stat` is simply not there.
 *
 * @param {string} [dir] overrides `plansDir()`; the self-check injects a temp dir.
 * @returns {Array<{ path: string, mtimeMs: number, bornMs: number, size: number }>}
 */
export function scanPlanFiles(dir = plansDir()) {
	let names;
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const files = [];
	for (const name of names) {
		if (!isPlanFile(name)) continue;
		const path = resolve(join(dir, name));
		try {
			const stat = statSync(path);
			if (stat.isFile()) files.push({ path, mtimeMs: stat.mtimeMs, bornMs: stat.birthtimeMs, size: stat.size });
		} catch {
			// gone between readdir and stat: nothing to mount
		}
	}
	return files;
}

/**
 * Claim one plan file for one session.
 *
 * Nothing is mountable until it is claimed. `plans/` is shared by every
 * session, the file name carries no session id and the frontmatter carries
 * none either, so an mtime window alone cannot say whose file it is.
 *
 * @param {object} state the single state bag
 * @param {string} sessionId
 * @param {string} path
 */
export function adoptPlanFile(state, sessionId, path) {
	if (typeof sessionId !== 'string' || !isPlanFile(path)) return;
	let adopted = state.adopted.get(sessionId);
	if (adopted === undefined) {
		adopted = new Set();
		state.adopted.set(sessionId, adopted);
	}
	adopted.add(resolve(path));
}

/** The open turn number from the boundary projection, or `undefined`. */
function openTurn(host, session) {
	const turn = host.sessionProjections.stateOf(session, 'turnBoundary')?.lastTurn;
	return typeof turn === 'number' && turn > 0 ? turn : undefined;
}

/**
 * Start of one tool call: stamp the window's `t0`.
 *
 * `[t0, now]` is the whole decision for "which file did this call touch", and
 * claim source B compares the file's birth time against the same instant, so no
 * per-turn snapshot has to be kept or cleaned up.
 *
 * ponytail: `lastT0` is one value, so two PARALLEL calls share the later start
 * and a write in the earlier one can fall outside its window. Upgrade path: key
 * `t0` by `exec.token`.
 *
 * @param {object} state the single state bag
 */
export function notePlanCallStart(state) {
	state.lastT0 = Date.now();
}

/**
 * End of one tool call: mount the plan file this call touched, if any.
 *
 * The tool NAME is never consulted - only the directory's mtimes against the
 * call window `[t0, now]`, so `pwsh`, `run_code`'s `fs` calls and everything
 * else count exactly like `write` and `edit`. Only a claimed file is mountable:
 * one that already existed and was never claimed stays out even when its mtime
 * lands in the window.
 *
 * The record goes out HERE, inside the call that touched the file, because the
 * client's turn-tail card only accepts a record whose seq is before the turn's
 * closing reply (`selectCreatePlan`: `plan.seq < owner.seq`). Three writes in
 * one turn therefore write three records and the card shows the last one; a
 * turn that touches nothing writes none. `published` keeps that to one record
 * per new content, so a call that only reads publishes nothing.
 *
 * A plan whose frontmatter carries a `dispatched` stamp is never published
 * (2026-12-07): dispatch closes the plan, and publishing an edit of it would
 * hand the card new content for a file it already shows as Dispatched.
 *
 * @param {object} host
 * @param {object} state
 * @param {object} exec the call that just ran
 * @param {object} result its result; `create_plan`'s value carries the path
 */
export function notePlanActivity(host, state, exec, result) {
	const session = exec?.agent?.session;
	const sessionId = session?.id;
	if (typeof sessionId !== 'string') return;
	// Claim source A: `create_plan`'s own return value names the file it wrote.
	if (exec.name === PLAN_TOOL && result?.isError !== true && isPlanFile(result?.value?.path)) {
		adoptPlanFile(state, sessionId, result.value.path);
	}
	if (selectedMode(host, state, session) !== PLAN_MODE_ID) return;
	const turn = openTurn(host, session);
	if (turn === undefined) return;
	const files = scanPlanFiles();
	const t0 = state.lastT0;
	// Claim source B: a file born inside this call window was created by this
	// call, whoever wrote it. `t0 === 0` means no start was stamped, so nothing
	// is claimed rather than everything.
	if (t0 > 0) {
		for (const file of files) {
			if (state.adopted.get(sessionId)?.has(file.path) === true) continue;
			if (file.bornMs >= t0) adoptPlanFile(state, sessionId, file.path);
		}
	}
	const adopted = state.adopted.get(sessionId);
	if (adopted === undefined) return;
	let best;
	for (const file of files) {
		if (!adopted.has(file.path)) continue;
		// Publish each CONTENT once: the mtime we last wrote a record for is the
		// watermark. A call that changes nothing publishes nothing, and a call
		// whose write happened earlier in the same `run_code` body (before a
		// nested sub-dispatch re-stamped `t0`) is still published here.
		if (state.published.get(file.path) === file.mtimeMs) continue;
		if (best === undefined || file.mtimeMs > best.mtimeMs) best = file;
	}
	if (best === undefined) return;
	// A dispatched plan is closed: the card reads that stamp and keeps reading
	// Dispatched, so a later edit must never be published as this turn's plan.
	// Checked here, at the ONE emit point, because `create_plan`'s claim above
	// never goes through the scan — a guard in the scan would miss it.
	if (readPlanDispatch(best.path).dispatched === true) return;
	let text;
	try {
		text = readFileSync(best.path, 'utf8');
	} catch (error) {
		host.logger.warn('dsh-cursor-modes: failed to read the plan file after a call: %o', error);
		return;
	}
	try {
		appendPlanDocEvent(session, { turn, path: best.path, plan: text });
		state.published.set(best.path, best.mtimeMs);
	} catch (error) {
		host.logger.warn('dsh-cursor-modes: failed to append planDoc after a call: %o', error);
	}
}

/**
 * Refuse every covered write to a plan whose frontmatter says it was dispatched.
 * The card reads that same stamp, so an edit here could never be built again.
 * Shell tools are deliberately outside this file-tool gate.
 */
export function dispatchedPlanBlock(exec) {
	const write = WRITE_TOOLS.find((tool) => tool.name === exec.name);
	if (write === undefined) return undefined;
	const args = exec.arguments;
	if (typeof args !== 'object' || args === null) return undefined;
	if (write.commands !== undefined && !write.commands.includes(args.command)) return undefined;
	const path = args[write.field];
	if (!isPlanFile(path)) return undefined;
	const stamp = readPlanDispatch(path);
	if (stamp.dispatched !== true) return undefined;
	return `${exec.name} on ${path} is blocked because this plan was already dispatched at ${stamp.at}. The card reads Dispatched for good and the Build buttons never come back, so editing this file cannot produce an executable revision. Call create_plan for a new plan. To reopen this plan, the user can delete the dispatched line from its frontmatter in a text editor; that restores the undispatched state and its Build buttons.`;
}

/**
 * Would this call change a file outside the planning material (the plan document
 * or an existing `.uiblock` draft)? Returns the blocking reason, or `undefined`
 * to allow. Shell tools are deliberately not covered: this is the markdown-edit
 * gate, not a general sandbox.
 */
export function planModeBlock(exec) {
	const write = WRITE_TOOLS.find((tool) => tool.name === exec.name);
	if (write === undefined) return undefined;
	const args = exec.arguments;
	if (typeof args !== 'object' || args === null) return undefined;
	if (write.commands !== undefined && !write.commands.includes(args.command)) return undefined;
	const path = args[write.field];
	if (isMarkdown(path)) return undefined;
	if (isExistingUiBlock(path)) return undefined;
	if (isUiCapture(path)) return undefined;
	return `Plan mode is active, so only planning material may be edited: the plan document (${PLAN_EXTENSIONS.join(', ')}), an existing UI draft under ~/.dsh/ui-blocks/ (*.uiblock; create new ones with create_ui_block), or generated material under ~/.dsh/ui-captures/. ${exec.name} on ${typeof path === 'string' && path !== '' ? path : 'that target'} is blocked until the user approves the plan. Iterate on the plan file itself, or ask the user to Build. Only the user can change the mode; the official exit_plan_mode tool is not available here.`;
}

/**
 * The route the LLM judge asks on: the session's own provider and the session's
 * own model, and nothing else.
 *
 * `model` is not read here on purpose. It is the JEV connection's model id — the
 * decision model the judge is asked with — so a deployment that filled the JEV
 * connection in has a model id no chat provider can serve. Following the session
 * means following it exactly: the branch that needs no connection must not read
 * one, or a saved JEV route would silently break the follow branch.
 *
 * @param {object} host
 * @param {object} exec
 * @returns {{ llm: object | undefined, provider: string, model: string }}
 */
function llmRouteOf(host, exec) {
	const config = exec.agent?.session?.requestHeader?.()?.config;
	const provider = typeof config?.provider === 'string' ? config.provider : '';
	const sessionModel = typeof config?.model === 'string' ? config.model : '';
	return { llm: host.get('llm'), provider, model: sessionModel };
}

/**
 * Plan-mode delegation branch, ahead of the markdown write gate. Both gated
 * tools — `subagent` and `send_message` — are judged read-only first. Off
 * unless the deployment enables the gate.
 *
 * `gateOf` is read per judged call, so a settings-card edit reaches the next
 * delegation without a restart; it falls back to the composed config until the
 * settings namespace is registered.
 *
 * ponytail: the credential is resolved per call and never cached, so a rotated
 * key reaches the next delegation; the ceiling is one resolve per judged call.
 *
 * @param {object} host
 * @param {object} exec
 * @param {() => object} gateOf Effective gate values for this call.
 * @param {{ last: object | null }} [verdicts] Receives the outcome, in memory only.
 * @returns {Promise<string | undefined>} Deny reason, or `undefined` to fall
 * through to the markdown gate.
 */
export async function delegationBlock(host, exec, gateOf, verdicts) {
	const gate = gateOf();
	if (!gate.enabled) return undefined;
	if (!GATE_TOOLS.includes(exec.name)) return undefined;
	// The judge backend is read per judged call, so a settings-card edit reaches
	// the next delegation. An unknown value lands on `jev`, reported once here.
	const backend = judgeBackend(gate.backend);
	if (backend !== gate.backend) {
		host.logger.warn('dsh-cursor-modes: unknown gate.backend %o, judging with jev', gate.backend);
	}
	// The LLM backend needs no judge credential at all: it asks the session's own
	// model through the host `llm` service, so nothing is resolved on that path —
	// and, on purpose, neither the key nor the endpoint below is even read, so a
	// JEV connection saved in the settings can never leak into the follow branch.
	let apiKey;
	let baseUrl;
	if (backend !== 'llm') {
		// The card's own connection row wins: a key stored as plain text in the
		// plugin config is what the reader just pasted. Only when it is empty does
		// the older credential reference get a say, which keeps every deployment
		// that never opens the card working exactly as before.
		apiKey = typeof gate.apiKey === 'string' ? gate.apiKey.trim() : '';
		if (apiKey === '') {
			try {
				apiKey = (await host.get('credentials')?.resolve(gate.apiKeyRef))?.value;
			} catch (error) {
				host.logger.warn('dsh-cursor-modes: delegation gate could not resolve %s: %o', gate.apiKeyRef, error);
			}
		}
		baseUrl = gate.baseUrl;
	}
	const route = backend === 'llm' ? llmRouteOf(host, exec) : undefined;
	let llmProvider = route?.provider;
	let llmModel = route?.model;
	if (backend === 'llm' && typeof gate.model === 'string' && gate.model.trim() !== '') {
		const raw = gate.model.trim();
		const sep = raw.indexOf('::');
		if (sep > 0) {
			llmProvider = raw.slice(0, sep);
			llmModel = raw.slice(sep + 2);
		} else {
			llmModel = raw;
		}
	}
	// An empty `model` leaves each backend on its own default route (session model for `llm`).
	const model = backend === 'llm'
		? llmModel
		: (typeof gate.model === 'string' && gate.model !== '' ? gate.model : undefined);
	const verdict = await gateDelegation({
		exec,
		apiKey,
		model,
		baseUrl,
		timeoutMs: gate.timeoutMs,
		onTimeout: gate.onTimeout === 'allow' ? 'allow' : 'deny',
		limits: { allowConfidence: gate.allowConfidence, workReject: gate.workReject },
		backend,
		llm: route?.llm,
		provider: llmProvider,
		signal: exec.signal
	});
	// The settings card's status line: the last judgement, never persisted and
	// never carrying the credential or the judged task text.
	if (verdicts !== undefined) verdicts.last = { allow: verdict.allow, reason: verdict.reason, backend, at: Date.now() };
	// One host log line per judgement, so a restart no longer erases the trail.
	// The numbers come from `verdict.audit` (never parsed back out of `reason`);
	// a branch with no audit — an empty payload, or an unreachable judge — logs
	// its reason instead. The credential and the judged task text are absent.
	const audit = verdict.audit;
	// The JEV line is unchanged, byte for byte, so an existing log trail still
	// greps the same; the LLM backend logs its own verdict and the model it used.
	const trail = backend === 'llm'
		? [
			'dsh-cursor-modes: delegation gate allow=%s backend=llm verdict=%s model=%s%s',
			verdict.allow,
			audit?.verdict ?? 'n/a',
			model ?? 'n/a',
			audit === undefined ? ` reason=${verdict.reason}` : ''
		]
		: [
			'dsh-cursor-modes: delegation gate allow=%s intent=%s confidence=%s change-probability=%s%s',
			verdict.allow,
			audit?.intent ?? 'n/a',
			audit?.confidence ?? 'n/a',
			audit?.work ?? 'n/a',
			audit === undefined ? ` reason=${verdict.reason}` : ''
		];
	// Neither sink may cost the judgement, so each one stands alone.
	try {
		host.logger.info(...trail);
	} catch {
		// ponytail: the logger's ring buffer is best-effort by construction.
	}
	// The deployment registers no logger exporter (cordis keeps an in-memory ring
	// buffer only), so the same line also goes to stderr — the sink the host log
	// file already captures. ponytail: stderr makes that file grow with every
	// judgement; swap in a rotating exporter (a daily split) when it matters.
	try {
		console.error(...trail);
	} catch {
		// ponytail: a closed stderr is not a judgement failure.
	}
	if (verdict.allow) return undefined;
	return `Plan-mode delegation gate: ${verdict.reason}. Plan mode allows delegation for the plan's read-only investigation only, so do that investigation yourself, or wait until the user changes the mode.`;
}

/** The plan's first markdown heading (any level), or `undefined` when it has none. */
function firstHeading(plan) {
	for (const line of String(plan).split('\n')) {
		const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
		if (match) return match[1];
	}
}

/**
 * Commit a mode selected while a turn was open, for the plan side.
 *
 * Delegates to {@link commitPending}: the merged machine has ONE pending map, so
 * the plan commit and the multi commit are the same operation. Kept as a named
 * seam because `index.js` calls the two sides separately (blueprint §4.2: one
 * `agent/pre-step` handler, internally two calls), and because a future
 * plan-only condition belongs here rather than in the shared writer.
 *
 * @param {object} host
 * @param {object} state
 * @param {{ session: object }} agent
 * @param {{ aborted?: boolean }} [signal]
 * @param {{ kind?: string }} decision
 * @returns the decision to hand on, unchanged.
 */
export function commitPlanMode(host, state, agent, signal, decision) {
	// S1: the staged mode lands only on a step that delivered the user's own
	// message, and the shared writer appends the one switch notice when it does.
	return commitPending(host, state, agent, decision, signal, { requireUserMessage: true });
}

/**
 * Register what plan mode owns on the host: the `cursorPlan:policy` section and
 * the `create_plan` tool.
 *
 * The section order stays 502 (blueprint §4.3): that puts it just past the
 * official `plan:policy` (500) and before `team:policy` (600), and it is
 * byte-identical to what `dsh-cursor-plan` produced for any plan-only session —
 * a different number would only introduce a prompt drift nobody can explain.
 *
 * The tool is registered UNCONDITIONALLY so the request tool catalog is constant
 * across mode switches: a toggled catalog flushes the KV cache from the first
 * changed schema token. An inactive mode costs the schema on every request,
 * never a cache flush.
 *
 * @param {object} host context carrying `systemPrompt`, `tools`, `sessionProjections`
 * @param {object} state the single state bag from `createState()`
 */
const AI_BROWSER_TOOLS = [
	'browser_open',
	'browser_snapshot',
	'browser_act',
	'browser_control',
	'browser_status',
	'browser_screenshot'
];

function hasAiBrowserTool(host, agent) {
	return AI_BROWSER_TOOLS.some((name) => {
		try {
			return host.tools.get(name, agent) !== undefined;
		} catch {
			return false;
		}
	});
}

function hasUiBlockTool(host, agent) {
	try {
		return host.tools.get('create_ui_block', agent) !== undefined;
	} catch {
		return false;
	}
}

export function wirePlan(host, state, isActive) {
	host.systemPrompt.section({
		name: 'cursorPlan:policy',
		order: 502,
		// The mode rules are a constant and do NOT vary with the mode: that is what
		// keeps the system prompt byte-stable across a switch, so the provider's
		// prompt cache survives it. The live mode reaches the model as one line of
		// message text (`<当前模式>X</当前模式>`), appended after the latest user message
		// by `ensureModeMarker` in the `agent/pre-step` hook (lib/state.js, called from
		// lib/index.js) — never from here, and never as a system-prompt context.
		//
		// Branches, all pure functions of what this host mounts and of whose step
		// is being asked:
		//   a subagent                  -> '' (see subagent-scope.js)
		//   minimal or disabled session -> '' (see enablement.js)
		//   hasUiBlock x hasAiBrowser   -> buildModeRules(...)
		//
		// Agent Teams does not alter MODE_RULES: every instance shares the
		// exact same prompt text regardless of whether team tools are enabled.
		text: (context) => {
			if (context.agent === undefined) return '';
			if (isSubagentSession(context.agent.session)) return '';
			if (typeof isActive === 'function' && !isActive(context.agent)) return '';
			return buildModeRules({
				hasUiBlock: hasUiBlockTool(host, context.agent),
				hasAiBrowser: hasAiBrowserTool(host, context.agent)
			});
		}
	});

	host.tools.register(defineTool({
		name: PLAN_TOOL,
		description: CREATE_PLAN_DESCRIPTION,
		parameters: {
			name: {
				type: 'string',
				description: 'A short name for the plan. IMPORTANT: This should only be provided on the FIRST call. On subsequent updates, this field will be ignored to keep the plan file name stable.'
			},
			overview: {
				type: 'string',
				description: 'A 1-2 sentence high-level description of the plan that summarizes what will be accomplished'
			},
			plan: {
				type: 'string',
				required: true,
				description: 'The complete plan, as markdown, starting with a # heading that names it. The execution checklist belongs in the body as its own section.'
			}
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				properties: {
					title: {
						type: 'string',
						required: true
					},
					path: {
						type: 'string',
						required: true
					},
				}
			},
			render: (args, value) => [{
				type: 'text',
				text: `Plan file: ${value.path}\nPlan "${value.title}" created.`
			}]
		},
		execute: async (args) => {
			const plan = String(args.plan ?? '').trim();
			if (!/^#\s+\S/.test(plan)) {
				throw new Error(`${PLAN_TOOL} requires a non-empty markdown plan starting with a # heading naming it`);
			}
			const { path } = writePlanFile({
				name: args.name,
				overview: args.overview,
				plan
			});
			return {
				title: firstHeading(plan) ?? 'Plan',
				path
			};
		},
		presentCall: (args) => ({
			card: 'generic',
			title: firstHeading(args.plan) ?? 'Plan',
			kind: 'other',
			content: [{ type: 'text', text: String(args.plan ?? '') }]
		})
	}));
}
