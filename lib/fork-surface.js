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
 * Every event is rewritten as a plain `append` with a fresh `seq` from 0: the
 * seed is a complete log, not a series of edits over one, so `surfaceOp` and
 * `sourceEventSeqs` are dropped. Deriving the message also bakes the logged
 * message projection (image offload) into the payload, so no `image/offload`
 * event has to travel with it.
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
 * Rewrite one surface node as a self-contained append event.
 *
 * @param event the logged event the node points at
 * @param message the message it derives to
 * @returns {{ event: object, delta: number }}
 */
function seedEntryOf(event, message) {
	const turn = event?.data?.turn
	const step = event?.data?.step
	const data = event.type === 'user/message'
		? message
		: {
			turn: Number.isSafeInteger(turn) ? turn : 0,
			step: Number.isSafeInteger(step) ? step : 0,
			...(event.type === 'assistant/message' ? { stream: [] } : {}),
			message
		}
	return {
		event: { type: event.type, seq: 0, time: event.time, data, surfaceOp: 'append' },
		delta: balanceOf(event.type, message)
	}
}

/**
 * The seed for a child of `session`: its current surface, tail-trimmed to a
 * balanced call/result state, renumbered from zero.
 *
 * @param session the parent Session
 * @returns the seed events; empty when nothing on the surface produces a message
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

	return entries.map((entry, index) => ({ ...entry.event, seq: index }))
}

/**
 * The provider. Same surface the upstream fork provider advertises - `capabilities`
 * and `inheritsParentContext` are what `dsh-tool-subagent` reads to build the
 * tool description and to validate the mount, and the name never enters either.
 */
export class ForkSurfaceProvider {
	capabilities = {
		agentOptions: true,
		agentPreset: false,
		outputSchema: true,
		depthLimit: true
	}

	inheritsParentContext = true

	constructor(name) {
		this.name = name
	}

	/**
	 * Seed the child from the parent's surface; an empty surface starts it fresh.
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
