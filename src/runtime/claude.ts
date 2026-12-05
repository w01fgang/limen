import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { sessionContext } from "../../hook/communication.ts";
import { watchSteerInbox } from "../job/steer-inbox.ts";
import { noteCheck, noteStart, recordNote } from "../job/task-note.ts";
import { readOptional } from "../project/inherit.ts";
import { limitMs } from "../project/limits.ts";
import { type StreamEvent, type StreamInterpreter, toolDetail } from "./stream.ts";

// Claude Code runs headless: the wrapper writes each user turn as one JSON line to its stdin and reads its
// stream-json stdout. The process stays open after a turn until stdin closes, so the wrapper owns the note check,
// the steers and the end of the job. Claude Code loads no Limen extension.

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const SESSION_FILE = /_([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/;
const RESULT_TEXT_CHARS = 20_000;
// A forgotten server never ends, so a turn's wait for background work has an end.
const BACKGROUND_WAIT_MS = 10 * 60_000;
const KILL_AFTER_MS = 5_000;
// The part of the job timeout after which no wait holds, so the note check and the handoff still fit.
const WAIT_SHARE = 0.7;
// The job result is the last message, and the note check asks for one more message after the handoff.
const HANDOFF = 'That final message is the whole handoff of this job: give your handoff again, then the "Note check".';
/** Variables of the Claude Code session that ran `limen`; a job of any engine is a session of its own and must not inherit them. */
export const CLAUDE_SESSION_ENVIRONMENT =
	"CLAUDECODE CLAUDE_PID CLAUDE_EFFORT CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_EXECPATH CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_CODE_SESSION_ATTENDED CLAUDE_CODE_SESSION_ID CLAUDE_CODE_VERSION";

type Fields = Record<string, unknown>;
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Pending = { readonly id: string; readonly model: string; readonly usage: Usage; readonly content: Fields[] };
export type ClaudeJob = {
	readonly args: string[];
	readonly read: StreamInterpreter;
	/** Sends the first prompt and starts the steer watch; `kill` signals the Claude Code process. */
	start(stdin: Writable, kill: (signal: NodeJS.Signals) => void): void;
	stop(): void;
	/** True when Limen ended Claude Code itself: background work or a waiting prompt outlived the last turn. */
	left(): boolean;
};

/** What `--engine claude` cannot do, said before any job exists. */
export function preflightClaude(
	options: {
		readonly tab: boolean;
		readonly provider?: string | undefined;
		readonly thinking?: string | undefined;
		readonly extensions?: readonly string[];
	},
	grouped: boolean,
): void {
	if (options.tab) {
		throw new Error("--engine claude runs detached only; omit --tab");
	}
	if (grouped) {
		throw new Error("--engine claude cannot join a group; spawn it outside the group");
	}
	// Claude Code has one provider; a route that names all four flags names it, and the command line takes none.
	if (options.provider && options.provider !== "anthropic") {
		throw new Error("--engine claude takes only --provider anthropic (--model names a Claude model or alias)");
	}
	if (options.extensions?.length) {
		throw new Error("--engine claude loads no Pi or OMP extension; omit --extension");
	}
	if (options.thinking && !EFFORTS.includes(options.thinking)) {
		throw new Error(`--thinking for --engine claude is its effort: ${EFFORTS.join(", ")}`);
	}
}

/** The launch of one detached Claude Code job: its command line, and the driver of its stdin and stdout. */
export function claudeJob(input: {
	readonly jobDir: string;
	readonly root: string;
	readonly preamble: string;
	readonly task: string;
	readonly continued: boolean;
	readonly timeoutMs: number;
	readonly model?: string;
	readonly thinking?: string;
}): ClaudeJob {
	const { jobDir } = input;
	const context = sessionContext(input.root, true);
	const systemFile = join(jobDir, "claude-system.md");
	writeFileSync(systemFile, [input.preamble, context.system].filter(Boolean).join("\n\n"));
	const resume = input.continued ? parentSession(jobDir) : undefined;
	if (input.continued && !resume) {
		throw new Error("the parent job has no Claude Code session to resume");
	}
	const giveUpAt = Date.now() + input.timeoutMs * WAIT_SHARE;
	const session = claudeSession(
		jobDir,
		giveUpAt,
		[context.cue, noteStart(jobDir), input.task].filter(Boolean).join("\n\n"),
	);
	return {
		args: claudeArgv({
			systemFile,
			...(input.model ? { model: input.model } : {}),
			...(input.thinking ? { thinking: input.thinking } : {}),
			...(resume ? { resume } : {}),
		}),
		...session,
	};
}

/**
 * User settings, user hooks, plugins and MCP servers stay off; the project's own `.claude/settings.json` and
 * `CLAUDE.md` in the worktree still load. A job runs unattended, so no tool call waits for a permission.
 */
export function claudeArgv(slots: {
	readonly systemFile: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly resume?: string;
}): string[] {
	// Claude Code prints each prompt back when a turn takes it, so the wrapper knows which prompts still wait.
	const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
	args.push("--replay-user-messages");
	args.push("--setting-sources", "project", "--strict-mcp-config", "--permission-mode", "bypassPermissions");
	args.push("--append-system-prompt-file", slots.systemFile);
	if (slots.model) {
		args.push("--model", slots.model);
	}
	if (slots.thinking) {
		args.push("--effort", slots.thinking);
	}
	if (slots.resume) {
		// A fork keeps the parent's conversation and writes this job's turns under a session id of its own.
		args.push("--resume", slots.resume, "--fork-session");
	}
	return args;
}

/** The Claude Code session id in the newest transcript name; a continuation holds a copy of its parent's transcript. */
function parentSession(jobDir: string): string | undefined {
	let names: string[] = [];
	try {
		names = readdirSync(join(jobDir, "session"));
	} catch {
		// No transcript, no session.
	}
	return names
		.filter((name) => SESSION_FILE.test(name))
		.sort()
		.at(-1)
		?.match(SESSION_FILE)?.[1];
}

/**
 * Drives one job. After the first clean turn the worker gets its task note to check; the turn after that is the
 * handoff. A steer after the check gets its turn, then the check and the handoff request go out again. A prompt that
 * still waits for its turn, or a steer that waits when a turn ends, keeps the input open. A turn that ends while a
 * background command or subagent runs waits for the turn that Claude Code starts when that work ends. Then stdin
 * closes and Claude Code exits. A failed turn ends the job at once, also when a prompt waits.
 */
function claudeSession(jobDir: string, giveUpAt: number, firstPrompt: string): Omit<ClaudeJob, "args"> {
	const transcript = claudeTranscript(jobDir);
	const log = (line: string) => appendFileSync(join(jobDir, "log"), `[limen ${new Date().toISOString()}] ${line}\n`);
	const background = backgroundHold(log, transcript.detached, giveUpAt);
	let kill: (signal: NodeJS.Signals) => void = () => {};
	let left = false;
	let stdin: Writable | undefined;
	let steers: ReturnType<typeof watchSteerInbox>;
	let checked = false;
	let handoffDue = false;
	let sent = 0;
	let taken = 0;
	const send = (text: string) => {
		if (!stdin?.writable) {
			throw new Error("the Claude Code session takes no more input");
		}
		background.clear();
		stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
		sent += 1;
	};
	const end = () => {
		// `limen steer` waits for this file; without it a late steer is refused.
		rmSync(join(jobDir, "steer", "ready"), { force: true });
		background.clear();
		steers?.stop();
		stdin?.end();
	};
	const leave = (why = stillRuns(background.running())) => {
		left ||= endNow(why, log, kill);
		end();
	};
	const turnEnded = (failed: boolean) => {
		try {
			if (failed) {
				// A steer that waits would run after the error and clear it.
				return leave(sent > taken ? "a prompt waits after a failed turn" : undefined);
			}
			if (background.holds(() => turnEnded(false))) {
				// Work that starts after the note check ends in a turn of its own, so the handoff is due again.
				handoffDue ||= checked;
				return;
			}
			if (!checked) {
				checked = true;
				log("note check sent");
				return send(`${noteCheck(jobDir, false)}\n${HANDOFF}`);
			}
			// A steer that arrives while the agent writes text waits for a turn of its own; that turn ends later.
			if (sent > taken) {
				return;
			}
			const before = sent;
			steers?.sweep();
			if (sent !== before) {
				return;
			}
			// The last message is the job result: after a steer it must be a handoff again.
			if (handoffDue) {
				handoffDue = false;
				return send(`${noteCheck(jobDir, false)}\n${HANDOFF}`);
			}
			leave();
		} catch {
			leave();
		}
	};
	return {
		read: claudeReader(jobDir, {
			turnStarted(session, model) {
				background.clear();
				transcript.open(session, model);
			},
			background,
			prompted() {
				taken += 1;
			},
			turnEnded,
			ended: () => left,
			transcript,
		}),
		start(input, signal) {
			stdin = input;
			kill = signal;
			// The wrapper learns of a closed pipe from the process exit.
			input.on("error", () => {});
			send(firstPrompt);
			steers = watchSteerInbox(jobDir, (steer) => {
				send(asPrompt(steer));
				handoffDue = checked;
			});
		},
		stop: end,
		left: () => left,
	};
}

type Turns = {
	readonly transcript: ReturnType<typeof claudeTranscript>;
	/** A new turn: the end of this one decides again. */
	turnStarted(session: string, model: string): void;
	readonly background: ReturnType<typeof backgroundHold>;
	/** Claude Code printed a prompt of the wrapper back: a turn took it. */
	prompted(): void;
	turnEnded(failed: boolean): void;
	/** Limen ended Claude Code: a line that still arrives is no part of the job. */
	ended(): boolean;
};

/** Reads one line of Claude Code's stream: what the job record shows, and what the session must know. */
function claudeReader(jobDir: string, turns: Turns): StreamInterpreter {
	let noteSeen = readOptional(join(jobDir, "note.md"));
	return (event) => {
		if (turns.ended()) {
			return;
		}
		const line = fields(event);
		if (line.type === "system") {
			return systemLine(line, turns);
		}
		if (line.parent_tool_use_id) {
			return subagentLine(line);
		}
		if (line.type === "assistant") {
			const message = fields(line.message);
			return message.model === "<synthetic>" ? [syntheticText(message)] : turns.transcript.assistant(message);
		}
		if (line.type === "user") {
			if (line.isReplay === true) {
				turns.prompted();
				return;
			}
			// Claude Code reports exit 1 of `grep`, `diff` or `test` as no error, and names its meaning here.
			const nonzero = Boolean(fields(line.tool_use_result).returnCodeInterpretation);
			if (!turns.transcript.toolResults(fields(line.message), nonzero)) {
				return;
			}
			noteSeen = recordNote(jobDir, noteSeen);
			return { kind: "activity", name: "wait" };
		}
		if (line.type !== "result") {
			return;
		}
		turns.transcript.result(fields(line.usage));
		const failure = resultFailure(line);
		turns.turnEnded(Boolean(failure));
		return failure
			? { kind: "assistant", text: text(line.result), stopReason: failure }
			: { kind: "activity", name: "wait" };
	};
}

function systemLine(line: Fields, turns: Turns): StreamEvent | undefined {
	if (line.subtype === "background_tasks_changed") {
		turns.background.listed(parts(line.tasks).map((task) => text(task.task_id)));
		return;
	}
	if (line.subtype === "task_started") {
		turns.background.started(text(line.task_id), text(line.tool_use_id));
		return;
	}
	if (line.subtype === "init") {
		turns.turnStarted(text(line.session_id), text(line.model));
		return { kind: "activity", name: "think" };
	}
}

/**
 * A subagent's lines show what the job does. They are no turn of the job, so its transcript, its result and its proof
 * of shell commands leave them out.
 */
function subagentLine(line: Fields): StreamEvent | StreamEvent[] {
	const calls = parts(fields(line.message).content).filter((part) => part.type === "tool_use");
	if (!calls.length) {
		return { kind: "activity", name: line.type === "user" ? "wait" : "think" };
	}
	return calls.map((part) => {
		const detail = toolDetail(part.input);
		return { kind: "tool", name: text(part.name).toLowerCase() || "tool", ...(detail ? { detail } : {}) };
	});
}

/**
 * Holds a turn end while a background command or subagent runs, so the note check and the handoff come after that work.
 * A forgotten server never ends, so the hold has a limit; after it, no turn end waits for that task again.
 */
function backgroundHold(log: (line: string) => void, detached: (toolUse: string) => void, giveUpAt: number) {
	let running: string[] = [];
	const calls = new Map<string, string>();
	// Each task has one end time for its wait, so a new turn or a steer does not start the wait again.
	const until = new Map<string, number>();
	let timer: NodeJS.Timeout | undefined;
	// A call that runs in the background answers before its command ends, so it proves no exit 0. Claude Code also
	// moves a call there at its timeout.
	const mark = () => {
		for (const task of running) {
			const call = calls.get(task);
			if (call) {
				detached(call);
			}
		}
	};
	return {
		listed(tasks: string[]): void {
			running = tasks;
			mark();
		},
		started(task: string, toolUse: string): void {
			calls.set(task, toolUse);
			mark();
		},
		running: (): number => running.length,
		clear(): void {
			clearTimeout(timer);
		},
		/** True while the turn end waits; `resume` runs when the limit passes with no new turn. */
		holds(resume: () => void): boolean {
			const limit = limitMs("backgroundWait", BACKGROUND_WAIT_MS);
			for (const task of running) {
				until.set(task, until.get(task) ?? Math.min(Date.now() + limit, giveUpAt));
			}
			const awaited = running.filter((task) => (until.get(task) ?? 0) > Date.now());
			if (awaited.length === 0) {
				return false;
			}
			log(`waiting for ${awaited.length} background task(s)`);
			clearTimeout(timer);
			const left = Math.max(...awaited.map((task) => until.get(task) ?? 0)) - Date.now();
			timer = setTimeout(
				() => {
					log("background wait ended; work still runs");
					resume();
				},
				// A longer delay than a timer holds would fire at once.
				Math.min(left + 1, 2 ** 31 - 1),
			);
			return true;
		},
	};
}

/** Claude Code stays alive while background work runs, also after its input closes. */
const stillRuns = (running: number): string => (running ? `${running} background task(s) still run` : "");

/** Ends Claude Code when `why` names a reason; true when it did. */
function endNow(why: string, log: (line: string) => void, kill: (signal: NodeJS.Signals) => void): boolean {
	if (!why) {
		return false;
	}
	log(`ending Claude Code; ${why}`);
	kill("SIGTERM");
	setTimeout(() => kill("SIGKILL"), KILL_AFTER_MS).unref();
	return true;
}

/** A leading slash would run a Claude Code command. */
const asPrompt = (steer: string): string => (steer.startsWith("/") ? `Steer: ${steer}` : steer);

/** Claude Code writes an error text as a message of the model `<synthetic>`: no API call made it, so it is no turn. */
function syntheticText(message: Fields): StreamEvent {
	const said = parts(message.content).map((part) => text(part.text).trim());
	const all = said.filter(Boolean).join("\n\n");
	return all ? { kind: "assistant", text: all } : { kind: "activity", name: "think" };
}

/** Empty for a clean turn; else a stop reason the job record reads as failed. */
function resultFailure(line: Fields): string {
	if (line.is_error !== true && line.subtype === "success") {
		return "";
	}
	const detail = text(line.result).replace(/\s+/g, " ").trim().slice(0, 200);
	const subtype = line.subtype === "success" ? "" : text(line.subtype);
	return `error: ${[subtype, detail].filter(Boolean).join(": ") || "turn failed"}`;
}

/**
 * Writes the job's turns to `<jobDir>/session/` in the shape Pi's transcript has, so usage, the note check's proof of
 * shell commands, `continue` and the picture read a Claude Code job as any other. Names sort by start time and end in
 * the Claude Code session id. Claude Code prints one API message as several lines, one per content block, each with
 * the same usage: they become one transcript message. A line reports the output tokens streamed so far; the turn's
 * `result` line has the total, so the last message of a turn takes the rest.
 */
function claudeTranscript(jobDir: string) {
	let file: string | undefined;
	let pending: Pending | undefined;
	let turnOutput = 0;
	let flushed = "";
	const tools = new Map<string, string>();
	const background = new Set<string>();
	const write = (entry: Fields) => file && appendEntry(file, entry);
	const flush = (total?: number) => {
		if (!pending) {
			return;
		}
		const { id, model, usage, content } = pending;
		pending = undefined;
		flushed = id;
		if (total !== undefined) {
			usage.output = Math.max(usage.output, total - turnOutput);
		}
		turnOutput += usage.output;
		write({ type: "message", message: { role: "assistant", provider: "anthropic", model, usage, content } });
	};
	return {
		open(session: string, model: string): void {
			if (file || !session) {
				return;
			}
			mkdirSync(join(jobDir, "session"), { recursive: true });
			file = join(jobDir, "session", `${new Date().toISOString().replace(/[:.]/g, "-")}_${session}.jsonl`);
			write({ type: "model_change", provider: "anthropic", modelId: model });
		},
		detached: (toolUse: string): void => void background.add(toolUse),
		assistant(message: Fields): StreamEvent[] {
			const id = text(message.id);
			if (pending && pending.id !== id) {
				flush();
			}
			// A tool result can arrive between two blocks of one API message; the later blocks add no usage.
			pending ??= {
				id,
				model: text(message.model),
				usage: usageOf(id === flushed ? {} : fields(message.usage)),
				content: [],
			};
			const events: StreamEvent[] = [];
			for (const part of parts(message.content)) {
				if (part.type === "text" && text(part.text).trim()) {
					pending.content.push({ type: "text", text: text(part.text) });
					// The job result is the last assistant event, so it holds the message's text since its last tool result.
					const said = pending.content.filter((block) => block.type === "text").map((block) => text(block.text).trim());
					events.push({ kind: "assistant", text: said.join("\n\n") });
				} else if (part.type === "tool_use") {
					const name = text(part.name).toLowerCase() || "tool";
					tools.set(text(part.id), name);
					if (fields(part.input).run_in_background === true) {
						background.add(text(part.id));
					}
					pending.content.push({ type: "toolCall", id: text(part.id), name, arguments: fields(part.input) });
					const detail = toolDetail(part.input);
					events.push({ kind: "tool", name, ...(detail ? { detail } : {}) });
				}
			}
			return events.length ? events : [{ kind: "activity", name: "think" }];
		},
		/** True when the line answers tool calls; a plain user line is a prompt the wrapper wrote. */
		toolResults(message: Fields, nonzero: boolean): boolean {
			const results = parts(message.content).filter((part) => part.type === "tool_result");
			if (results.length) {
				flush();
			}
			for (const part of results) {
				const id = text(part.tool_use_id);
				const body = resultText(part.content).slice(0, RESULT_TEXT_CHARS);
				write({
					type: "message",
					message: {
						role: "toolResult",
						toolCallId: id,
						toolName: tools.get(id) ?? "",
						// A background call answers at once, before its command ends: it proves no exit 0.
						isError: part.is_error === true || nonzero || background.has(id),
						content: [{ type: "text", text: body }],
					},
				});
			}
			return results.length > 0;
		},
		result(usage: Fields): void {
			flush(count(usage.output_tokens));
			turnOutput = 0;
		},
	};
}

function appendEntry(file: string, entry: Fields): void {
	try {
		appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
	} catch {
		// The transcript is a record; a line that cannot be written must not hold the turn.
	}
}

function usageOf(usage: Fields): Usage {
	return {
		input: count(usage.input_tokens),
		output: count(usage.output_tokens),
		cacheRead: count(usage.cache_read_input_tokens),
		cacheWrite: count(usage.cache_creation_input_tokens),
	};
}

function resultText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	return parts(content)
		.map((part) => text(part.text))
		.join("\n");
}

const fields = (value: unknown): Fields => (value && typeof value === "object" ? (value as Fields) : {});
const parts = (value: unknown): Fields[] => (Array.isArray(value) ? value.map(fields) : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number => (typeof value === "number" ? value : 0);
