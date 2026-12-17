import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	getAgentDir,
	type CompactionEntry,
	type ExtensionAPI,
	type ExtensionContext,
	type FileOperations,
	type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";

// Two thirds by default: background preparation starts at 75% of the
// threshold (49.5%), or earlier once one safe turn of history sits above
// keepRecentTokens (prepareFloorTokens), whichever comes first.
const DEFAULT_THRESHOLD = 66;
// Leave a quarter of the configured budget for work during summarization.
const PREPARE_FRACTION = 0.75;
/**
 * Legal threshold window: [MIN_THRESHOLD, MAX_THRESHOLD). The lower bound keeps
 * preflight meaningful: Pi's compaction keeps ~`keepRecentTokens` (20000 by
 * default) and summarizes only what exceeds it, so very low thresholds just
 * loop "Nothing to compact" soft failures and burn a summarization round trip
 * per prompt. The upper bound excludes 99: compaction itself needs headroom,
 * so a 99% trigger is already too late to be useful.
 */
const MIN_THRESHOLD = 30;
const MAX_THRESHOLD = 99;
const STATUS_KEY = "pi-auto-compact";
const INDICATOR_KEY = "pi-silent-compact";
const CONFIG_FILE = join(getAgentDir(), "pi-auto-compact.json");
/** Pi's own settings file. Alignment writes one compaction budget per model into it. */
const SETTINGS_FILE = join(getAgentDir(), "settings.json");
/** Compaction errors meaning "the context is already as small as it can get" — safe to send the prompt anyway. */
const SOFT_COMPACT_ERRORS = ["Nothing to compact", "Already compacted"];

interface PluginConfig {
	/** Compact before sending a prompt once the projected context reaches this percent. */
	threshold: number;
	/** Also aim Pi's own compaction threshold (the mid-run check between tool batches) at `threshold`. */
	alignPiThreshold: boolean;
	/** reserveTokens this extension wrote, keyed by `provider/model`, so `align off` can undo exactly those. */
	alignedReserveTokens: Record<string, number>;
}

function defaultConfig(): PluginConfig {
	return {
		threshold: DEFAULT_THRESHOLD,
		alignPiThreshold: false,
		alignedReserveTokens: {},
	};
}

function parseConfig(raw: unknown, fallback: PluginConfig): PluginConfig {
	const source = (raw ?? {}) as Partial<PluginConfig>;
	const { threshold, alignedReserveTokens } = source;
	return {
		threshold:
			typeof threshold === "number" &&
			Number.isFinite(threshold) &&
			threshold >= MIN_THRESHOLD &&
			threshold < MAX_THRESHOLD
				? threshold
				: fallback.threshold,
		alignPiThreshold:
			typeof source.alignPiThreshold === "boolean"
				? source.alignPiThreshold
				: fallback.alignPiThreshold,
		alignedReserveTokens:
			alignedReserveTokens &&
			typeof alignedReserveTokens === "object" &&
			!Array.isArray(alignedReserveTokens)
				? { ...alignedReserveTokens }
				: fallback.alignedReserveTokens,
	};
}

/** Read the config from disk, keeping the last-known values when missing/invalid (hot reload). */
function loadConfig(fallback: PluginConfig): PluginConfig {
	try {
		return parseConfig(JSON.parse(readFileSync(CONFIG_FILE, "utf8")), fallback);
	} catch {
		// Use the fallback when no valid config exists.
		return fallback;
	}
}

/**
 * Read-modify-write a JSON object file through a temp file and a rename, so a
 * crash can never leave it half-written. Keys this extension does not know
 * about survive. Callers skip the call when nothing has to change.
 */
function updateJsonFile(
	file: string,
	update: (current: Record<string, unknown>) => Record<string, unknown>,
): void {
	mkdirSync(dirname(file), { recursive: true });
	let current: Record<string, unknown> = {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw))
			current = raw as Record<string, unknown>;
	} catch {
		// Start from an empty object when the file is missing or corrupt.
	}
	const tempFile = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(
		tempFile,
		`${JSON.stringify(update(current), null, 2)}\n`,
		"utf8",
	);
	try {
		renameSync(tempFile, file);
	} catch (error) {
		try {
			rmSync(tempFile, { force: true });
		} catch {
			// Best-effort cleanup; the rename error matters more.
		}
		throw error;
	}
}

function writeConfig(patch: Partial<PluginConfig>): void {
	updateJsonFile(CONFIG_FILE, (current) => ({ ...current, ...patch }));
}

type StatusKind = "info" | "warning" | "error";

function setStatus(
	ctx: ExtensionContext,
	text: string | undefined,
	kind: StatusKind = "info",
): void {
	if (!ctx.hasUI) return;
	try {
		if (text === undefined) ctx.ui.setStatus(STATUS_KEY, undefined);
		else
			ctx.ui.setStatus(
				STATUS_KEY,
				kind === "info" ? text : ctx.ui.theme.fg(kind, text),
			);
	} catch {
		// The ctx may be stale after a session switch/reload; never break the prompt flow over status updates.
	}
}

/** Context usage worth acting on, or undefined when tokens are unknown (e.g. right after compaction). */
function getValidUsage(
	ctx: ExtensionContext,
): { tokens: number; contextWindow: number } | undefined {
	const usage = ctx.getContextUsage();
	if (!usage || usage.tokens == null || usage.contextWindow <= 0)
		return undefined;
	return { tokens: usage.tokens, contextWindow: usage.contextWindow };
}

/** Fire-and-forget notify that survives a stale ctx. */
function notifySafe(
	ctx: ExtensionContext,
	text: string,
	kind: StatusKind,
): void {
	try {
		ctx.ui.notify(text, kind);
	} catch {
		// Ignore UI failures.
	}
}

function isSoftCompactionError(error: Error): boolean {
	return SOFT_COMPACT_ERRORS.some((message) => error.message.includes(message));
}

/** Pi's effective compaction settings, typed from the API so it tracks pi's own types. */
type PiCompaction = ReturnType<ExtensionAPI["getSettings"]>["compaction"];
type CompactionPreparation = Parameters<typeof compact>[0];
type CompactSettings = CompactionPreparation["settings"];
type CompactRetryPolicy = NonNullable<Parameters<typeof compact>[9]>;
type BoundaryMessage = ProjectedSessionEntry["messages"][number];
type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
type CompletionItems = NonNullable<
	Awaited<ReturnType<NonNullable<CommandOptions["getArgumentCompletions"]>>>
>;

const COMMAND_COMPLETIONS: CompletionItems = [
	{
		value: "align on",
		label: "align on",
		description: "Sync Pi's own settings.json threshold to this value",
	},
	{
		value: "align off",
		label: "align off",
		description: "Remove reserveTokens overrides written by this extension",
	},
	{
		value: "reset",
		label: "reset",
		description: `Reset threshold to default (${DEFAULT_THRESHOLD}%) and clear alignment`,
	},
];

function readPiCompaction(pi: ExtensionAPI): PiCompaction {
	try {
		return pi.getSettings().compaction;
	} catch {
		// getSettings() throws until the extension runtime finishes initializing.
		return undefined;
	}
}

function readPiRetryPolicy(pi: ExtensionAPI): CompactRetryPolicy | undefined {
	try {
		const retry = pi.getSettings().retry;
		if (!retry) return undefined;
		return {
			enabled: retry.enabled ?? true,
			maxRetries: retry.maxRetries ?? 3,
			baseDelayMs: retry.baseDelayMs ?? 2000,
			...(retry.maxAgentDelayMs !== undefined
				? { maxAgentDelayMs: retry.maxAgentDelayMs }
				: {}),
		};
	} catch {
		return undefined;
	}
}

/** Pi resolves the reserve per model override, then the global value, then its built-in default. */
function piReserveTokens(compaction: PiCompaction, key: string): number {
	return (
		compaction?.modelOverrides?.[key]?.reserveTokens ??
		compaction?.reserveTokens ??
		DEFAULT_COMPACTION_SETTINGS.reserveTokens
	);
}

function nonNegativeSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

/** Resolve Pi's keepRecentTokens with the same override fallback rules Pi uses. */
function piKeepRecentTokens(compaction: PiCompaction, key: string): number {
	return (
		nonNegativeSafeInt(compaction?.modelOverrides?.[key]?.keepRecentTokens) ??
		nonNegativeSafeInt(compaction?.keepRecentTokens) ??
		DEFAULT_COMPACTION_SETTINGS.keepRecentTokens
	);
}

/** Percent of the context window at which Pi's own threshold checks start compacting. */
function piTriggerPercent(
	compaction: PiCompaction,
	key: string,
	contextWindow: number,
): number {
	return (
		((contextWindow - piReserveTokens(compaction, key)) / contextWindow) * 100
	);
}

function isTurnStartMessage(message: BoundaryMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		default:
			return false;
	}
}

function isCutPointMessage(message: BoundaryMessage): boolean {
	return message.role === "assistant" || isTurnStartMessage(message);
}

function extractCompactionMessages(entry: ProjectedSessionEntry): BoundaryMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages belong to prompt state, not summarized conversation turns.
	return entry.messages.filter((message) => message.role !== "system");
}

function recordFileOp(
	toolName: string,
	args: unknown,
	fileOps: FileOperations,
): void {
	if (typeof args !== "object" || args === null) return;
	const path = (args as { path?: unknown }).path;
	if (typeof path !== "string" || path.length === 0) return;
	switch (toolName) {
		case "read":
			fileOps.read.add(path);
			break;
		case "write":
			fileOps.written.add(path);
			break;
		case "edit":
			fileOps.edited.add(path);
			break;
	}
}

function extractFileOpsFromMessage(
	message: BoundaryMessage,
	fileOps: FileOperations,
): void {
	if (message.role === "toolResult") {
		for (const call of message.nestedCalls?.calls ?? []) {
			recordFileOp(call.name, call.arguments, fileOps);
		}
		return;
	}
	if (message.role !== "assistant" || !Array.isArray(message.content)) return;
	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if (block.type !== "toolCall") continue;
		recordFileOp(block.name, block.arguments, fileOps);
	}
}

function collectFileOperations(
	messages: readonly BoundaryMessage[],
	prevCompaction: CompactionEntry | undefined,
): FileOperations {
	const fileOps: FileOperations = {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
	if (prevCompaction?.details && typeof prevCompaction.details === "object") {
		const details = prevCompaction.details as {
			readFiles?: unknown;
			modifiedFiles?: unknown;
		};
		if (Array.isArray(details.readFiles)) {
			for (const file of details.readFiles) {
				if (typeof file === "string") fileOps.read.add(file);
			}
		}
		if (Array.isArray(details.modifiedFiles)) {
			for (const file of details.modifiedFiles) {
				if (typeof file === "string") fileOps.edited.add(file);
			}
		}
	}
	for (const message of messages) {
		extractFileOpsFromMessage(message, fileOps);
	}
	return fileOps;
}

/**
 * Prepare a compaction cut point directly from a `turn_end` boundary's projected
 * entries, mirroring Pi's own `prepareCompaction` cut rules without cutting at
 * tool results or picking ephemeral preview entries from earlier drafts.
 */
function prepareBoundaryCompaction(
	projectedEntries: readonly ProjectedSessionEntry[],
	settings: CompactSettings,
	tokensBefore: number,
	isPersistedEntry?: (id: string) => boolean,
): CompactionPreparation | undefined {
	if (
		projectedEntries.length > 0 &&
		projectedEntries[projectedEntries.length - 1]!.sourceEntry.type === "compaction"
	) {
		return undefined;
	}
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	const prevCompaction =
		prevCompactionIndex >= 0
			? (projectedEntries[prevCompactionIndex]!.sourceEntry as CompactionEntry)
			: undefined;
	const previousSummary = prevCompaction?.summary;
	const boundaryStart = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
	const boundaryEnd = projectedEntries.length;

	const cutPoints: number[] = [];
	for (let i = boundaryStart; i < boundaryEnd; i++) {
		const entry = projectedEntries[i]!;
		if (
			entry.sourceEntry.type !== "compaction" &&
			(!isPersistedEntry || isPersistedEntry(entry.sourceEntry.id)) &&
			entry.messages.some(isCutPointMessage)
		) {
			cutPoints.push(i);
		}
	}
	if (cutPoints.length === 0) return undefined;

	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]!;
	for (let i = boundaryEnd - 1; i >= boundaryStart; i--) {
		const messageTokens = projectedEntries[i]!.messages.reduce(
			(sum, message) => sum + estimateTokens(message),
			0,
		);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= settings.keepRecentTokens) {
			cutIndex =
				cutPoints.find((candidate) => candidate >= i) ??
				cutPoints[cutPoints.length - 1]!;
			break;
		}
	}

	// Include preceding context-invisible persisted metadata entries inside the kept slice.
	while (cutIndex > boundaryStart) {
		const previous = projectedEntries[cutIndex - 1]!;
		if (
			previous.sourceEntry.type === "compaction" ||
			previous.messages.length > 0 ||
			(isPersistedEntry && !isPersistedEntry(previous.sourceEntry.id))
		) {
			break;
		}
		cutIndex--;
	}

	const cutEntry = projectedEntries[cutIndex]!;
	const startsTurn =
		cutEntry.sourceEntry.type !== "compaction" &&
		cutEntry.messages.some(isTurnStartMessage);
	let turnStartIndex = -1;
	if (!startsTurn) {
		for (let i = cutIndex; i >= boundaryStart; i--) {
			const entry = projectedEntries[i]!;
			if (
				entry.sourceEntry.type !== "compaction" &&
				entry.messages.some(isTurnStartMessage)
			) {
				turnStartIndex = i;
				break;
			}
		}
	}
	const isSplitTurn = !startsTurn && turnStartIndex !== -1;

	const firstKeptEntryId = cutEntry.sourceEntry.id;
	if (!firstKeptEntryId) return undefined;

	const historyEnd = isSplitTurn ? turnStartIndex : cutIndex;
	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(extractCompactionMessages);
	const turnPrefixMessages = isSplitTurn
		? projectedEntries
				.slice(turnStartIndex, cutIndex)
				.flatMap(extractCompactionMessages)
		: [];
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
		return undefined;
	}

	const fileOps = collectFileOperations(
		[...messagesToSummarize, ...turnPrefixMessages],
		prevCompaction,
	);
	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
}

export default function (pi: ExtensionAPI) {
	/** Current config; re-read from disk before each prompt and turn (hot reload). */
	let config = loadConfig(defaultConfig());
	/** Last status written, so repeated identical updates stay out of the UI. */
	let lastStatus: string | undefined;
	/** Bumped on session start/shutdown so async callbacks can detect a replaced session. */
	let sessionGeneration = 0;
	/** Shared in-flight preflight compaction; resolves to the failure (or null) once the compaction attempt settles. */
	let inFlight: Promise<Error | null> | null = null;
	let inputTokens = 0;

	/** setStatus that skips no-op writes; tool calls repeat the same pressure line many times per run. */
	const setStatusOnce = (
		ctx: ExtensionContext,
		text: string | undefined,
		kind: StatusKind = "info",
	): void => {
		const next = text === undefined ? undefined : `${kind}:${text}`;
		if (next === lastStatus) return;
		lastStatus = next;
		setStatus(ctx, text, kind);
	};

	const modelKey = (model: ExtensionContext["model"]): string | undefined =>
		model ? `${model.provider}/${model.id}` : undefined;

	const setIndicator = (
		ctx: ExtensionContext,
		state: "warning" | "success" | "error" | undefined,
	): void => {
		if (!ctx.hasUI) return;
		try {
			ctx.ui.setStatus(INDICATOR_KEY, state ? ctx.ui.theme.fg(state, "●") : undefined);
		} catch {
			// Status updates must not interrupt the agent or a session switch.
		}
	};

	// Do not defer past Pi's reserve or the model's maximum output allowance.
	// Usage includes the latest provider count and estimated trailing tool results.
	function hasSafeHeadroom(ctx: ExtensionContext, usage: { tokens: number; contextWindow: number }, extraTokens = 0) {
		const model = ctx.model;
		if (!model || model.contextWindow !== usage.contextWindow) return false;
		const reserve = Math.max(
			piReserveTokens(readPiCompaction(pi), modelKey(model)!),
			model.maxTokens ?? 0,
		);
		return usage.tokens + extraTokens < usage.contextWindow - reserve;
	}

	// Context size at the first turn_end that sees the latest applied
	// compaction entry. The absolute preparation floor counts new history
	// from here, so a large kept slice alone never retriggers preparation.
	let compactedBaselineTokens = 0;
	let compactedBaselineEntryId: string | undefined;

	function resetPrepareBaseline() {
		compactedBaselineTokens = 0;
		compactedBaselineEntryId = undefined;
	}

	// Absolute floor for background preparation: worthwhile once the history
	// above what Pi keeps verbatim is at least one safe turn (the same reserve /
	// output allowance hasSafeHeadroom uses). A percent-of-window line alone
	// never fires on large or defaulted windows, however long the history is.
	// After a compaction the floor counts from the post-compaction baseline.
	function prepareFloorTokens(ctx: ExtensionContext): number {
		const model = ctx.model;
		if (!model) return Infinity;
		const key = modelKey(model)!;
		const compaction = readPiCompaction(pi);
		const headroom = Math.max(piReserveTokens(compaction, key), model.maxTokens ?? 0);
		return Math.max(piKeepRecentTokens(compaction, key), compactedBaselineTokens) + headroom;
	}

	// Pi owns the prompt, summarization, file tracking and persisted context.
	const summarize = (
		ctx: ExtensionContext,
		preparation: CompactionPreparation,
		signal: AbortSignal | undefined,
	) => {
		const registry = ctx.modelRegistry;
		return compact(
			preparation,
			ctx.model!,
			undefined,
			undefined,
			undefined,
			signal,
			ctx.thinkingLevel,
			(model, context, options) =>
				registry.streamSimple(
					model,
					context,
					options as Parameters<typeof registry.streamSimple>[2],
				),
			undefined,
			readPiRetryPolicy(pi),
		);
	};

	type Summary = Awaited<ReturnType<typeof compact>>;
	type BackgroundJob = {
		controller: AbortController;
		model: string;
		keepRecentTokens: number;
		branchLength: number;
		leaf: string;
		firstKeptEntryId: string;
		pending: boolean;
		ctx: ExtensionContext;
		generation: number;
		result: Promise<Summary | undefined>;
	};
	let background: BackgroundJob | undefined;

	function discardBackground() {
		const job = background;
		background = undefined;
		job?.controller.abort();
		if (job && job.generation === sessionGeneration) setIndicator(job.ctx, undefined);
	}

	// Entries are append-only. Keep the original cut even as messages arrive,
	// but reject edits, branch changes and competing compactions.
	function currentJob(ctx: ExtensionContext) {
		const job = background;
		if (!job) return;

		const branch = ctx.sessionManager.getBranch();
		if (
			modelKey(ctx.model) !== job.model ||
			piKeepRecentTokens(readPiCompaction(pi), job.model) !== job.keepRecentTokens ||
			branch[job.branchLength - 1]?.id !== job.leaf ||
			branch.slice(job.branchLength).some(
				(entry) => entry.type === "context_edit" || entry.type === "compaction",
			)
		) {
			discardBackground();
			return;
		}
		return job;
	}

	function prepareInBackground(ctx: ExtensionContext, preparation: CompactionPreparation) {
		const branch = ctx.sessionManager.getBranch();
		const leaf = branch.at(-1)?.id;
		if (!leaf) return;

		const controller = new AbortController();
		const job: BackgroundJob = {
			controller,
			model: modelKey(ctx.model)!,
			keepRecentTokens: preparation.settings.keepRecentTokens,
			branchLength: branch.length,
			leaf,
			firstKeptEntryId: preparation.firstKeptEntryId,
			pending: true,
			ctx,
			generation: sessionGeneration,
			result: summarize(ctx, preparation, controller.signal).then(
				(result) => {
					job.pending = false;
					if (background === job && job.generation === sessionGeneration) setIndicator(ctx, "success");
					return result;
				},
				(error) => {
					job.pending = false;
					if (background === job && job.generation === sessionGeneration) {
						setIndicator(ctx, "error");
						notifySafe(ctx, `Background compaction failed: ${String(error)}. Will retry at the threshold.`, "warning");
					}
					// Keep the failed attempt until the threshold to avoid retrying every turn.
					return undefined;
				},
			),
		};
		background = job;
		setIndicator(ctx, "warning");
	}

	// Check the retained slice even before the summary finishes. If it alone
	// exceeds the budget, waiting for the old cut cannot make it usable.
	function fitsBudget(ctx: ExtensionContext, firstKeptEntryId: string, extraTokens: number, summary = "") {
		const entries = ctx.sessionManager.buildSessionProjection().entries;
		const start = entries.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
		if (start < 0 || !ctx.model) return false;

		const reserve = piReserveTokens(readPiCompaction(pi), modelKey(ctx.model)!);
		const limit = Math.min(
			ctx.model.contextWindow * config.threshold / 100,
			ctx.model.contextWindow - reserve,
		);
		let tokens = extraTokens + estimateTokens({
			role: "user", content: summary, timestamp: Date.now(),
		});
		for (const entry of entries.slice(start)) {
			for (const message of entry.messages) tokens += estimateTokens(message);
		}
		return tokens < limit;
	}

	// A failed attempt can retry on the same history. An invalidated attempt
	// must also abandon the caller's preparation, which may now be stale.
	async function takeBackground(
		ctx: ExtensionContext,
		job: BackgroundJob,
		signal?: AbortSignal,
		extraTokens = 0,
	) {
		const abort = () => {
			if (background === job) discardBackground();
		};
		if (signal?.aborted) {
			abort();
			return null;
		}
		if (!fitsBudget(ctx, job.firstKeptEntryId, extraTokens)) {
			discardBackground();
			return undefined;
		}
		signal?.addEventListener("abort", abort, { once: true });
		const gen = sessionGeneration;
		const timer = setTimeout(() => {
			if (background === job) setStatusOnce(ctx, "finishing compaction", "warning");
		}, 300);
		try {
			const cancelled = new Promise<undefined>((resolve) => {
				job.controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
			});
			const result = await Promise.race([job.result, cancelled]);
			if (background !== job || currentJob(ctx) !== job) return null;
			background = undefined;
			if (result && fitsBudget(ctx, result.firstKeptEntryId, extraTokens, result.summary)) return result;
			setIndicator(ctx, undefined);
			return undefined;
		} finally {
			clearTimeout(timer);
			if (gen === sessionGeneration && lastStatus === "warning:finishing compaction") {
				setStatusOnce(ctx, undefined);
			}
			signal?.removeEventListener("abort", abort);
		}
	}

	const rememberManaged = (key: string, reserveTokens: number): void => {
		config.alignedReserveTokens = { ...config.alignedReserveTokens, [key]: reserveTokens };
		writeConfig({ alignedReserveTokens: config.alignedReserveTokens });
	};

	const forgetManaged = (key: string): void => {
		const { [key]: _dropped, ...rest } = config.alignedReserveTokens;
		config.alignedReserveTokens = rest;
		writeConfig({ alignedReserveTokens: rest });
	};

	/**
	 * Point Pi's own built-in compaction threshold in `settings.json` at the
	 * configured percentage for one model, by writing a `compaction.modelOverrides`
	 * reserve: Pi compacts whenever projected tokens exceed `contextWindow - reserveTokens`.
	 *
	 * A reserve we did not write belongs to the user and is never touched.
	 */
	const syncPiThreshold = (
		model: ExtensionContext["model"],
	): "unchanged" | "aligned" | "owned-by-user" => {
		const key = modelKey(model);
		const contextWindow = model?.contextWindow ?? 0;
		if (!key || contextWindow <= 0) return "unchanged";
		const compaction = readPiCompaction(pi);
		const current = compaction?.modelOverrides?.[key]?.reserveTokens;
		const managed = config.alignedReserveTokens[key];
		if (
			current === undefined &&
			managed === undefined &&
			compaction?.reserveTokens !== undefined
		) {
			// The user set a compaction budget of their own; a per-model entry would silently beat it.
			return "owned-by-user";
		}
		if (current !== undefined && current !== managed) {
			// The value is not the one we wrote, so the user configured it.
			if (managed !== undefined) forgetManaged(key);
			return "owned-by-user";
		}
		const reserveTokens = Math.max(
			0,
			Math.round(contextWindow * (1 - config.threshold / 100)),
		);
		if (current === reserveTokens) return "unchanged";
		updateJsonFile(SETTINGS_FILE, (file) => {
			const block = { ...((file.compaction ?? {}) as Record<string, unknown>) };
			const overrides = { ...((block.modelOverrides ?? {}) as Record<string, unknown>) };
			overrides[key] = { ...(overrides[key] as object), reserveTokens };
			return { ...file, compaction: { ...block, modelOverrides: overrides } };
		});
		rememberManaged(key, reserveTokens);
		return "aligned";
	};

	/** Drop every compaction reserve this extension wrote; returns whether Pi's file changed. */
	const clearPiAlignment = (): boolean => {
		const managed = Object.entries(config.alignedReserveTokens);
		if (managed.length === 0) return false;
		let changed = false;
		updateJsonFile(SETTINGS_FILE, (file) => {
			const next = { ...file };
			const block = { ...((file.compaction ?? {}) as Record<string, unknown>) };
			const overrides = { ...((block.modelOverrides ?? {}) as Record<string, unknown>) };
			for (const [key, reserveTokens] of managed) {
				const override = overrides[key] as Record<string, unknown> | undefined;
				// Leave a reserve the user has since changed alone.
				if (override?.reserveTokens !== reserveTokens) continue;
				const { reserveTokens: _dropped, ...remaining } = override;
				if (Object.keys(remaining).length > 0) overrides[key] = remaining;
				else delete overrides[key];
				changed = true;
			}
			if (Object.keys(overrides).length > 0) block.modelOverrides = overrides;
			else delete block.modelOverrides;
			if (Object.keys(block).length === 0) delete next.compaction;
			else next.compaction = block;
			return next;
		});
		config.alignedReserveTokens = {};
		writeConfig({ alignedReserveTokens: {} });
		return changed;
	};

	/** Keep Pi's threshold aligned, telling the user only when Pi's file actually changed. */
	const refreshAlignment = (
		ctx: ExtensionContext,
		model: ExtensionContext["model"] = ctx.model,
	): void => {
		config = loadConfig(config);
		if (!config.alignPiThreshold) return;
		try {
			if (syncPiThreshold(model) !== "aligned") return;
		} catch {
			// Never turn a settings write problem into an extension error at session start.
			notifySafe(ctx, "Could not align pi's compaction threshold", "error");
			return;
		}
		notifySafe(
			ctx,
			`Pi compaction aligned to ${config.threshold}% for ${modelKey(model)} — run /reload to apply.`,
			"info",
		);
	};

	/** One-line description of where Pi's own compaction currently kicks in. */
	const describePiTrigger = (ctx: ExtensionContext): string | undefined => {
		const compaction = readPiCompaction(pi);
		if (compaction?.enabled === false) {
			return "Pi built-in auto-compaction: disabled";
		}
		const key = modelKey(ctx.model);
		const modelWindow = ctx.model?.contextWindow ?? 0;
		const contextWindow =
			modelWindow > 0 ? modelWindow : (ctx.getContextUsage()?.contextWindow ?? 0);
		if (!key || contextWindow <= 0) return undefined;
		const current = compaction?.modelOverrides?.[key]?.reserveTokens;
		const owned = current !== undefined && current === config.alignedReserveTokens[key];
		const origin =
			current === undefined && compaction?.reserveTokens === undefined
				? "pi default"
				: owned
					? "set by pi-silent-compact"
					: "your settings";
		return `Pi built-in compaction triggers at ${piTriggerPercent(compaction, key, contextWindow).toFixed(0)}% (reserveTokens ${piReserveTokens(compaction, key)}, ${origin})`;
	};

	/**
	 * Run ctx.compact() and wait for it to settle. ctx.compact() is fire-and-forget,
	 * so completion is observed through its onComplete/onError callbacks (Pi invokes
	 * exactly one). Resolves to the failure, or null on success. All UI access is
	 * guarded: if the session was replaced mid-compaction (gen mismatch) the old
	 * session's status bar is left alone.
	 */
	const compactAndWait = (
		ctx: ExtensionContext,
		gen: number,
	): Promise<Error | null> =>
		new Promise<Error | null>((resolve) => {
			try {
				ctx.compact({
					onComplete: () => {
						if (gen === sessionGeneration) setStatusOnce(ctx, undefined);
						resolve(null);
					},
					onError: (error) => {
						if (gen === sessionGeneration && !isSoftCompactionError(error)) {
							setStatusOnce(ctx, "compact failed", "error");
						}
						resolve(error);
					},
				});
			} catch (error) {
				resolve(error instanceof Error ? error : new Error(String(error)));
			}
		});

	pi.on("session_start", (_event, ctx) => {
		sessionGeneration++;
		inFlight = null;
		discardBackground();
		resetPrepareBaseline();
		lastStatus = undefined;
		setStatus(ctx, undefined);
		setIndicator(ctx, undefined);
		refreshAlignment(ctx);
	});

	pi.on("session_shutdown", () => {
		sessionGeneration++;
		inFlight = null;
		discardBackground();
		resetPrepareBaseline();
	});

	pi.on("model_select", (event, ctx) => {
		discardBackground();
		resetPrepareBaseline();
		setIndicator(ctx, undefined);
		refreshAlignment(ctx, event.model);
	});

	pi.on("session_tree", (_event, ctx) => {
		discardBackground();
		resetPrepareBaseline();
		setIndicator(ctx, undefined);
	});

	// Pi reports our idle ctx.compact() as manual. Leave explicit /compact
	// commands and overflow recovery to Pi, even if a summary is ready.
	pi.on("session_before_compact", async (event, ctx) => {
		const preflight = event.reason === "manual" && inFlight !== null;
		if ((!preflight && event.reason !== "threshold") || event.customInstructions !== undefined) {
			discardBackground();
			setIndicator(ctx, "warning");
			return;
		}
		const job = currentJob(ctx);
		setIndicator(ctx, "warning");
		if (!job) return;
		const result = await takeBackground(ctx, job, event.signal, preflight ? inputTokens : 0);
		if (result === null) return { cancel: true };
		if (result) {
			return { compaction: { ...result, tokensBefore: event.preparation.tokensBefore } };
		}
		setIndicator(ctx, "warning");
		if (preflight) setStatusOnce(ctx, "compacting before send", "warning");
	});

	pi.on("session_compact", (_event, ctx) => {
		discardBackground();
		setStatusOnce(ctx, undefined);
		setIndicator(ctx, "success");
	});
	pi.on("session_compact_failed", (event, ctx) => {
		setIndicator(ctx, event.aborted ? undefined : "error");
	});

	pi.registerCommand("compact-threshold", {
		description: `Show or set the auto-compaction threshold (usage: /compact-threshold [${MIN_THRESHOLD}-${MAX_THRESHOLD - 1}] | align on|off | reset)`,
		getArgumentCompletions: (argumentPrefix) => {
			const query = argumentPrefix.trimStart().toLowerCase().replace(/\s+/g, " ");
			const matches = COMMAND_COMPLETIONS.filter((item) =>
				item.value.startsWith(query),
			);
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			// Hot reload first: the value may have changed in another session.
			config = loadConfig(config);
			const [head, tail] = args.trim().split(/\s+/);
			const input = head?.toLowerCase() ?? "";

			if (input === "align") {
				const on = tail?.toLowerCase() === "on";
				const off = tail?.toLowerCase() === "off";
				if (!on && !off) {
					ctx.ui.notify("Usage: /compact-threshold align on|off", "warning");
					return;
				}
				config.alignPiThreshold = on;
				try {
					writeConfig({ alignPiThreshold: on });
					if (off) {
						const changed = clearPiAlignment();
						ctx.ui.notify(
							changed
								? "Pi's built-in compaction back to its own threshold — run /reload to apply"
								: "Pi's built-in compaction back to its own threshold",
							"info",
						);
					} else {
						const result = syncPiThreshold(ctx.model);
						ctx.ui.notify(
							result === "aligned"
								? `Pi's built-in compaction now follows ${config.threshold}% for ${modelKey(ctx.model) ?? "the current model"} — run /reload to apply`
								: result === "owned-by-user"
									? "Pi already has a compaction budget for this model; leaving it alone"
									: "Pi's built-in compaction follows the threshold (nothing to write)",
							result === "owned-by-user" ? "warning" : "info",
						);
					}
				} catch {
					ctx.ui.notify("Could not save the compaction alignment", "error");
					return;
				}
				lastStatus = undefined;
				return;
			}

			if (!head) {
				const lines = [
					`Auto-compaction threshold: ${config.threshold}% (before prompts & after tool batches)`,
					describePiTrigger(ctx) ?? "Pi built-in compaction: model context window unknown",
				];
				if (config.alignPiThreshold) {
					lines.push("Pi threshold alignment: on");
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			if (input === "reset") {
				try {
					const changed = clearPiAlignment();
					rmSync(CONFIG_FILE, { force: true });
					config = defaultConfig();
					lastStatus = undefined;
					ctx.ui.notify(
						changed
							? `Auto-compaction threshold reset to ${config.threshold}% — run /reload to apply Pi settings`
							: `Auto-compaction threshold reset to ${config.threshold}%`,
						"info",
					);
				} catch {
					ctx.ui.notify(
						"Could not reset auto-compaction threshold",
						"error",
					);
				}
				return;
			}

			const value = Number(head.replace(/%$/, ""));
			if (
				!Number.isFinite(value) ||
				value < MIN_THRESHOLD ||
				value >= MAX_THRESHOLD
			) {
				ctx.ui.notify(
					`Usage: /compact-threshold [${MIN_THRESHOLD}-${MAX_THRESHOLD - 1}] | align on|off | reset`,
					"warning",
				);
				return;
			}

			try {
				// Persist first, then update memory, so a failed save never desyncs the two.
				writeConfig({ threshold: value });
				config = loadConfig({ ...config, threshold: value });
				lastStatus = undefined;
			} catch {
				ctx.ui.notify("Could not save auto-compaction threshold", "error");
				return;
			}
			ctx.ui.notify(
				`Auto-compaction threshold set to ${config.threshold}%`,
				"info",
			);
			refreshAlignment(ctx);
		},
	});

	pi.on("turn_end", async (event, ctx) => {
		config = loadConfig(config);
		const usage = getValidUsage(ctx);
		// First turn_end to see a newly applied compaction entry fixes the
		// baseline the absolute preparation floor counts new history from.
		if (usage) {
			const entries = event.context?.contextEntries;
			if (entries) {
				for (let i = entries.length - 1; i >= 0; i--) {
					const entry = entries[i]!;
					if (entry.sourceEntry.type === "compaction") {
						if (compactedBaselineEntryId !== entry.sourceEntry.id) {
							compactedBaselineEntryId = entry.sourceEntry.id;
							compactedBaselineTokens = usage.tokens;
						}
						break;
					}
				}
			}
		}
		if (!usage || event.entries?.some((entry) => entry.type === "compaction")) {
			discardBackground();
			setStatusOnce(ctx, undefined);
			return;
		}

		const percent = (usage.tokens / usage.contextWindow) * 100;
		const due = percent >= config.threshold;
		const willContinue =
			(event.toolResults?.length ?? 0) > 0 ||
			(event.context?.pendingMessages?.length ?? 0) > 0 ||
			Boolean(event.continue);
		const applyNow = due && willContinue;
		setStatusOnce(ctx, undefined);

		// Prepare at whichever comes first: the percent line, or one safe turn
		// of summarizable history above keepRecentTokens (prepareFloorTokens).
		if (percent < config.threshold * PREPARE_FRACTION && usage.tokens < prepareFloorTokens(ctx)) {
			discardBackground();
			return;
		}
		if (
			(event.outcome ?? "completed") !== "completed" ||
			!ctx.model || !ctx.modelRegistry?.streamSimple || !event.context?.contextEntries
		) {
			if (due) setStatusOnce(ctx, "compact before next prompt", "warning");
			return;
		}

		const editing = event.entries?.some((entry) => entry.type === "context_edit");
		if (editing) discardBackground();
		let job = currentJob(ctx);
		if (job && applyNow && !fitsBudget(ctx, job.firstKeptEntryId, 0)) {
			discardBackground();
			job = undefined;
		}
		if (
			applyNow && job?.pending && !editing && !(event.entries?.length) &&
			!(event.context?.pendingMessages?.length) && hasSafeHeadroom(ctx, usage)
		) return;
		if (!applyNow && (job || editing || !ctx.sessionManager?.getBranch ||
			!ctx.sessionManager.buildSessionProjection)) return;

		const key = modelKey(ctx.model) ?? "";
		const compaction = readPiCompaction(pi);
		const isPersistedEntry = ctx.sessionManager?.getEntry
			? (id: string) => ctx.sessionManager.getEntry(id) !== undefined
			: undefined;
		const preparation = prepareBoundaryCompaction(
			event.context.contextEntries,
			{
				enabled: true,
				reserveTokens: piReserveTokens(compaction, key),
				keepRecentTokens: piKeepRecentTokens(compaction, key),
			},
			usage.tokens,
			isPersistedEntry,
		);
		if (!preparation) {
			if (applyNow) {
				setStatusOnce(ctx, `context ${percent.toFixed(0)}% · nothing earlier to compact yet`, "warning");
			}
			return;
		}
		if (!applyNow) {
			prepareInBackground(ctx, preparation);
			return;
		}

		const gen = sessionGeneration;
		const signal = ctx.signal;
		try {
			let result = job && await takeBackground(ctx, job, signal);
			if (result === null || gen !== sessionGeneration || signal?.aborted) return;
			if (!result) {
				setIndicator(ctx, "warning");
				setStatusOnce(ctx, `context ${percent.toFixed(0)}% · compacting before next turn`, "warning");
				result = await summarize(ctx, preparation, signal);
			}
			if (gen !== sessionGeneration || signal?.aborted) return;
			setIndicator(ctx, "success");
			setStatusOnce(ctx, undefined);
			return {
				entries: [
					...(event.entries ?? []),
					{
						type: "compaction" as const,
						summary: result.summary,
						firstKeptEntryId: result.firstKeptEntryId,
						details: result.details,
						usage: result.usage,
					},
				],
			};
		} catch (error) {
			if (gen !== sessionGeneration || signal?.aborted) {
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			setIndicator(ctx, "error");
			setStatusOnce(ctx, "mid-run compact failed", "error");
			notifySafe(
				ctx,
				`Mid-run auto-compact failed: ${message}. Continuing without compaction.`,
				"warning",
			);
			return;
		}
	});

	// Mid-run status: context grows with tool calls, and actual mid-run compaction
	// happens after the current tool batch finishes (in turn_end) so sibling tool
	// calls complete first and ctx.compact() never aborts an active turn.
	pi.on("tool_call", (_event, ctx) => {
		config = loadConfig(config);
		const usage = getValidUsage(ctx);
		if (!usage) {
			setStatusOnce(ctx, undefined);
			return;
		}
		const percent = (usage.tokens / usage.contextWindow) * 100;
		if (background || percent < config.threshold) {
			setStatusOnce(ctx, undefined);
			return;
		}
		setStatusOnce(
			ctx,
			`context ${percent.toFixed(0)}% · compacting after this tool batch`,
			"warning",
		);
	});

	// Preflight: when the agent is idle and the projected context (current usage plus
	// the new prompt) crosses the threshold, compact once before the prompt is sent.
	// The prompt itself keeps flowing through Pi's normal path (no re-injection), and
	// Pi's built-in auto-compaction stays enabled as the final safety net.
	pi.on("input", async (event, ctx) => {
		// Messages queued during an active run (steer/followUp) cannot be preflighted:
		// ctx.compact() would abort the running agent.
		if (event.streamingBehavior !== undefined) return { action: "continue" };

		// Re-read per prompt so /compact-threshold changes from other sessions apply here.
		config = loadConfig(config);
		const usage = getValidUsage(ctx);
		if (!usage) return { action: "continue" };

		const content =
			event.images && event.images.length > 0
				? [{ type: "text" as const, text: event.text }, ...event.images]
				: event.text;
		const projected =
			usage.tokens +
			estimateTokens({ role: "user", content, timestamp: Date.now() });
		if (projected < usage.contextWindow * (config.threshold / 100))
			return { action: "continue" };

		const job = currentJob(ctx);
		if (job?.pending && !inFlight && fitsBudget(ctx, job.firstKeptEntryId, projected - usage.tokens) &&
			hasSafeHeadroom(ctx, usage, projected - usage.tokens)) {
			return { action: "continue" };
		}

		const gen = sessionGeneration;
		const projectedPercent = ((projected / usage.contextWindow) * 100).toFixed(1);
		if (!job) {
			setStatusOnce(ctx, `projected ${projectedPercent}% · compacting before send`, "warning");
		}

		// Serialize concurrent prompts that race past Pi's own compaction guard:
		// reuse the in-flight compaction instead of starting a second one.
		if (!inFlight) {
			inputTokens = projected - usage.tokens;
			const pending = compactAndWait(ctx, gen);
			inFlight = pending;
			void pending.finally(() => {
				if (inFlight === pending) inFlight = null;
			});
		}
		const error = await inFlight;
		if (gen !== sessionGeneration) return { action: "continue" };

		if (error) {
			if (isSoftCompactionError(error)) {
				// The context is already minimal (e.g. compacted seconds ago); sending is safe.
				notifySafe(
					ctx,
					`Auto-compact skipped: ${error.message}. Sending prompt anyway.`,
					"warning",
				);
			} else {
				// Fail-closed: the context state is uncertain, so the prompt is not sent
				// and the user resubmits (recall it from the editor history). Note Pi's
				// compaction mutex stays locked while ctx.compact() is genuinely still
				// running, so a resubmit queues until the background compaction settles.
				notifySafe(
					ctx,
					`Auto-compact failed: ${error.message}. Prompt not sent — resubmit when ready.`,
					"error",
				);
				return { action: "handled" };
			}
		}
		return { action: "continue" };
	});
}
