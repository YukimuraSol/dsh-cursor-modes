/**
 * The one `apply()`: four `ctx.inject` groups, one `agent/pre-step`, one
 * `tools/pre-execute`, one `tools/post-execute` - plus the three shipped
 * presets derived by `preset-derive.js` before any of it. Since 2026-11-23 this
 * package serves the MAIN agent only: every hook returns untouched for a
 * subagent session, and the subagent-facing modules live in
 * dsh-subagent-manager (merged into lib/subagent-manager.js in 0.4.0; the
 * `todos` handover was deleted outright on 2026-11-29). No mode command registers
 * anywhere: the mode control's bridge stages a selection and `agent/pre-step`
 * commits it when the step delivers the user's own message (口径 S1). No
 * business logic lives here (blueprint §1.5 boundary discipline 1) — every hook
 * body is a named function exported by `state/plan/multi/switch`.
 *
 * ## Registration surface (blueprint §4.2)
 *
 *   projection `mode` (stateVersion 4)   → projection.js, registered here
 *   section `mode:policy` order 501      → wireMulti (kept, renders '')
 *   section `cursorPlan:policy` order 502 → wirePlan (the MODE_RULES constant)
 *   tool `create_plan`                   → wirePlan
 *   `agent/pre-step`                     → here (1): commits the mode and appends
 *                                          the one-line `<当前模式>` marker
 *   `tools/pre-execute`                  → here (1)
 *   `tools/post-execute`                 → here (1)
 *   8 HTTP routes                        → build.js + routes.js + gate-settings.js
 *   1 settings seam                      → settings.js
 *   3 presets cordis/ptc/standard        → preset-derive.js (derived, plan-mode off)
 *
 * ## Why the HTTP routes are split across two inject groups
 *
 * `routes.js` can build all eight at once (`makeRoutes`), but the two families
 * have different service needs: build + switch need `agents`, the settings
 * family needs `settings`. Merging them into one group would make a host
 * without a `settings` service lose the build and switch routes too — the old
 * tree registered them independently and so does this one. `makeRoutes` stays
 * as the reference table that `self-check-runtime.mjs` compares the two live
 * groups against, so the split cannot silently drift.
 *
 * ## 2026-11-16: the multitask quota gate is gone
 *
 * `tools/pre-execute` keeps exactly one judgement branch — the plan-mode write
 * gate, with the delegation judge ahead of it. `tools/post-execute` only notes
 * plan activity. The per-Agent call quota, its two notices, the
 * `agent/inbox/claimed` wake observer and the `request_more_edits` tool were
 * removed together with `lib/gate.js`: the constraint is the prompt now, not a
 * counter that refuses calls.
 *
 * ## Why the shipped presets are derived here
 *
 * The deployment wants the official plan mode gone from all three shipped
 * presets, and it cannot be taken away at runtime: `@deepseek-ai/dsh-plan-mode`
 * is one package supplying the `exit_plan_mode` tool, the `/plan` command, the
 * `plan:policy` prompt section, the `plan` session projection, an
 * `agent/pre-step` hook and the `planMode` service. Hiding the tool leaves the
 * other five, which is a session that enters plan mode and cannot leave it. The
 * row not loading is the only lever that removes all six, and a row lives in a
 * preset.
 *
 * The profile patch cannot reach it either: a patch entry replaces a preset's
 * `config.plugins` wholesale, so the only declarative edit is a full restatement
 * — which pins the preset to the version it was copied from. That is what this
 * profile stopped doing: three `disabled: true` stubs, and the rows are derived
 * from the shipped files at load (`lib/preset-derive.js`).
 *
 * It belongs to this package because this package already owns the deployment's
 * mode vocabulary, and the profile frees the three ids for it by disabling the
 * shipped rows. Two plugins deriving the same id would make every load a race
 * whose loser is `Duplicate agent preset` — and the loser leaves the instance
 * with no preset to create a session from. So the claim is single-owner, here.
 *
 * @module dsh-cursor-modes
 */

import schemastery from '@deepseek-ai/schemastery';
import { makeBuildRoutes } from './build.js';
import { GATE_DEFAULTS, PLAN_MODE_ID, judgeBackend, resolveConfig } from './cursor-plan.js';
import {
	ENABLEMENT_DEFAULTS,
	createEnablementController,
	makeEnablementRoutes,
	normalizeEnablement
} from './enablement.js';
import { GATE_SETTINGS_NS, makeGateModelsRoute, makeGateRoutes } from './gate-settings.js';
import { makeMemoryRoutes } from './memory-routes.js';
import {
	commitPlanMode,
	delegationBlock,
	dispatchedPlanBlock,
	notePlanActivity,
	notePlanCallStart,
	planModeBlock,
	wirePlan
} from './plan.js';
import { commitMultiMode, wireMulti } from './multi.js';
import {
	modeProjectionDefinition,
	registerModeEventTypes
} from './projection.js';
import { makeSwitchRoutes } from './routes.js';
import { credentialView, installGateSection } from './settings.js';
import { createState, ensureModeMarker, selectedMode } from './state.js';
// 2026-11-23: `list_running_agent` and the subagent `todos` handover moved into
// the subagent manager, which since 0.4.0 ships in THIS package
// (lib/subagent-manager.js, wired at the end of `apply`); the hooks below return
// untouched for a subagent session because this package serves the MAIN agent.
// 2026-11-29: the `todos` handover itself is DELETED — the `subagent` tool has no
// such parameter and the checklist now travels in the prompt.
import { apply as applySubagentManager } from './subagent-manager.js'
import { subagentBrief, subagentWorkstyleNotice } from './subagent-brief.js';
import { isSubagentAgent } from './subagent-scope.js';
// The three shipped presets, derived at load with `plan-mode` switched off. Run
// first thing in `apply()`: this profile disables the shipped rows, so these are
// the only presets the instance has.
import { derivePresets } from './preset-derive.js';
import { FORK_SURFACE, attachForkSurfaceReader, registerForkSurface } from './fork-surface.js';
import { wireWorkstyle } from './workstyle.js';
// Tool-description overrides retired for 0.3.0-rc.1: all tools use official descriptions.
import { attachPostEditDiagnostics, wireDiagnostics } from './diagnostics.js';
import { wireCodebaseSearch } from './codebase-index.js';
import { makeMemoryInjector } from './memory-inject.js';
import { memoryDirBlock } from './memory-gate.js';
import { wireMemoryTools } from './memory-tools.js';
import {
	appendDecisionMessage,
	consumeTodoReminderMessage,
	recordTodoReminderStep
} from './todo-reminder.js';
import {
	consumeParallelReminderMessage,
	recordParallelToolStep
} from './parallel-reminder.js';

/**
 * Whether a Config value is one of the Loader's live volatile references rather
 * than plain data. The same `Symbol.for` key cosmokit writes, so the test holds
 * across the ESM/CJS copies a linked plugin ends up with.
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');
const isVolatile = (value) => typeof value === 'object' && value !== null && VOLATILE_WRITE in value;

/**
 * Deployment config. `defaultSection` is the reserved placeholder the tree has
 * always accepted; the `gate` block is the delegation gate's deployment default
 * and, because it is `.volatile()`, also what makes the settings card work: a
 * settings namespace *is* a profile entry id, and a card edit is committed into
 * the running plugin's reference instead of remounting it.
 *
 * The bounds mirror `validateGatePatch` in `cursor-plan.js`, which still guards
 * the deployment config at load and every card write.
 */
export const Config = schemastery.object({
	defaultSection: schemastery.string().default(''),
	gate: schemastery.object({
		enabled: schemastery.boolean().default(GATE_DEFAULTS.enabled),
		// Which judge answers a delegation: the JEV decision model, or the
		// session's own chat model (no credential needed).
		backend: schemastery.string().default(GATE_DEFAULTS.backend),
		// The judge's model; empty follows the backend's own default route.
		model: schemastery.string().default(GATE_DEFAULTS.model),
		baseUrl: schemastery.string().default(GATE_DEFAULTS.baseUrl),
		timeoutMs: schemastery.number().step(1).min(1).default(GATE_DEFAULTS.timeoutMs),
		onTimeout: schemastery.string().default(GATE_DEFAULTS.onTimeout),
		allowConfidence: schemastery.number().min(0).max(1).default(GATE_DEFAULTS.allowConfidence),
		workReject: schemastery.number().min(0).max(1).default(GATE_DEFAULTS.workReject),
		// The legacy credential reference, and the JEV judge's own key stored as the
		// plain string the card's connection row types in. The key is the field the
		// card writes; the reference only resolves while the key is empty.
		apiKeyRef: schemastery.string().default(GATE_DEFAULTS.apiKeyRef),
		apiKey: schemastery.string().default(GATE_DEFAULTS.apiKey)
	}).default({ ...GATE_DEFAULTS }).volatile(),
	// Not `.volatile()` on purpose: this one is read once at load, and a live
	// reference would put it in the settings card's projection - which must not
	// offer a compaction switch. Values: false (default) leaves the shipped
	// `compaction-basic` row alone, true swaps in `dsh-cursor-modes/compaction`.
	compaction: schemastery.object({
		enabled: schemastery.boolean().default(false)
	}).default({ enabled: false }),
	enablement: schemastery.object({
		newSessionEnabled: schemastery.boolean().default(ENABLEMENT_DEFAULTS.newSessionEnabled),
		sessions: schemastery.dict(schemastery.boolean()).default({})
	}).default({ newSessionEnabled: ENABLEMENT_DEFAULTS.newSessionEnabled, sessions: {} }).volatile()
});

// The Loader unwraps this module's `export default` to the bare `apply` function
// and then reads `plugin.Config`, so the schema has to ride on the function
// itself. Without this line the entry exposes no Config, the settings namespace
// does not exist, and the card shows its "not registered" line.
apply.Config = Config;

// Same unwrapping, same reason: the Loader returns `exports.default` when the
// module has one (`cordis-plugin-loader` `unwrapExports`), so a module-level
// `export const inject` would be dropped here. The one service `apply()` reads
// itself is `agentPresets`; the four groups below keep declaring their own.
apply.inject = ['agentPresets'];

/**
 * Register the `fork-surface` subagent provider, now when the service is already
 * up, otherwise on the step it appears.
 *
 * Why not simply `ctx.inject(['subagents'], ...)` and await it: this plugin
 * mounts on hosts that have no subagent service at all, and it must keep doing
 * that. A host without `subagents` cannot mount `tool-subagent-fork` either, so
 * the id sitting in the derived preset is inert there, not dangling - there is
 * nothing to fail about. The read-back inside `registerForkSurface` covers the
 * case that does matter: the service is there and the provider did not stick.
 *
 * @param ctx - host-plane context of this plugin.
 * @returns accessors for the registered provider and its effect disposer, both
 *   `undefined` until registration happens.
 */
function installForkSurface(ctx) {
	const slot = { provider: undefined, dispose: undefined };
	// Declared through `ctx.inject`, never read off the outer ctx: the plugin's own
	// inject list stays the three it always declared, and a host without the
	// subagent service simply never fires this callback (its fork row cannot mount
	// there either, so the id in the preset is inert rather than dangling).
	ctx.inject(['subagents'], (host) => {
		const service = host.subagents;
		if (service === undefined || typeof service.registerProvider !== 'function') return;
		const existing = service.getProvider(FORK_SURFACE);
		if (existing !== undefined) {
			slot.provider = existing;
			return;
		}
		const { provider, dispose } = registerForkSurface(service);
		slot.provider = provider;
		slot.dispose = dispose;
		host.logger?.info?.('dsh-cursor-modes: subagent provider ' + FORK_SURFACE + ' registered (surface seed)');
	});
	return {
		get provider() { return slot.provider; },
		get dispose() { return slot.dispose; }
	};
}

/**
 * dsh-cursor-modes: the merged successor of `dsh-cursor-plan`, `dsh-modes` and
 * `dsh-mode-switch`. Owns the two policy sections, the `mode` session
 * projection, `create_plan`, the plan-mode edit gate, the delegation judge and
 * the eight HTTP routes. The mode is switched from the composer's mode control
 * only — no mode command exists.
 *
 * @param ctx - host-plane context. `agentPresets` arrives through
 *   `apply.inject` below; the four service groups declare their own.
 * @param config - deployment config; only the reserved `defaultSection` and the
 *   optional `gate` block are accepted. `gate` arrives as a volatile reference
 *   from 0.1.7 on: unwrapped once for the load-time check, read live per judged
 *   call.
 */
/**
 * The stored title of one session for the memory panel.
 *
 * A title is a `session/title` EVENT, not a header field: the live service folds
 * the log when the session is loaded, and anything not loaded has to be replayed
 * off disk through a read-only persistence handle. Both paths return the last
 * event's title; neither invents one from a message body, so an untitled session
 * shows its id rather than a guess.
 *
 * @param {object} sctx the injected host context
 * @param {string} sessionId the session to name
 * @returns {Promise<string | undefined>}
 */
/**
 * Shared in-memory title cache (`sessionId -> string | null`) kept fresh by
 * `session/title` events, plus coalesced batch fill via `sessionQuery.readTitleSnapshots`.
 */
function createTitleReader(sctx) {
	const cache = new Map();
	let inflight = null;

	if (typeof sctx.on === 'function') {
		try {
			const dispose = sctx.on('session/event', (session, event) => {
				if (event?.type !== 'session/title') return;
				const id = session?.id;
				const title = event?.data?.title;
				if (typeof id === 'string' && id !== '' && typeof title === 'string' && title !== '') {
					cache.set(id, title);
				}
			}, { global: true });
			if (typeof sctx.effect === 'function' && typeof dispose === 'function') {
				sctx.effect(() => dispose, 'dsh-cursor-modes: title cache listener');
			}
		} catch {}
	}

	const liveTitleOf = (sessionId) => {
		const live = sctx.get?.('sessions')?.get?.(sessionId);
		const titles = sctx.get?.('sessionTitle');
		if (live !== undefined && titles !== undefined) {
			try {
				const snapshot = titles.get(live);
				if (typeof snapshot?.title === 'string' && snapshot.title !== '') {
					cache.set(sessionId, snapshot.title);
					return snapshot.title;
				}
			} catch {}
		}
		return undefined;
	};

	const prefetch = async (ids) => {
		if (!Array.isArray(ids) || ids.length === 0) return;
		const missing = [];
		for (const id of ids) {
			if (typeof id !== 'string' || id === '') continue;
			if (liveTitleOf(id) !== undefined) continue;
			if (!cache.has(id)) missing.push(id);
		}
		if (missing.length === 0) return;
		const query = sctx.get?.('sessionQuery');
		if (typeof query?.readTitleSnapshots !== 'function') return;
		if (inflight !== null) {
			await inflight;
			return;
		}
		inflight = (async () => {
			try {
				const results = await query.readTitleSnapshots(missing);
				for (const entry of results ?? []) {
					const title = entry?.status === 'fulfilled' ? entry.value?.title?.title : undefined;
					if (typeof entry?.sessionId === 'string') {
						cache.set(entry.sessionId, typeof title === 'string' && title !== '' ? title : null);
					}
				}
			} catch {
				// Leave uncached so fallback can try individually.
			}
		})().finally(() => { inflight = null; });
		await inflight;
	};

	const titleOf = async (sessionId) => {
		const live = liveTitleOf(sessionId);
		if (live !== undefined) return live;
		if (cache.has(sessionId)) {
			const cached = cache.get(sessionId);
			return cached === null ? undefined : cached;
		}
		const found = await sessionTitleOf(sctx, sessionId);
		cache.set(sessionId, typeof found === 'string' && found !== '' ? found : null);
		return found;
	};

	return { titleOf, prefetch };
}

async function sessionTitleOf(sctx, sessionId) {
	const live = sctx.get?.('sessions')?.get?.(sessionId);
	const titles = sctx.get?.('sessionTitle');
	if (live !== undefined && titles !== undefined) {
		try {
			const snapshot = titles.get(live);
			if (snapshot !== undefined) return snapshot.title;
		} catch {
			// Fall through to the stored log: a live session whose title fold fails is
			// still a session with a title on disk.
		}
	}
	const persistence = sctx.get?.('sessionPersistence');
	if (persistence === undefined) return undefined;
	let handle;
	try {
		handle = await persistence.open(sessionId, 'read');
		const slice = await handle.read(0);
		const events = slice?.events ?? [];
		const found = events.findLast((event) => event?.type === 'session/title');
		const title = found?.data?.title;
		return typeof title === 'string' && title !== '' ? title : undefined;
	} catch {
		return undefined;
	} finally {
		try {
			await handle?.close?.();
		} catch {
			// A handle that refuses to close is the persistence layer's problem, not the panel's.
		}
	}
}

export async function apply(ctx, config = {}) {
	// Must run before any session is observed: a v4 log whose `cursorPlan/state`
	// is not in the host's whitelist throws out of `restoreReleasedV4Artifact`,
	// i.e. an old session simply fails to open. Synchronous by construction
	// (createRequire), so it stays the first act in the body - the await below is
	// allowed to yield, this call is not.
	registerModeEventTypes(process.argv);

	// Then the presets, awaited. Everything else this plugin does is additive;
	// the presets are not - the shipped rows are disabled in the profile, so a
	// derivation that failed quietly would leave an instance with no preset to
	// create a session from. Awaiting it here makes a miss fail the load, which
	// is the only outcome the operator can see. Registering from `apply()` is the
	// function plugin's `[Service.init]`: the same phase the shipped
	// `dsh-agent-preset` rows register in.
	//
	// The disposer is handed to `ctx.effect` so a reload releases the three ids
	// again; left registered, the next load would die on `Duplicate agent preset`
	// and take the whole instance's presets with it.
	// The fork provider, registered BEFORE the presets are derived: the three
	// derived presets point their `tool-subagent-fork` row at it, and a preset
	// naming a provider nobody supplies mounts no tool at all - silently.
	// `registerForkSurface` reads the provider back from the registry, so a miss
	// throws here, at load, instead of leaving `subagent_fork` absent.
	const fork = installForkSurface(ctx);
	ctx.effect(() => () => fork.dispose?.(), 'dsh-cursor-modes: fork-surface provider');
	const disposePresets = await derivePresets(ctx, import.meta.url, { compaction: config?.compaction });
	ctx.effect(() => disposePresets, 'dsh-cursor-modes: derived presets');
	// 0.1.7+ hands out every `.volatile()` Config field as a live reference. The
	// snapshot is unwrapped once so the load-time validation below still sees
	// plain data; the reference itself is kept for the per-call reads.
	const gateRef = config?.gate;
	const rawGate = isVolatile(gateRef) ? gateRef.get() : gateRef;
	// An unknown judge backend must not cost the plugin load: the gate keeps
	// working on `jev` and the value is named once, here, where a logger exists.
	if (typeof rawGate === 'object' && rawGate !== null && Object.hasOwn(rawGate, 'backend')
		&& judgeBackend(rawGate.backend) !== rawGate.backend) {
		console.warn('dsh-cursor-modes: unknown gate.backend %o, falling back to jev', rawGate.backend);
	}
	// Read before the preset derivation below: whether the presets keep the
	// shipped `compaction-basic` row is decided while they are derived.
	const compactionRef = config?.compaction;
	const rawCompaction = isVolatile(compactionRef) ? compactionRef.get() : compactionRef;
	const enablementRef = config?.enablement;
	const rawEnablement = isVolatile(enablementRef) ? enablementRef.get() : enablementRef;
	const config0 = resolveConfig({ ...config, gate: rawGate, compaction: rawCompaction, enablement: rawEnablement });
	/** Reserved for a future default-section payload; empty today. */
	void config0.defaultSection;
	/** Delegation-gate config; a deployment that sets no `gate` gets the off defaults. */
	const gate = { ...GATE_DEFAULTS, ...config0.gate };
	/** The single state bag: mode latches, pending map, notice ids. */
	const state = createState();
	/** Most recent judge outcome, in memory only: the settings card's status line reads it. */
	const verdicts = { last: null };
	/** Live per-session enablement + newSessionEnabled controller. */
	let reconcileMemoryTools = null;
	const enablement = createEnablementController({
		initial: config0.enablement ?? ENABLEMENT_DEFAULTS,
		readLive: () => (isVolatile(enablementRef) ? normalizeEnablement(enablementRef.get()) : undefined),
		onChange: () => {
			try {
				const agents = ctx.get?.('agents')?.list?.() ?? [];
				reconcileMemoryTools?.(agents);
			} catch {}
		}
	});
	const isActiveAgent = (agent) => enablement.isActive(ctx, agent);
	/**
	 * Effective gate values, read per judged call: from the live Config reference
	 * when the harness delivers one (0.1.7+, so a settings-card edit reaches the
	 * next delegation with no reload), else the value resolved at load. The
	 * settings seam below overrides this with its own snapshot on older hosts.
	 */
	let liveGate = () => (isVolatile(gateRef) ? { ...GATE_DEFAULTS, ...gateRef.get() } : gate);

	// Function plugins cannot read services on the outer ctx, so the services are
	// declared here. ponytail: one inject list, not a Service.
	// 'llm' is here for the LLM judge backend: it asks the session's own model
	// through the host's `llm` service and needs no credential of its own.
	// `subagents` is deliberately NOT declared: `list_running_agent` reads the
	// live `agents` registry per call and the lineage from Session headers (see
	// lib/list-running-agent.js), so this plugin mounts even where the subagent
	// service is absent.
	let liveWorkingDirectory = null;
	ctx.inject(['workingDirectory'], (wctx) => {
		liveWorkingDirectory = wctx.workingDirectory;
	});

	ctx.inject(['llm', 'systemPrompt', 'sessionProjections', 'tools'], (host) => {
		// The projection first: `loggedMode` throws on its first read when it is
		// not mounted, so a mis-ordered mount fails loudly instead of reading
		// `undefined` as a mode.
		host.sessionProjections.register(modeProjectionDefinition);

		wireWorkstyle(host, isActiveAgent);
		wireMulti(host);
		wirePlan(host, state, isActiveAgent);
		wireDiagnostics(host, () => liveWorkingDirectory);
		wireCodebaseSearch(host, () => liveWorkingDirectory);
		// 记忆：三个工具 + 每步补注入。工具挂在这里，注入器由 pre-step 调用。
		// `retryAttach` 是兜底：`agent/created` 时 `ctx.tools` 还没就绪的话，子代理的
		// 那一步再补挂一次（否则 fork 子代理会少两个工具、tools:sdk 前缀就错位了）。
		const disposeMemoryTools = wireMemoryTools(host, () => liveWorkingDirectory, isActiveAgent);
		reconcileMemoryTools = disposeMemoryTools.reconcile;
		const injectMemory = makeMemoryInjector(host, () => liveWorkingDirectory);

		// One pre-step. Commit first (plan, then multi): a staged switch lands on the
		// step that claims the user's own message, so every read below sees the mode
		// the step actually runs in.
		//
		// The mode marker is appended LAST, by `ensureModeMarker`: the model must
		// find `<当前模式>X</当前模式>` after the latest user message, and it is
		// appended only when that line is missing or names a different mode — so a
		// multi-step tool loop carries one marker, not one per step.
		const hasRunCode = (agent) => {
			try {
				const scope = agent?.scope ?? agent?.ctx;
				return scope !== undefined && host.tools.get('run_code', scope) !== undefined;
			} catch {
				return false;
			}
		};

		host.on('agent/pre-step', async ({ agent, signal }, next) => {
			// Minimal preset and disabled sessions get zero intervention from this plugin.
			if (agent !== undefined) {
				if (isSubagentAgent(agent)) {
					if (!isActiveAgent(agent)) {
						try { disposeMemoryTools.reconcile?.([agent]); } catch {}
						return next();
					}
				} else {
					const active = enablement.freezeIfFresh(ctx, agent);
					if (!active) {
						try { disposeMemoryTools.reconcile?.([agent]); } catch {}
						return next();
					}
				}
			}
			// Ensure DSH 0.3.0 subagent_fork reads the trimmed surface seed instead
			// of the full historical log (which overflows V8 string length on long sessions).
			attachForkSurfaceReader(agent?.session, () => fork.provider);
			// A subagent gets no mode commit and no mode marker (its own hooks below
			// skip it too) - but it does get one role brief, prepended so the child
			// reads 「继承的对话 → 简报 → 主代理交给它的任务」. 判据见 subagent-scope.js，
			// 简报本身见 subagent-brief.js。
			const isPtc = hasRunCode(agent);
			if (isSubagentAgent(agent)) {
				const decision = await next()
				if (decision?.kind === 'reject') return decision
				const brief = subagentBrief(agent.session)
				const workstyleNotice = subagentWorkstyleNotice(decision)
				const todoReminder = consumeTodoReminderMessage(agent, decision)
				const parallelReminder = consumeParallelReminderMessage(agent, decision, isPtc)
				// 子代理也拿到记忆索引与 project.md：它读的是同一个会话树的那一份。
				try { disposeMemoryTools.retryAttach?.(agent); } catch {}
				const memoryMessages = await injectMemory(agent, signal)
				if (
					brief === undefined
					&& workstyleNotice === undefined
					&& todoReminder === undefined
					&& parallelReminder === undefined
					&& memoryMessages.length === 0
				) return decision
				const messages = Array.isArray(decision?.messages) ? decision.messages : []
				const nextMessages = [
					...(brief !== undefined ? [brief] : []),
					...messages,
					...(workstyleNotice !== undefined ? [workstyleNotice] : []),
					...(todoReminder !== undefined ? [todoReminder] : []),
					...(parallelReminder !== undefined ? [parallelReminder] : []),
					...memoryMessages
				]
				return { ...decision, messages: nextMessages }
			}
			try { disposeMemoryTools.retryAttach?.(agent); } catch {}
			const decision = await next();
			const planned = commitPlanMode(host, state, agent, signal, decision);
			const settled = commitMultiMode(host, state, agent, signal, planned);
			const marked = ensureModeMarker(host, state, agent, settled);
			const withTodo = appendDecisionMessage(marked, consumeTodoReminderMessage(agent, marked));
			const withParallel = appendDecisionMessage(withTodo, consumeParallelReminderMessage(agent, withTodo, isPtc));
			const memoryMessages = await injectMemory(agent, signal);
			if (memoryMessages.length === 0) return withParallel;
			const base = Array.isArray(withParallel?.messages) ? withParallel.messages : [];
			return { ...withParallel, messages: [...base, ...memoryMessages] };
		}, { global: true });

		// One pre-execute: the plan-mode gate, and nothing else (see the module docblock).
		host.on('tools/pre-execute', async (exec, next) => {
			if (exec.agent === undefined) return next();
			if (!isActiveAgent(exec.agent)) return next();
			attachForkSurfaceReader(exec.agent.session, () => fork.provider);
			// The plan-mode gate is the main agent's; a subagent's calls are its own.
			if (isSubagentAgent(exec.agent)) return next();
			const session = exec.agent.session;
			// The only judgement source: `selectedMode` is the LOGGED mode. A staged
			// selection never gates early — it lands at `agent/pre-step` on the step
			// that claims the user's own message (口径 S1) and gates from then on.
			const mode = selectedMode(host, state, session);
			// The mount decision's clock (plan.js): every plan write stamped at or after
			// this instant belongs to this call's window. Stamped before any await, so it
			// is the start of the CALL, not the start of the gate.
			notePlanCallStart(state);

			// A dispatched plan is closed in every mode, not only in plan mode.
			const dispatched = dispatchedPlanBlock(exec);
			if (dispatched !== undefined) return { kind: 'deny', reason: dispatched };

			// 记忆卡片只能走 add_memory / edit_memory（project.md 例外，见 memory-gate.js）。
			const memoryDenied = await memoryDirBlock(exec, host, () => liveWorkingDirectory);
			if (memoryDenied !== undefined) return { kind: 'deny', reason: memoryDenied };

			// The plan-mode gate. The delegation judge runs ahead of the markdown
			// gate, the same order `dsh-cursor-plan` used internally.
			if (mode === PLAN_MODE_ID) {
				const delegated = await delegationBlock(host, exec, () => liveGate(), verdicts);
				if (delegated !== undefined) return { kind: 'deny', reason: delegated };
				const reason = planModeBlock(exec);
				if (reason !== undefined) return { kind: 'deny', reason };
				return next();
			}

			return next();
		}, { global: true });

		// One post-execute: post-edit diagnostics run for active agents (main + subagent);
		// plan activity tracking remains main-agent only.
		host.on('tools/post-execute', async (exec, result, next) => {
			const decision = await next();
			if (exec.agent === undefined || !isActiveAgent(exec.agent)) return decision;
			if (!isSubagentAgent(exec.agent)) {
				notePlanActivity(host, state, exec, result);
			}
			if (decision?.kind !== 'block') {
				recordTodoReminderStep(exec, result);
				recordParallelToolStep(exec, result, hasRunCode(exec.agent));
			}
			return attachPostEditDiagnostics(exec, result, decision, () => liveWorkingDirectory);
		}, { global: true });

	});

	// The settings page's live half, mounted after the mode wiring so a failure
	// here can never cost the modes themselves. Strictly additive: no settings
	// service, no Config schema the harness can project, or a rejected namespace
	// leaves the plugin on the composed config it resolved above, with one warning.
	ctx.inject(['settings'], (sctx) => {
		enablement.setWriter(async (next) => {
			if (typeof sctx.settings?.update === 'function') {
				await sctx.settings.update(GATE_SETTINGS_NS, { enablement: next });
			}
		});
		// `ctx` (not `sctx`) is the owner: the namespace belongs to this plugin's
		// own fiber, so unloading the plugin removes it.
		void installGateSection(ctx, sctx.settings, gate, {
			// Older harnesses only: their settings section hands back a snapshot
			// getter that `settings` re-resolves on every commit. From 0.1.7 the
			// live reference read above is already current, so this never fires.
			setSource: (source) => {
				liveGate = () => {
					try {
						return { ...gate, ...(source() ?? {}) };
					} catch {
						return gate;
					}
				};
			},
			// Nothing to invalidate — `liveGate` reads the snapshot per call — so the
			// change is logged for the harness log's sake alone.
			onChange: () => {
				sctx.logger?.info?.('dsh-cursor-modes: gate settings updated');
			}
		}).then(
			(api) => sctx.logger?.info?.(`dsh-cursor-modes: gate settings registered via ${api}`),
			(error) => sctx.logger?.warn?.('dsh-cursor-modes: gate settings unavailable, using the composed config: %o', error)
		);
	});

	// Five of the eight routes: the Build buttons' bridge, the two switch bridges,
	// the loopback self-test and the vocabulary diagnostics.
	ctx.inject(['webServer', 'agents'], (sctx) => {
		try {
			sctx.effect(() => {
				const disposers = [
					...makeBuildRoutes(sctx.agents),
					...makeSwitchRoutes(sctx, state)
				].map((route) => sctx.webServer.register(route));
				return () => {
					for (const dispose of disposers) dispose();
				};
			}, 'dsh-cursor-modes: build + switch bridges');
		} catch (error) {
			sctx.logger?.warn?.('dsh-cursor-modes: build/switch bridges not registered: %o', error);
		}
	});

	// The other three: the card's bridge. It reads the same live values the judge
	// does, so the card and the gate can never disagree about what is in effect.
	ctx.inject(['webServer', 'settings'], (sctx) => {
		try {
			sctx.effect(() => {
				const disposers = [
					...makeGateRoutes(sctx.settings, {
						gate: () => liveGate(),
						verdicts,
						credential: () => credentialView(sctx.get('credentials'), liveGate().apiKeyRef)
					}),
					makeGateModelsRoute(() => sctx)
				].map((route) => sctx.webServer.register(route));
				return () => {
					for (const dispose of disposers) dispose();
				};
			}, 'dsh-cursor-modes: settings bridge');
		} catch (error) {
			sctx.logger?.warn?.('dsh-cursor-modes: settings bridge not registered: %o', error);
		}
	});

	// The memory panel's three read-only routes. They answer the settings section
	// ("会话记忆") and read exactly the files the memory tools read. A host with no
	// workspace registry is a host where the section is empty, not a broken plugin:
	// a failed registration logs and leaves plan/multitask untouched.
	ctx.inject(['webServer', 'workspaceRegistry'], (sctx) => {
		try {
			sctx.effect(() => {
				const titles = createTitleReader(sctx);
				const disposers = [
					...makeMemoryRoutes(sctx.workspaceRegistry, () => sctx, titles.titleOf, titles.prefetch),
					...makeEnablementRoutes(enablement, () => sctx.workspaceRegistry, () => sctx, titles.titleOf, titles.prefetch)
				].map((route) => sctx.webServer.register(route));
				return () => {
					for (const dispose of disposers) dispose();
				};
			}, 'dsh-cursor-modes: memory + enablement routes');
		} catch (error) {
			sctx.logger?.warn?.('dsh-cursor-modes: memory/enablement routes not registered: %o', error);
		}
	});

	// The merged subagent manager (formerly the dsh-subagent-manager package):
	// subagent_archive, list_running_agent, the model policy, rename_subagent and
	// the archived-child filter. (Its `todos` handover was deleted on 2026-11-29.)
	// Its log and stdout lines keep the `[subagent-manager]` prefix on purpose —
	// the upgrade notes search for it.
	applySubagentManager(ctx);
}

export default apply;
export { modeProjectionDefinition };