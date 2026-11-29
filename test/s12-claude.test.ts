// S12 · Claude Code engine. The plant's fake plays headless Claude Code; the job's transcript has Pi's shape.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sessionRuns } from "../src/job/session-commands.ts";
import * as plant from "./plant.ts";

const { jobDir, jobFile, limen, spawnJob, until, waitJob } = plant;
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const [, FRAME = "", CUE = ""] = readFileSync(`${PACKAGE}templates/capability.md`, "utf8").split(/\s*## \w+\s*|\s+$/);
const FLAGS = ["--engine", "claude"];
// The Claude Code session that runs `limen` hands these to every child; a job is a session of its own.
const CALLER = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "caller", ANTHROPIC_BASE_URL: "https://gateway.test" };
const p = await plant.plant();
after(p.cleanup);

const argv = (id: string): string[] => JSON.parse(jobFile(p, id, "fake-argv.json"));
const after_ = (id: string, flag: string) => argv(id)[argv(id).indexOf(flag) + 1];
const inputs = (id: string): Array<{ text: string; joined: boolean; closed: boolean }> =>
	JSON.parse(`[${jobFile(p, id, "fake-inputs.jsonl").split("\n").join(",")}]`);
const sessions = (id: string) => readdirSync(join(jobDir(p, id), "session")).sort();
let first = "";

test("a claude job gets its task, then its note check once, and its last message is the result", () => {
	first = spawnJob(p, "fake: tool npm test\nfake: tool false\nfake: tool diff a b\nfake: say first answer", FLAGS, {
		env: CALLER,
	});
	assert.equal(waitJob(p, first), "done");
	const [task, check, ...more] = inputs(first);
	assert.ok(task?.text.includes(CUE) && task.text.endsWith("fake: say first answer"), "cue, then the task");
	assert.ok(task?.text.includes(`/jobs/${first}/note.md, or write it`), "the first prompt names the task note");
	assert.match(check?.text ?? "", /^\[limen\] No note exists[\s\S]*whole handoff of this job/);
	assert.deepEqual(more, [], "one note check, then stdin closes");
	assert.match(jobFile(p, first, "result"), /^reply: \[limen\] No note exists in /);
	assert.equal(jobFile(p, first, "log").split("] note check sent\n").length - 1, 1);
	assert.deepEqual([jobFile(p, first, "tool-calls"), jobFile(p, first, "last-tool")], ["3", "bash"]);
});

test("a claude job runs without the user's settings, asks no permission, and takes no Pi model or caller session", () => {
	const args = argv(first);
	assert.deepEqual(
		[after_(first, "--setting-sources"), after_(first, "--permission-mode"), args.includes("--strict-mcp-config")],
		["project", "bypassPermissions", true],
	);
	assert.equal(args.includes("--model"), false, "the package's default Pi model never reaches Claude Code");
	const system = readFileSync(after_(first, "--append-system-prompt-file") ?? "", "utf8");
	assert.ok(system.includes(FRAME), "the capability frame rides the system prompt");
	const seen: string[] = JSON.parse(jobFile(p, first, "fake-env.json"));
	assert.deepEqual(
		seen.filter((name) => name.startsWith("CLAUDE")),
		[],
	);
	assert.ok(seen.includes("LIMEN_JOB_ID"));
});

test("a claude job takes the four-flag route of a board, and with its provider kept off the command line", () => {
	const route = [...FLAGS, "--provider", "anthropic", "--model", "opus", "--thinking", "high"];
	const id = spawnJob(p, "fake: say routed", route);
	assert.equal(waitJob(p, id), "done");
	assert.deepEqual(
		[after_(id, "--model"), after_(id, "--effort"), argv(id).includes("--provider")],
		["opus", "high", false],
	);
});

test("a claude transcript counts each API message once and proves only the shell call that exited 0", () => {
	const run = limen(p, ["jobs", first]).stdout;
	assert.match(run, /tokens 3 turns · input 6 · output 302 · cache read 200 · cache write 100/);
	assert.match(run, /model anthropic\/claude-fake-1/);
	assert.deepEqual(sessionRuns(jobDir(p, first)), [
		{ words: "npm test", why: "" },
		{ words: "false", why: "its shell call did not end with exit 0" },
		{ words: "diff a b", why: "its shell call did not end with exit 0" },
	]);
});

test("a steer joins the running turn of a claude job once, before its note check; an ended job refuses one", async () => {
	const id = spawnJob(p, "fake: block\nfake: say held", FLAGS);
	const dir = jobDir(p, id);
	await until(dir, () => existsSync(join(dir, "fake-blocked-1")));
	assert.equal(limen(p, ["steer", id, "turn left"]).status, 0);
	await until(dir, () => inputs(id).length === 2);
	await plant.release(dir);
	assert.equal(waitJob(p, id), "done");
	const [, steer, check, ...more] = inputs(id);
	assert.ok(steer?.joined && steer.text.startsWith("turn left\n\n[limen] If this steer changes "), steer?.text);
	assert.ok(check && !check.joined && check.text.startsWith("[limen] No note exists in "), check?.text);
	assert.deepEqual(more, []);
	assert.equal(limen(p, ["steer", id, "late"]).status, 1);
});

test("a steer that arrives while a claude job writes text gets its own turn, and input stays open for the note check", async () => {
	const id = spawnJob(p, "fake: write\nfake: say held", FLAGS);
	const dir = jobDir(p, id);
	await until(dir, () => existsSync(join(dir, "fake-blocked-1")));
	assert.equal(limen(p, ["steer", id, "/turn left"]).status, 0);
	await until(dir, () => readdirSync(join(dir, "steer/delivered")).length === 1);
	await plant.release(dir);
	assert.equal(waitJob(p, id), "done");
	const [, steer, check] = inputs(id);
	assert.deepEqual([steer?.text.startsWith("Steer: /turn left"), steer?.joined, check?.closed], [true, false, false]);
	assert.match(jobFile(p, id, "result"), /^reply: \[limen\] No note exists in /);
});

test("a claude job holds its note check until its background work ends, and stops waiting at the limit", async () => {
	const id = spawnJob(p, "fake: background\nfake: say started", FLAGS);
	const dir = jobDir(p, id);
	await until(dir, () => existsSync(join(dir, "fake-blocked-1")));
	await until(dir, () => jobFile(p, id, "log").includes("waiting for 1 background task(s)"));
	assert.equal(inputs(id).length, 1, "no note check while the work runs");
	await plant.release(dir);
	assert.equal(waitJob(p, id), "done");
	assert.equal(inputs(id).length, 2);
	const late = spawnJob(p, "fake: late\nfake: say first", FLAGS);
	await until(jobDir(p, late), () => existsSync(join(jobDir(p, late), "fake-blocked-1")));
	await plant.release(jobDir(p, late));
	assert.equal(waitJob(p, late), "done");
	assert.equal(inputs(late).length, 3, "work that starts during the note check makes the handoff due again");
	const env = { LIMEN_BACKGROUND_WAIT_MS: "200" };
	assert.equal(waitJob(p, spawnJob(p, "fake: background", FLAGS, { env })), "done");
	// Nothing ends this task, and the 10 minute wait is longer than the timeout: the job must end itself and stay done.
	const script = "fake: subagent npm run sub\nfake: background npm test\nfake: say kept";
	const left = spawnJob(p, script, [...FLAGS, "--timeout", "10s"]);
	assert.equal(waitJob(p, left), "done");
	assert.match(jobFile(p, left, "log"), /background wait ended[\s\S]*ending Claude Code; 1 background task/);
	assert.match(jobFile(p, left, "result"), /^reply: \[limen\] No note exists in /);
	assert.deepEqual(sessionRuns(jobDir(p, left)), [
		{ words: "npm test", why: "its shell call did not end with exit 0" },
	]);
});

test("continue forks the parent's Claude Code session and keeps both transcripts", () => {
	const run = limen(p, ["continue", first, "more work", "--detached"]);
	const id = run.stdout.trim().split("\n").at(-1) ?? "";
	assert.equal(waitJob(p, id), "done", run.stderr);
	const parentSession = sessions(first)[0]?.match(/_([0-9a-f-]{36})\.jsonl$/)?.[1];
	assert.deepEqual([after_(id, "--resume"), argv(id).includes("--fork-session")], [parentSession, true]);
	assert.ok(inputs(id)[0]?.text.endsWith("more work"));
	assert.deepEqual([sessions(id).length, sessions(id)[0]], [2, sessions(first)[0]]);
});

test("a claude turn that ends in an error fails the job, and a waiting steer does not clear it", async () => {
	assert.equal(waitJob(p, spawnJob(p, "fake: error", FLAGS)), "failed");
	const id = spawnJob(p, "fake: write\nfake: error", FLAGS);
	await until(jobDir(p, id), () => existsSync(join(jobDir(p, id), "fake-blocked-1")));
	assert.equal(limen(p, ["steer", id, "turn left"]).status, 0);
	await until(jobDir(p, id), () => readdirSync(join(jobDir(p, id), "steer/delivered")).length === 1);
	await plant.release(jobDir(p, id));
	assert.equal(waitJob(p, id), "failed");
	assert.equal(jobFile(p, id, "stop-reason"), "error: error_during_execution");
	assert.match(jobFile(p, id, "fake-inputs.jsonl"), /^.*fake: write.*\n.*turn left.*$/, "the steer, no note check");
});

test("limen context prints the coordinator guidance, and --cue answers a prompt hook with the turn cue", () => {
	const system = limen(p, ["context"]).stdout;
	assert.ok(system.includes(FRAME) && system.includes("Shop manual") && !system.includes(CUE), system.slice(0, 200));
	const { hookSpecificOutput: hook } = JSON.parse(limen(p, ["context", "--cue"]).stdout);
	assert.equal(hook.hookEventName, "UserPromptSubmit");
	assert.ok(hook.additionalContext.includes(CUE) && !hook.additionalContext.includes(FRAME));
	assert.equal(limen(p, ["context", "--all"]).status, 1);
});
