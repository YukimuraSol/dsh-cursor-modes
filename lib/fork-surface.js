/**
 * `fork-surface`: the fork subagent provider whose seed is the parent's CURRENT
 * surface instead of its full log prefix.
 *
 * ## Why
 *
 * The shipped `fork` provider seeds a child with `completedTurnPrefix` - every
 * logged event up to and including the last `turn/end`. That is the LOG, and the
 * log keeps every event a compaction replaced. Measured on a real 8.2 MB session
 * (874d3167): the prefix is 9,734 events / 30.5 MB, while the surface the model
 * actually reads is 146 events / 0.72 MB. The child replays 30 MB to reach the
 * same 146 messages, and pays for it in load time, memory and a second copy on
 * disk (12 long sessions in a row exhausted a 500 MB heap).
 *
 * ## What a seed is here
 *
 * The surface (`session.surface.nodes`) is the ordered event seqs the model is
 * shown. Each node is reduced to the message it derives to:
 *
 * - `user/message` carries the message as its whole payload;
 * - `system/message`, `developer/message`, `assistant/message` and
 *   `tool/result` carry `{turn, step, message}`, and an assistant message also
 *   carries `stream: []` - the seed validator requires an array there, and the
 *   provider stream chunks are exactly what is not being copied.
 *
 * The seed is a COMPLETE, REPLAYABLE LOG, not a bag of messages (2026-11-30).
 * Every event is rewritten as a plain `append` with a fresh `seq` from 0, and
 * the message stream is wrapped in the skeleton a log needs to be loaded again:
 *
 *   turn/start {turn:1}
 *   step/start {turn:1, step:1}
 *   ...the surface messages, all renumbered to turn 1 / step 1...
 *   tool/call ...            one per advertised tool call, right after its
 *                            assistant message (see below)
 *   session/end-seed {inherited:true}
 *   step/end {turn:1, step:1}
 *   turn/end {turn:1, reason:{kind:'forked'}}
 *
 * Writing only the messages looked fine at creation (the constructor checks
 * event SHAPE) and failed on the next load, where the format's replay state
 * machine (`assertReleasedV4Relationships`) requires every message to sit in an
 * open turn AND step: "system/message does not match an open turn and step".
 * The upstream seed never had this problem because it copies the parent's log,
 * skeleton included.
 *
 * `tool/call` is not a surface event, so a copy of the surface never carries it -
 * yet a `tool/result` whose call was never started is only legal as a
 * TOOL_NOT_STARTED repair. Each assistant message therefore carries the
 * `tool/call` records for its `tool-call` blocks, copied verbatim (the validator
 * compares `arguments` by identity).
 *
 * Closing the turn matters: the child's own first `turn/start` must be the next
 * turn, and `turnBoundary.lastTurn` is projected from the log, so ending turn 1
 * here makes the child start at turn 2 by itself.
 *
 * Deriving the message also bakes the logged message projection (image offload)
 * into the payload, so no `image/offload` event has to travel with it.
 *
 * ## Why not the last completed turn
 *
 * The upstream boundary also drops the CURRENT turn - including a compaction
 * that happened inside it, and that compaction is what un-shadows the history it
 * replaced. Taking the surface keeps exactly what the model sees now, current
 * turn included: a mid-turn delegation inherits the steps this turn already
 * finished, which is the whole point of "carries the current understanding".
 *
 * ## The tail has to balance
 *
 * When `subagent_fork` runs, the parent's last assistant message is already on
 * the surface (the loop appends before it executes tools) and its tool result is
 * not. A seed ending there is a child that starts with a call nothing answered.
 * So entries are popped from the tail until calls and results balance again - one
 * entry in practice, the message carrying this very delegation. Called from
 * inside `run_code`, the entry popped is the OUTER `run_code` call: the nested
 * call is logged as `tool/ptc-dispatch`, which never reaches the surface.
 *
 * @module dsh-cursor-modes/fork-surface
 */

/** The provider name the derived presets point their fork row at. */
export const FORK_SURFACE = 'fork-surface'

/** Startup failure carrying the plugin's name, the same shape preset-derive uses. */
function fail(message) {
	return new Error('[dsh-cursor-modes] ' + message)
}

/**
 * How many unanswered tool calls one seed entry leaves behind: an assistant
 * message opens one per `tool-call` block, a tool result closes exactly one,
 * every other surface type is neutral.
 *
 * @param type the event type
 * @param message the message the event derives to
 * @returns the entry's balance delta
 */
function balanceOf(type, message) {
	if (type === 'tool/result') return -1
	if (type !== 'assistant/message') return 0
	const content = Array.isArray(message?.content) ? message.content : []
	let calls = 0
	for (const block of content) if (block?.type === 'tool-call') calls += 1
	return calls
}

/**
 * The `tool/call` records one assistant message owes the log: `arguments` is
 * copied verbatim because the validator compares it by identity against the
 * call the block advertised.
 *
 * @param message the derived assistant message
 * @returns {object[]} one `tool/call` payload per `tool-call` block, in order
 */
function toolCallsOf(message) {
	const content = Array.isArray(message?.content) ? message.content : []
	const calls = []
	for (const block of content) {
		if (block?.type !== 'tool-call') continue
		calls.push({ turn: 1, step: 1, callId: block.id, name: block.name, arguments: block.arguments })
	}
	return calls
}

/**
 * Rewrite one surface node as a self-contained append event, plus the
 * `tool/call` records that have to follow it.
 *
 * @param event the logged event the node points at
 * @param message the message it derives to
 * @returns {{ event: object, calls: object[], delta: number }}
 */
function seedEntryOf(event, message) {
	const data = event.type === 'user/message'
		? message
		: {
			turn: 1,
			step: 1,
			...(event.type === 'assistant/message' ? { stream: [] } : {}),
			message
		}
	return {
		event: { type: event.type, time: event.time, data },
		calls: event.type === 'assistant/message' ? toolCallsOf(message) : [],
		delta: balanceOf(event.type, message)
	}
}

/**
 * The seed for a child of `session`: its current surface, tail-trimmed to a
 * balanced call/result state, renumbered from zero.
 *
 * @param session the parent Session
 * @returns a replayable log from seq 0: skeleton, messages, closers; empty when nothing on the surface produces a message
 */
export function surfaceSeed(session) {
	const entries = []
	for (const seq of session.surface.nodes) {
		const event = session.eventAt(seq)
		if (event === undefined) continue
		const message = session.deriveEventMessage(event)
		if (message === undefined || message === null) continue
		entries.push(seedEntryOf(event, message))
	}

	let balance = 0
	for (const entry of entries) balance += entry.delta
	while (balance !== 0 && entries.length > 0) {
		const last = entries.pop()
		balance -= last.delta
	}
	// Nothing inherited: let the child start fresh rather than handing it an
	// empty turn it would then have to live after.
	if (entries.length === 0) return []

	const events = []
	const push = (type, data, time, surfaceOp) => {
		events.push({
			type,
			seq: events.length,
			time,
			...(surfaceOp === undefined ? {} : { surfaceOp }),
			data
		})
	}
	const opened = entries[0].event.time
	push('turn/start', { turn: 1 }, opened)
	push('step/start', { turn: 1, step: 1 }, opened)
	for (const entry of entries) {
		push(entry.event.type, entry.event.data, entry.event.time, 'append')
		for (const call of entry.calls) push('tool/call', call, entry.event.time)
	}
	const closed = entries[entries.length - 1].event.time
	push('session/end-seed', { inherited: true }, closed)
	push('step/end', { turn: 1, step: 1 }, closed)
	push('turn/end', { turn: 1, reason: { kind: 'forked' } }, closed)
	return events
}

/**
 * The provider. Same surface the upstream fork provider advertises - `capabilities`
 * and `inheritsParentContext` are what `dsh-tool-subagent` reads to build the
 * tool description and to validate the mount, and the name never enters either.
 *
 * DSH 0.3.0 removed `prepareContinuable()` and reads the parent's full log via
 * `parent.session.readEvents(0, forkAsOf)` right after checking
 * `currentProvider().inheritsParentContext`. Reading that getter arms a short
 * window so `attachForkSurfaceReader` can return `surfaceSeed(session)` for the
 * fork call without affecting any unrelated log reads.
 */
const FORK_ARM_WINDOW_MS = 10_000
const patchedSessions = new WeakSet()

export class ForkSurfaceProvider {
	capabilities = {
		agentOptions: true,
		agentPreset: false,
		outputSchema: true,
		depthLimit: true
	}

	continuable = true

	#armedUntil = 0

	constructor(name) {
		this.name = name
	}

	get inheritsParentContext() {
		this.#armedUntil = Date.now() + FORK_ARM_WINDOW_MS
		return true
	}

	/**
	 * Whether `inheritsParentContext` was recently read (i.e. `dsh-subagent` is
	 * in the middle of starting a fork against this provider).
	 *
	 * @param now current epoch ms (injectable for tests)
	 * @returns {boolean}
	 */
	isArmed(now = Date.now()) {
		return now <= this.#armedUntil
	}

	/**
	 * Pre-0.3.0 hook: seed the child from the parent's surface; an empty surface
	 * starts it fresh. Kept for backward compatibility and runtime self-checks.
	 *
	 * @param request the start request, carrying the parent agent
	 * @returns `{ seed }`, or `{}` when there is nothing to inherit
	 */
	prepareContinuable(request) {
		const seed = surfaceSeed(request.parent.session)
		return Promise.resolve(seed.length > 0 ? { seed } : {})
	}
}

/**
 * Idempotently wrap `session.readEvents` so DSH 0.3.0's `dsh-subagent` fork
 * path receives `surfaceSeed(session)` instead of the full historical log.
 *
 * @param session live parent `Session` instance
 * @param getProvider provider instance or getter returning the registered `ForkSurfaceProvider`
 * @returns {boolean} true if wrapped on this call, false if skipped or already wrapped
 */
export function attachForkSurfaceReader(session, getProvider) {
	if (session == null || typeof session.readEvents !== 'function') return false
	if (patchedSessions.has(session)) return false
	const originalReadEvents = session.readEvents.bind(session)
	const wrappedReadEvents = (fromSeq, toSeqExclusive) => {
		const provider = typeof getProvider === 'function' ? getProvider() : getProvider
		if (
			provider?.isArmed?.()
			&& (fromSeq === 0 || fromSeq === undefined)
			&& typeof toSeqExclusive === 'number'
		) {
			return Promise.resolve(surfaceSeed(session))
		}
		return originalReadEvents(fromSeq, toSeqExclusive)
	}
	try {
		session.readEvents = wrappedReadEvents
		patchedSessions.add(session)
		return true
	} catch {
		return false
	}
}

/**
 * Register the provider on `subagents`, then read it back.
 *
 * The read-back is the whole guard against the failure this design can actually
 * produce: presets that point `tool-subagent-fork` at a provider nobody supplies
 * mount no tool at all, silently. A provider that is registered is read back as
 * the same object it was registered as, so a mismatch throws here, at load, with
 * a name in the message.
 *
 * @param service the `subagents` service
 * @param name the provider name to register under
 * @returns the provider, and the effect disposer that unregisters it
 */
export function registerForkSurface(service, name = FORK_SURFACE) {
	const provider = new ForkSurfaceProvider(name)
	const dispose = service.registerProvider(provider)
	const registered = service.getProvider(name)
	if (registered !== provider) {
		throw fail(
			'registered subagent provider ' + name + ' could not be read back from the registry. '
			+ 'The derived presets point tool-subagent-fork at it, so a silent miss would mount '
			+ 'no subagent_fork tool at all.'
		)
	}
	return { provider, dispose }
}
