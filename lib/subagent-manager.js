/**
 * dsh-subagent-manager — everything a subagent needs after it exists.
 *
 * Four capabilities, one package (0.3.0; it was dsh-subagent-archive up to 0.2.1):
 *
 *   subagent_archive            scan / archive / list / restore (lib/archive.js)
 *   list_running_agent          the identity-only view of a live tree (lib/list-running-agent.js)
 *   check/switch_subagent_model_state   the durable auto / fixed model policy (lib/model-policy.js)
 *   rename_subagent             a durable display name and description, plus the catalog
 *                               wire-view patch that makes both visible (lib/names.js,
 *                               lib/runtime-patch.js, lib/rename.js)
 *   archived children out of list_agents   the wrap in lib/hide-archived.js
 *
 * 2026-11-29: it no longer owns a subagent `todos` handover. lib/subagent-todos.js
 * (the patch that added a `todos` parameter to the official `subagent` tool) is
 * DELETED — the official tool never had that parameter, the patch depended on
 * landing on the live tool definition at exactly the right `tools/change`, and on
 * 3080 a built checklist simply never appeared. The checklist is now handed over in
 * the prompt (Build in Multi's tail + the multitask rules + the mode marker), so
 * nothing here has to reach into another tool's schema.
 *
 * ## Why the name carries "subagent"
 *
 *
 * The tool name is in the model's tool list every turn; the description may
 * never be read. A tool called `session_archive` invites "archive this
 * conversation", which is exactly the call that must never happen: the root
 * sessions are 154 directories and ~900 MB the operator never asked us to move.
 * `subagent_archive` leaves no other reading, and no `includeRootSessions`
 * switch exists to turn it into one. Convention over validation: there is no
 * capability, so there is no misuse.
 *
 * ## Why one tool instead of four
 *
 * Every tool definition costs context on every turn. The four actions share one
 * parameter set and one set of safety predicates, so they share one schema.
 *
 * ## What it refuses to do
 *
 *   · touch a root session (`session-*`) — refusal ① in `guards.js`
 *   · touch a session loaded in this process, or the calling session itself
 *   · touch a log written in the last five minutes, or one whose header cannot
 *     be read (skipped and reported, never guessed)
 *   · touch index.db — the derived index self-heals: once a session directory is
 *     gone, `_reconcile()` deletes its rows (dsh-session-query-sqlite
 *     lib/index.js:646-700 → `_deleteSession` :760), so nothing here writes SQL
 *   · run on its own — no timer, no background pass
 *
 * ## What it never rewrites: the parent session's durable log
 *
 * Archiving a child directory does not remove the fact that it ran. The subagent
 * cards a parent conversation shows are a projection of the PARENT's own durable
 * log ("Parent-owned durable subagent catalog events", dsh-subagent
 * lib/types/catalog.js; the UI reads them through
 * query.observeSession(parentId) → parent.projections.subagentCatalog). Rewriting
 * the parent's log to make a card go away would mean mutating another session's
 * data, possibly while it is running, and would collide with its projection.
 * This plugin never writes any other session's log.
 *
 * ## The archive mark goes through the official API, never through the file
 *
 * The supported way to make a session disappear is the workspace registry's
 * archive set, and dsh-archive-manager already owns writing it. So this plugin
 * does not write it either: it calls `workspaceRegistry.archiveSession(id)` when
 * it packs a session and `workspaceRegistry.unarchiveSession(id)` when it puts
 * one back (dsh-workspace lib/index.js:526-568), so the registry emits its normal
 * follow feed and every list — UI and tools — drops the session. It never edits
 * workspace.json and never spells the field name: one writer, one state.
 *
 * Mark and move are one operation. The mark is written while the directory still
 * exists (the registry checks existence, and a deleted directory is missing from
 * its fallback persistence listing); if the directory cannot be removed the mark
 * is rolled back. Restore is the mirror: verified bytes first, then the mark is
 * cleared, and a mark that cannot be cleared removes the unpacked copy.
 *
 * ## Scope is not a parameter
 *
 * `scan` and `archive` count only the calling session's descendants (see
 * `lib/scan.js`). The test instance holds 1622 subagent sessions; that number
 * is exactly the wrong thing to put in front of a model, because the next
 * question would be "should I archive those too?". No scope switch exists.
 *
 * ## dryRun defaults to true
 *
 * Deliberately inverted: one wrong call is a 1.6 GB move, so doing nothing is the
 * default and moving has to be said out loud (`dryRun: false`).
 *
 * @module dsh-subagent-archive
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { scan } from './scan.js';
import { archive, listArchived, restore } from './archive.js';
import { registerListRunningAgent } from './list-running-agent.js';
import { registerModelPolicy } from './model-policy.js';
import { registerListModels } from './models.js';
import { archivedIdSet, filterListAgentsValue, mountArchivedFilter, wrapListDescendants } from './hide-archived.js';
import { createNamePatches } from './runtime-patch.js';
import { registerRename } from './rename.js';

/** Live session ids, from the in-memory agent registry (never a catalog walk). */
function liveSessionIds(host) {
	const ids = new Set();
	try {
		const agents = host.get?.('agents');
		for (const agent of agents?.list?.() ?? []) {
			if (typeof agent?.id === 'string') ids.add(agent.id);
		}
	} catch {
		/* a host with no agent registry refuses nothing here; the live-session
		   refusal still applies on the next call that has one */
	}
	return ids;
}

/**
 * Register `subagent_archive`.
 * @param host - the inject-group host: `tools`, and `sessionPersistence` /
 *   `agents` read per call so a host missing either still mounts the tool.
 */
export function registerSubagentArchive(host) {
	host.tools.register(defineTool({
		name: 'subagent_archive',
		description: 'Archive finished SUBAGENT sessions (never root sessions) into one tar per session, or put them back. '
			+ 'Scope is always exactly the sessions THIS calling session delegated (its own descendants, at any depth) — never the workspace, never another session\'s children, and there is no switch to widen it. '
			+ 'action:"scan" counts them with bytes and a per-day grouping and changes nothing. '
			+ 'action:"archive" moves eligible ones into <DSH_HOME>/sessions-archive/<yyyy-MM>/<workspace>/<id>.tar, records id/bytes/sha256/paths in manifest.json, and frees the disk. dryRun defaults to TRUE: it only reports what would move; pass dryRun:false to actually move. It packs with the system tar, verifies the package, and deletes the original directory only after that; a failure leaves the original in place and is reported in failed[]. '
			+ 'action:"list" reads the manifest (id/bytes/archivedAt/workspace). action:"restore" unpacks named ids back to their original path, checks sha256 first, clears the archive mark, removes the manifest record together with the package, and notes that the kernel sees them again only after a restart or the next index scan. '
			+ 'It refuses any session whose directory starts with "session-", any session loaded in this process, the calling session itself, and any log written in the last 5 minutes; a session whose header cannot be read is skipped and reported, never guessed. '
			+ 'Both halves are one operation: archive also marks the session archived through the host\'s workspace registry (archiveSession), so its subagent card disappears from the parent conversation and it is gone from the session lists; restore clears that mark again (unarchiveSession). A host without that registry is refused. If either half fails it is reported in failed[] and the other half is rolled back. '
			+ 'It never edits workspace configuration files and never writes the session index.',
		parameters: {
			action: {
				type: 'string',
				required: true,
				enum: ['scan', 'archive', 'list', 'restore'],
				description: 'scan counts without moving anything; archive moves and packs; list reads the archive manifest; restore unpacks back to the original path.'
			},
			olderThanDays: {
				type: 'number',
				description: 'archive only: only sessions whose log was last written more than N days ago.'
			},
			keepLatest: {
				type: 'number',
				description: 'archive only: leave the most recent N sessions in place, as a second safety net.'
			},
			ids: {
				type: 'array',
				items: { type: 'string' },
				description: 'Explicit session ids. archive: restrict the move to these (an id outside the caller\'s subtree is reported and refused). restore: the ids to put back.'
			},
			dryRun: {
				type: 'boolean',
				description: 'Defaults to true: report what would happen and change nothing. Pass false to actually move files.'
			}
		},
		output: {
			// The result is a report, not a typed contract the model must match:
			// one open object keeps the four actions free to return different shapes.
			schema: { type: 'object', additionalProperties: true },
			render: (args, value) => [{ type: 'text', text: renderAction(args, value) }]
		},
		execute: async (args, exec) => {
			const context = {
				persistence: host.get?.('sessionPersistence'),
				// The official archive-set writer (service key `workspaceRegistry`).
				// Read per call for the same reason as the others: a host that
				// mounts tools before the registry still gets the tool, and the
				// registry presence is checked inside archive/restore, never here.
				registry: host.get?.('workspaceRegistry'),
				callerId: exec.agent?.session?.id ?? exec.agent?.id,
				liveIds: liveSessionIds(host)
			};
			switch (args.action) {
				case 'scan':
					return scan(context);
				case 'archive':
					return archive({
						...context,
						olderThanDays: args.olderThanDays,
						keepLatest: args.keepLatest,
						ids: args.ids,
						// Default true, deliberately: doing nothing must be the safe default.
						dryRun: args.dryRun !== false
					});
				case 'list':
					return listArchived();
				case 'restore':
					return restore({ ids: args.ids, registry: context.registry });
				default:
					return { error: 'unknown action: ' + String(args.action) + '; expected scan, archive, list or restore' };
			}
		}
	}));
}

/** One line per fact; the object itself stays the returned value. */
function renderAction(args, value) {
	if (value?.error !== undefined) return String(value.error);
	const lines = [];
	if (Array.isArray(value.entries) && value.count !== undefined) {
		lines.push('archived sessions: ' + value.count);
		for (const entry of value.entries) {
			lines.push('  ' + entry.id + '  ' + mbText(entry.bytes) + ' MB  ' + entry.archivedAt + '  ' + entry.workspace);
		}
		return lines.join('\n');
	}
	if (Array.isArray(value.restored) && Array.isArray(value.failed)) {
		lines.push('restored: ' + value.restored.length + ', failed: ' + value.failed.length);
		for (const item of value.restored) {
			lines.push('  ok  ' + item.id + '  ' + mbText(item.bytes) + ' MB  → ' + item.path
				+ (item.mark === undefined ? '' : '  (archive mark cleared: listed again)'));
		}
		for (const item of value.failed) lines.push('  FAIL  ' + item.id + '  ' + item.reason);
		if (typeof value.note === 'string') lines.push('note: ' + value.note);
		return lines.join('\n');
	}
	if (value.byDay !== undefined) return renderScan(value);
	lines.push('dryRun: ' + value.dryRun);
	lines.push('considered: ' + value.considered + ', skipped: ' + value.skipped.length + ', archived: ' + value.archived.length + ', failed: ' + value.failed.length);
	if (Array.isArray(value.wouldArchive)) {
		lines.push('would archive: ' + value.candidateCount + ' (' + value.wouldFreeMB + ' MB)');
		for (const item of value.wouldArchive.slice(0, 20)) lines.push('  would move  ' + item.id + '  ' + item.wouldFreeMB + ' MB');
		if (value.wouldArchive.length > 20) lines.push('  … ' + (value.wouldArchive.length - 20) + ' more');
	}
	for (const item of value.archived ?? []) {
		lines.push('  archived  ' + item.id + '  ' + mbText(item.bytes) + ' MB  → ' + item.target
			+ (item.mark === undefined ? '' : '  (marked archived: hidden from lists)'));
	}
	for (const item of value.failed ?? []) lines.push('  FAIL  ' + item.id + '  ' + item.reason);
	for (const item of (value.skipped ?? []).slice(0, 20)) lines.push('  skipped  ' + item.id + '  ' + item.reason);
	if ((value.skipped ?? []).length > 20) lines.push('  … ' + (value.skipped.length - 20) + ' more skipped');
	if (typeof value.note === 'string') lines.push('note: ' + value.note);
	return lines.join('\n');
}

/** Scan rendering: unchanged from the first phase. */
function renderScan(value) {
	const lines = [
		'caller session: ' + value.caller,
		'my descendant subagent sessions: ' + value.subagentSessions + ' (' + value.totalMB + ' MB)',
		'unreadable (skipped, never guessed): ' + value.unreadable.length,
		'refused: ' + value.refused.length
	];
	if (typeof value.note === 'string') lines.push('note: ' + value.note);
	for (const day of value.byDay) lines.push('  ' + day.day + '  ' + day.sessions + ' sessions  ' + day.mb + ' MB');
	return lines.join('\n');
}

function mbText(bytes) {
	return String(Math.round((bytes / 1048576) * 10) / 10);
}

/**
 * Function-plugin entry. Two inject groups on purpose: the archive tool needs only
 * tools, and it must mount even on a host whose projection service is absent, so
 * the group that needs sessionProjections is kept separate.
 */
export function apply(ctx) {
	ctx.inject(['tools'], (host) => {
		registerSubagentArchive(host);
	});

	// The catalog tool needs the llm service by definition (it has nothing else to
	// report), so its own group: a host without llm must not cost the other tools.
	ctx.inject(['tools', 'llm'], (host) => {
		registerListModels(host);
	});

	ctx.inject(['tools', 'sessionProjections'], (host) => {
		// The model-facing view of a live tree, moved here from dsh-cursor-modes.
		registerListRunningAgent(host);

		// auto / fixed, applied at agent/created, at the child's own pre-step and
		// after a send_message wake. A registration failure must not cost the other
		// tools, so it is reported, not thrown.
		registerModelPolicy(host).catch((error) => {
			ctx.logger?.warn?.('dsh-subagent-manager: model policy tools did not mount: ' + String(error));
		});

		// Archived children must not be listed. Two layers, and BOTH are always on:
		//   · the service wrap - the seam every caller shares, but the subagents
		//     service is not necessarily up when this plugin mounts (measured on
		//     4000: host.get('subagents') was undefined at mount, so the wrap is
		//     retried on every tools/change until it lands);
		//   · a post-execute filter on list_agents results - correct on its own, so
		//     the window between mount and the service coming up is covered too.
		// Filtering twice is idempotent: the second pass finds nothing to drop.
		// One entry per service OBJECT we wrapped. A WeakSet, not a flag: on a host
		// where every agent carries its own service instance, one wrap per instance is
		// the correct answer and this is what keeps it from stacking.
		const wrappedServices = new WeakSet();
		const restores = [];
		let installs = 0;
		let refusals = 0;
		let refusalReported = false;
		let nextServiceId = 0;
		const serviceIds = new WeakMap();
		const serviceTag = (service) => {
			const known = serviceIds.get(service);
			if (known !== undefined) return known;
			const tag = 'svc' + (nextServiceId += 1) + ':' + String(service?.constructor?.name ?? 'Object');
			serviceIds.set(service, tag);
			return tag;
		};
		/**
		 * Wrap one service object, idempotently, and say so on stdout.
		 *
		 * The stdout line is not decoration: ctx.logger.info never reaches
		 * web-start.log, and "the assignment took" is exactly the fact that has to be
		 * observed rather than inferred. It carries the service identity and the
		 * running install count, so a second install reads as a second object (or as a
		 * bug) rather than as silence.
		 */
		const wrapOn = (service) => {
			if (service === undefined || service === null || wrappedServices.has(service)) return;
			const attempt = wrapListDescendants(service, host, ctx.logger);
			if (attempt.installed !== true) {
				refusals += 1;
				if (!refusalReported) {
					refusalReported = true;
					console.log('[subagent-manager] wrap REFUSED on ' + serviceTag(service) + ': ' + String(attempt.reason)
						+ ' (further refusals are counted silently; the list_agents result filter is what works on this host)');
				}
				return;
			}
			wrappedServices.add(service);
			restores.push(attempt.restore);
			installs += 1;
			console.log('[subagent-manager] wrap installed #' + installs + ' on ' + serviceTag(service)
				+ ' (services wrapped so far: ' + installs + ', same Object identity reused: ' + (installs === 1) + ')');
		};
		// Unload: put every original back and forget the set, so a reload starts clean
		// instead of stacking a second wrap on the same object.
		ctx.effect?.(() => () => {
			for (const restore of restores.splice(0)) restore();
			wrappedServices.clear();
			installs = 0;
		});

		// Renamed children. The name and description live in this plugin's own table
		// (lib/names.js); L3 (the subagentCatalog wire view) is the one seam every
		// reader takes them from, and it goes away with the plugin (restoreAll below).
		// ensure() is retried by every entry point below: the catalog registration
		// appears LATER than this plugin does. There is no L1: list_agents reads the
		// same wire view, so rewriting its value would do nothing.
		const namePatches = createNamePatches({ host, log: ctx.logger });
		const ensureNames = (agent) => namePatches.ensure(agent);
		ctx.effect?.(() => () => namePatches.restoreAll());
		ensureNames();

		// rename_subagent itself. Registration failure must not cost the other tools.
		registerRename(host).catch((error) => {
			ctx.logger?.warn?.('dsh-subagent-manager: rename_subagent did not mount: ' + String(error));
		});

		// Where the service is reachable from this plugin's own scope, wrap at once.
		// On 4000 it is not (dsh-subagent is mounted inside an agent preset; measured
		// 2026-11-23: "no subagents service on this host"), so the agent's own context
		// is the route. pre-step rather than agent/created, because agent/created only
		// fires when somebody DELEGATES, while list_agents is called any time - the
		// first session that never delegated would otherwise hit an unwrapped service.
		wrapOn(host.get?.('subagents'));
		host.on('tools/change', () => {
			wrapOn(host.get?.('subagents'));
			ensureNames();
		}, { global: true });
		host.on('agent/pre-step', (payload, next) => {
			try { wrapOn(payload?.agent?.ctx?.get?.('subagents')); } catch { /* not reachable from this agent either */ }
			// A step is the earliest moment the preset-scoped services are reachable.
			ensureNames(payload?.agent);
			return next();
		}, { global: true });

		host.on('tools/post-execute', async (exec, result, next) => {
			const decision = await next();
			// Every tool call is a chance to finish an install that was not reachable
			// earlier; after a rename this is what makes the next read see it.
			ensureNames(exec?.agent);
			if (exec?.name !== 'list_agents' || result?.isError === true) return decision;
			// The caller's context can see the preset-scoped service; wrapping here makes
			// every later call filter at the source, and the result filter below covers
			// this very call.
			try { wrapOn(exec.agent?.ctx?.get?.('subagents')); } catch { /* not reachable here either */ }
			// Only a plain accept with no replacement already in it is ours to touch.
			if (decision?.kind !== 'accept' || decision.value !== undefined || decision.content !== undefined) return decision;
			// The archive filter is the only value rewrite left here: names and labels
			// already reach list_agents through L3 (it reads the same wire view).
			const { ids } = archivedIdSet(host);
			const filtered = filterListAgentsValue(result.value, ids);
			if (filtered === result.value) return decision;
			return { ...decision, value: filtered };
		}, { global: true });

	});
}
