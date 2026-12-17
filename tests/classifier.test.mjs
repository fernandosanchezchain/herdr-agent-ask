// Which CLI reads plain-text questions, and what happens with none: the engine itself, run
// against a scripted "herdr" (tests/herdr-stub.mjs). No real CLI is started.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Engine, NOTICE_ID } from "../mods/tabs-asks/engine.js";
import fs from "node:fs";
import { readState, update } from "../mods/tabs-asks/state.js";
import { resetHerdr } from "./herdr-stub.mjs";

const H = globalThis.__herdr;
const CLAUDE_OUT = JSON.stringify({ structured_output: { asks: true, kind: "QUESTION", question: "Tabs or spaces?", options: ["Tabs", "Spaces"], questions: [], recommended: 1, context: "Asked about indentation.", confidence: 0.95 } });
const CODEX_OUT = ["hook: SessionStart", "codex", '{"asks":true,"kind":"QUESTION","question":"Tabs or spaces?","options":["Tabs","Spaces"],"questions":[],"recommended":1,"context":"Asked about indentation.","confidence":1}', "tokens used", "17,016",
  '{"asks":true,"kind":"QUESTION","question":"Tabs or spaces?","options":["Tabs","Spaces"],"questions":[],"recommended":1,"context":"Asked about indentation.","confidence":1}'].join("\n");

// A machine with the given CLIs: `claude` on PATH or not; codex copies as "path version" lines.
function machine({ claude = false, codex = [] } = {}) {
  const calls = [];
  H.exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const script = cmd === "sh" ? args[1] ?? "" : "";
    if (cmd === "sh" && script.includes("command -v claude")) return claude ? { code: 0, stdout: "claude\n", stderr: "" } : { code: 1, stdout: "", stderr: "" };
    if (cmd === "sh" && script.includes("for b in")) return { code: codex.length ? 0 : 1, stdout: codex.map((c) => `${c}\n`).join(""), stderr: "" };
    if (cmd === "claude") return claude ? { code: 0, stdout: CLAUDE_OUT, stderr: "" } : { code: 127, stdout: "", stderr: "command not found: claude" };
    if (cmd === "sh" && script.includes("exec --ephemeral")) return codex.length ? { code: 0, stdout: CODEX_OUT, stderr: "" } : { code: 127, stdout: "", stderr: "not found" };
    return { code: 127, stdout: "", stderr: `unexpected ${cmd}` };
  };
  return calls;
}
const engine = (config = {}) => Object.assign(new Engine(), { config: { classifier: "auto", model: "haiku", ...config } });

beforeEach(() => resetHerdr());

test("Claude only: the Claude CLI reads the question, started lean", async () => {
  const calls = machine({ claude: true });
  const e = engine();
  assert.equal(await e.backend(), "claude");
  const out = await e.classify("Should we use tabs or spaces?", { app: "claude-code" }, "message");
  assert.equal(out.asks, true);
  assert.deepEqual(out.options, ["Tabs", "Spaces"]);
  const call = calls.find((c) => c[0] === "claude");
  assert.ok(call.includes("--setting-sources"), "no user settings, for a fast start");
  assert.ok(call.includes("--strict-mcp-config"), "no MCP servers");
  assert.equal(readState().asks.some((a) => a.id === NOTICE_ID), false);
});

test("Codex only: codex exec reads the question, with the newest codex on the machine", async () => {
  const calls = machine({ codex: ["/Users/me/.local/bin/codex codex-cli 0.149.0", "/opt/homebrew/bin/codex codex-cli 0.167.0"] });
  const e = engine();
  assert.equal(await e.backend(), "codex");
  assert.equal(await e.codexBin(), "/opt/homebrew/bin/codex");
  const out = await e.classify("Should we use tabs or spaces?", { app: "codex" }, "message");
  assert.equal(out.asks, true);
  assert.equal(out.recommended, 1);
  const call = calls.find((c) => c[0] === "sh" && String(c[2]).includes("exec --ephemeral"));
  assert.ok(call, "codex exec was run");
  assert.ok(call.includes("/opt/homebrew/bin/codex"), "the newest binary, not the first on PATH");
  assert.equal(calls.some((c) => c[0] === "claude"), false, "claude was never tried");
  assert.equal(readState().asks.some((a) => a.id === NOTICE_ID), false);
});

test("both installed: Claude by default, Codex when the config says so", async () => {
  machine({ claude: true, codex: ["/opt/homebrew/bin/codex codex-cli 0.167.0"] });
  assert.equal(await engine().backend(), "claude");
  assert.equal(await engine({ classifier: "codex" }).backend(), "codex");
  assert.equal(await engine({ classifier: "claude" }).backend(), "claude");
  const out = await engine({ classifier: "codex" }).classify("Tabs or spaces?", { app: "claude-code" }, "message");
  assert.equal(out.question, "Tabs or spaces?");
});

test("neither installed: no model call, and one notice card that says which agents are supported", async () => {
  const calls = machine();
  const e = engine();
  assert.equal(await e.backend(), null);
  assert.equal(await e.classify("Tabs or spaces?", { app: "claude-code" }, "message"), null);
  assert.equal(calls.some((c) => c[0] === "claude" || String(c[2] ?? "").includes("exec --ephemeral")), false, "nothing was started");
  const notices = readState().asks.filter((a) => a.id === NOTICE_ID);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].state, "pending");
  assert.equal(notices[0].notice, true);
  assert.match(notices[0].question, /Claude Code or Codex/);
  assert.match(notices[0].question, /More agents are coming/);
  await engine().backend();
  assert.equal(readState().asks.filter((a) => a.id === NOTICE_ID).length, 1, "asked again: still one card");
});

test("the notice survives the engine's tick and goes once a CLI turns up", async () => {
  machine();
  const e = engine();
  await e.backend();
  H.terminals = [{ address: "t1", state: "live", status: { app: "claude-code", state: "idle" }, turn: 3, labels: {} }];
  const cx = { spawn() {}, notify() {}, timer: { after() {}, every() {} } };
  e.tick(cx); e.tick(cx);
  assert.equal(readState().asks.find((a) => a.id === NOTICE_ID)?.state, "pending", "the stale pass leaves it alone");
  machine({ claude: true });
  await engine().backend();
  assert.equal(readState().asks.some((a) => a.id === NOTICE_ID), false, "gone once claude is found");
});

test("a turn that ended in a question while a background shell runs gets a card", async () => {
  machine({ claude: true });
  const screen = fs.readFileSync(new URL("./fixtures/claude-shell-still-running.txt", import.meta.url), "utf8");
  H.hc = async (args) => args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: screen }), stderr: "" } : { code: 1, stdout: "", stderr: "" };
  const cx = { notify() {}, spawn: (fn) => (cx.last = fn(cx)), timer: { after() {}, every() {} } };
  const run = async (msg) => {
    resetHerdr(); machine({ claude: true });
    H.hc = async (args) => args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: screen }), stderr: "" } : { code: 1, stdout: "", stderr: "" };
    // The shape terminals() gives a mod (logged live 2026-12-09): status a word, the report beside it, no `agent`.
    H.terminals = [{ address: "t1", state: "live", status: "working", report: { app: "claude-code", state: "working", msg }, turn: 7, labels: {} }];
    const e = engine({ toast: false });
    e.tick(cx); e.peeked.clear(); cx.last = null; e.tick(cx); await cx.last;
    return readState().asks.filter((a) => a.state === "pending");
  };
  const [card, ...rest] = await run("1 shell still running");
  assert.equal(rest.length, 0);
  assert.match(card.id, /^t1:w:/);
  assert.equal(card.waiting, true);
  assert.equal(card.question, "Tabs or spaces?");
  // A Monitor tool keeps Claude Code reported as working the same way (cg-libpng t28, 2026-12-16 07:49).
  const [mon, ...more] = await run("1 monitor still running");
  assert.equal(more.length, 0);
  assert.match(mon.id, /^t1:w:/);
  assert.equal(mon.question, "Tabs or spaces?");
  assert.deepEqual(await run("Reading files"), [], "working without a background shell: no card");
});

test("a question with no end marker gets a card once the output stops for a peek", async () => {
  // cg-libxml2 t27, 2026-12-17 15:07: a short turn printed no "✻ … · done" footer and no "Waiting for N
  // background", and background tasks kept Herdr reporting it working with an empty msg.
  const base = fs.readFileSync(new URL("./fixtures/claude-shell-still-running.txt", import.meta.url), "utf8")
    .replace("✻ Cogitated for 52s · done 1:14 PM\n\n", "")
    .replace(" · 1 shell still running", " · 10 background tasks");
  const spinning = base.replace("────", "✽ Flummoxing… (24s · ↓ 1.4k tokens)\n\n────");
  const run = async (screens, msg = "") => {
    resetHerdr(); machine({ claude: true });
    let n = 0;
    H.hc = async (args) => args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: screens[Math.min(n++, screens.length - 1)] }), stderr: "" } : { code: 1, stdout: "", stderr: "" };
    H.terminals = [{ address: "t1", state: "live", status: "working", report: { app: "claude-code", state: "working", msg }, turn: 7, labels: {} }];
    const cx = { notify() {}, spawn: (fn) => (cx.last = fn(cx)), timer: { after() {}, every() {} } };
    const e = engine({ toast: false });
    const counts = [];
    e.tick(cx);
    for (let i = 0; i < screens.length; i++) { e.peeked.clear(); cx.last = null; e.tick(cx); await cx.last; counts.push(readState().asks.filter((a) => a.state === "pending").length); }
    return { counts, cards: readState().asks.filter((a) => a.state === "pending") };
  };
  const stopped = await run([base, base]);
  assert.deepEqual(stopped.counts, [0, 1], "no card on the first read, a card once the same screen is read again");
  assert.match(stopped.cards[0].id, /^t1:w:/);
  assert.deepEqual((await run([base, base, base])).counts, [0, 1, 1], "one card, not one per peek");
  assert.deepEqual((await run([spinning, spinning])).counts, [0, 0], "a live spinner: the turn is still going");
  assert.deepEqual((await run([base, base], "Reading files")).counts, [0, 0], "a status msg naming live work: still going");
  const growing = base.replace("  2. No, leave it", "  2. No, leave it\n  3. Later");
  assert.deepEqual((await run([base, growing])).counts, [0, 0], "the message changed between peeks: not stopped yet");
});

test("a finished turn read with no question is read once more, while the terminal is still on it", async () => {
  const asking = fs.readFileSync(new URL("./fixtures/claude-shell-still-running.txt", import.meta.url), "utf8").replace("  ⏵⏵ auto mode on (shift+tab to cycle) · 1 shell still running", "  ⏵⏵ auto mode on (shift+tab to cycle)");
  const half = asking.replace(/\n\n  Should I look into that miss next\?[\s\S]*?(?=\n\n✻)/, "");
  assert.doesNotMatch(half, /\?/, "the first screen has no question");
  const run = async (moveOn) => {
    resetHerdr(); machine({ claude: true });
    const reads = [half, asking];
    let n = 0;
    H.hc = async (args) => args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: reads[Math.min(n++, 1)] }), stderr: "" } : { code: 1, stdout: "", stderr: "" };
    H.terminals = [{ address: "t1", state: "live", status: "done", report: { app: "claude-code", state: "done", msg: "" }, turn: 7, labels: {} }];
    const cx = { notify() {}, spawn: (fn) => (cx.last = fn(cx)), timer: { after: (ms, cb) => { if (moveOn) { H.terminals[0].turn = 8; H.terminals[0].status = "working"; } queueMicrotask(cb); }, every() {} } };
    const e = engine({ toast: false });
    e.started = true;
    e.tick(cx); await cx.last;
    return { reads: n, cards: readState().asks.filter((a) => a.state === "pending") };
  };
  const once = await run(false);
  assert.equal(once.reads, 2, "read again");
  assert.equal(once.cards.length, 1);
  assert.equal(once.cards[0].id, "t1:p:7");
  const moved = await run(true);
  assert.equal(moved.reads, 1, "a new turn started: not read again");
  assert.equal(moved.cards.length, 0);
});

test("a question the agent asks again in other words replaces its older card", async () => {
  const screen = fs.readFileSync(new URL("./fixtures/claude-shell-still-running.txt", import.meta.url), "utf8").replace("  ⏵⏵ auto mode on (shift+tab to cycle) · 1 shell still running", "  ⏵⏵ auto mode on (shift+tab to cycle)");
  const run = async (sameAs) => {
    resetHerdr(); machine({ claude: true });
    const exec = H.exec, prompts = [];
    H.exec = async (cmd, args) => {
      if (cmd !== "claude") return exec(cmd, args);
      prompts.push(args.at(-1));
      return { code: 0, stdout: JSON.stringify({ structured_output: { asks: true, kind: "QUESTION", question: "Look into the 12:54 miss next?", options: ["Yes", "No"], questions: [], recommended: 0, context: "c", confidence: 0.9, same_as: sameAs } }), stderr: "" };
    };
    H.hc = async (args) => args[0] === "read" ? { code: 0, stdout: JSON.stringify({ text: screen }), stderr: "" } : { code: 1, stdout: "", stderr: "" };
    H.terminals = [{ address: "t1", state: "live", status: "done", report: { app: "claude-code", state: "done", msg: "" }, turn: 7, labels: {} }];
    update((s) => { s.asks = [{ id: "t1:p:6", address: "t1", turn: 6, state: "pending", delivery: "send", kind: "QUESTION", question: "Should I dig into the earlier miss?", options: [], msg: "", agent: "a", detected_at: Date.now() - 60000, moved_on: Date.now() }]; });
    const cx = { notify() {}, spawn: (fn) => (cx.last = fn(cx)), timer: { after: (ms, cb) => queueMicrotask(cb), every() {} } };
    const e = engine({ toast: false });
    e.started = true;
    e.tick(cx); await cx.last;
    const byId = (id) => readState().asks.find((a) => a.id === id);
    return { prompt: prompts[0] ?? "", old: byId("t1:p:6"), fresh: byId("t1:p:7") };
  };
  const re = await run([0]);
  assert.match(re.prompt, /0\. Should I dig into the earlier miss\?/, "the open question is in the prompt");
  assert.equal(re.fresh?.state, "pending");
  assert.equal(re.old.state, "dismissed");
  assert.equal(re.old.note, "Replaced by a newer copy");
  const fresh = await run([]);
  assert.equal(fresh.fresh?.state, "pending");
  assert.equal(fresh.old.state, "pending", "a new question leaves the old card alone");
});
