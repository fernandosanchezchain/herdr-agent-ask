// The panel's delivery path (sendText, deliver, retry) and the engine's wizard reading, run
// against a scripted hc and a fake clock. No app, no agent, no model.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Asks from "../mods/asks/main.js";
import { Engine } from "../mods/tabs-asks/engine.js";
import { readState, update } from "../mods/asks/state.js";
import { resetHerdr } from "./herdr-stub.mjs";

const H = globalThis.__herdr;
const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), "utf8");

// A fake clock: timer.after advances it instead of waiting, so an 8 s settle takes no time.
let clock = 0;
const realNow = Date.now;
const cx = { notify() {}, spawn: (fn) => (cx.last = fn(cx)), timer: { after: (ms, cb) => { clock += ms; queueMicrotask(cb); }, every() {} } };

// One idle Claude Code agent at `addr`, and the hc commands the panel sends it.
function agent(addr = "t1", { turn = 4, state = "idle", screen = "❯ done\n⏺ Which colour?\n" } = {}) {
  const a = { addr, turn, state, screen, msg: "" };
  H.terminals = [{ address: addr, state: "live", status: { app: "claude-code", state: a.state }, turn: a.turn, labels: {} }];
  const sync = () => { H.terminals[0].status.state = a.state; H.terminals[0].turn = a.turn; };
  a.calls = [];
  a.onSend = () => { a.state = "working"; return true; };          // the agent takes the message
  H.hc = async (args) => {
    a.calls.push(args.join(" "));
    const [cmd] = args;
    if (cmd === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "claude-code", state: a.state, msg: a.msg }, turn: a.turn }), stderr: "" };
    if (cmd === "read") return { code: 0, stdout: JSON.stringify({ text: a.screen }), stderr: "" };
    if (cmd === "send") { const started = a.onSend(args); sync(); return { code: 0, stdout: JSON.stringify({ started, status: a.state, turn: a.turn }), stderr: "" }; }
    if (cmd === "keys") { a.onKeys?.(args); sync(); return { code: 0, stdout: "", stderr: "" }; }
    return { code: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
  return a;
}
const panel = () => Object.assign(Object.create(Asks.prototype), { config: { log: "" }, input: { set_value() {}, focus() {} }, other: null, otherText: "", drafts: {}, boxes: {} });
const card = (addr = "t1", turn = 4) => { const ask = { id: `${addr}:p:${turn}`, address: addr, turn, state: "pending", delivery: "send", kind: "QUESTION", question: "Which colour?", options: [{ n: 1, label: "Green" }], msg: "", agent: "a", space_name: "S", cwd: "/tmp/x" }; update((s) => { s.asks = [ask]; }); return ask; };
const state = (id) => readState().asks.find((a) => a.id === id);

beforeEach(() => { resetHerdr(); clock = 0; Date.now = () => realNow() + clock; });

test("a message the agent takes: delivered as soon as it is working", async () => {
  const a = agent(); const ask = card(); const p = panel();
  p.sendText(ask, "Green", cx); await cx.last;
  assert.equal(state(ask.id).state, "delivered");
  assert.equal(state(ask.id).answer, "Green");
  assert.equal(a.calls.filter((c) => c.startsWith("send")).length, 1, "sent once");
});

test("a dropped paste (no turn started, text not in the box): sent once more, then delivered", async () => {
  const a = agent(); const ask = card(); const p = panel();
  let n = 0; a.onSend = () => { n++; if (n === 1) return false; a.state = "working"; return true; };
  p.sendText(ask, "Green", cx); await cx.last;
  assert.equal(state(ask.id).state, "delivered");
  const sends = a.calls.filter((c) => c.startsWith("send"));
  assert.equal(sends.length, 2);
  assert.ok(sends[1].includes("--force"), "the second attempt is forced");
});

test("text sitting unsent in the prompt box: Enter is pressed instead of sending twice", async () => {
  const a = agent(); const ask = card(); const p = panel();
  a.onSend = () => { a.screen = "⏺ Which colour?\n──\n❯ Green\n──\n"; return false; };
  a.onKeys = (args) => { if (args.includes("enter")) a.state = "working"; };
  p.sendText(ask, "Green", cx); await cx.last;
  assert.equal(state(ask.id).state, "delivered");
  assert.equal(a.calls.filter((c) => c.startsWith("send")).length, 1, "not sent again");
  assert.ok(a.calls.some((c) => c === "keys t1 enter"));
});

test("no reaction at all: the card fails with a message that says what to do", async () => {
  const a = agent(); const ask = card(); const p = panel();
  a.onSend = () => true;                                               // hc says started, agent never moves
  p.sendText(ask, "Green", cx); await cx.last;
  assert.equal(state(ask.id).state, "failed");
  assert.match(state(ask.id).error, /Not delivered/);
  assert.ok(clock >= 8000, "waited the full settle time on the fake clock");
});

test("the person declined in the terminal meanwhile: not delivered, not logged", async () => {
  const a = agent(); const ask = card(); const p = panel();
  a.onSend = () => { a.state = "working"; a.screen = "❯ do it\n⏺ User declined to answer questions\n  ⎿ · Which colour?\n"; return true; };
  p.sendText(ask, "Green", cx); await cx.last;
  assert.equal(state(ask.id).state, "stale");
  assert.equal(state(ask.id).note, "Declined in terminal");
});

test("Retry after the agent moved on: picked up late, never sent twice", async () => {
  const a = agent(); const ask = card(); const p = panel();
  update((s) => { Object.assign(s.asks[0], { state: "failed", sent_turn: 4, chosen: { text: "Green" } }); });
  a.turn = 5; H.terminals[0].turn = 5;
  p.retry(state(ask.id), cx);
  assert.equal(state(ask.id).state, "delivered");
  assert.equal(state(ask.id).note, "Picked up late");
  assert.equal(a.calls.filter((c) => c.startsWith("send")).length, 0);
});

test("an answer by key: the number is pressed and the dialog closing counts as delivered", async () => {
  const a = agent("t1", { state: "blocked" }); a.msg = "answer: Which colour? (Green · Red)";
  H.terminals[0].status.msg = a.msg; a.screen = fixture("claude-dialog");
  const ask = { id: "t1:4:abc", address: "t1", turn: 4, state: "pending", kind: "DECISION", question: "Which colour?", options: [{ n: 1, label: "Green (Recommended)" }, { n: 2, label: "Red" }], msg: a.msg, agent: "a", space_name: "S", cwd: "/tmp/x" };
  update((s) => { s.asks = [ask]; });
  a.onKeys = (args) => { if (args.includes("1")) { a.state = "working"; a.msg = ""; } };
  panel().answer(ask, ask.options[0], cx); await cx.last;
  assert.equal(state(ask.id).state, "delivered");
  assert.ok(a.calls.some((c) => c === "keys t1 1"));
  assert.equal(a.calls.some((c) => c.includes("enter")), false, "no fallback Enter when the number took");
});

test("a wizard on screen: no key is pressed, the card becomes the notice", async () => {
  const a = agent("t1", { state: "blocked", screen: fixture("claude-wizard") }); a.msg = "answer: Which colour? (Green (Recommended) · Red · Blue)";
  H.terminals[0].status.msg = a.msg;
  const ask = { id: "t1:4:wiz", address: "t1", turn: 4, state: "pending", kind: "DECISION", question: "Which colour?", options: [{ n: 1, label: "Green (Recommended)" }], msg: a.msg, agent: "a", space_name: "S", cwd: "/tmp/x" };
  update((s) => { s.asks = [ask]; });
  panel().answer(ask, ask.options[0], cx); await cx.last;
  const c = state(ask.id);
  assert.equal(c.wizard, true);
  assert.deepEqual(c.options, []);
  assert.match(c.question, /2 questions in one dialog: Colour · Size/);
  assert.equal(a.calls.some((c) => c.startsWith("keys")), false, "nothing pressed");
});

test("the engine reads a wizard off the screen into the notice card", async () => {
  const a = agent("t1", { state: "blocked", screen: fixture("claude-wizard") });
  update((s) => { s.asks = [{ id: "t1:4:w", address: "t1", turn: 4, state: "pending", kind: "DECISION", source: "report", question: "Which colour?", options: [{ n: 1, label: "Green (Recommended)" }], msg: "x" }]; });
  const e = Object.assign(new Engine(), { config: { classify: "off" } });
  e.enrich("t1:4:w", cx); await cx.last;
  const c = state("t1:4:w");
  assert.equal(c.wizard, true);
  assert.deepEqual(c.options, []);
});

test("the terminal moved on: a prose card stays waiting, a dialog card does not, a closed terminal ends it", () => {
  agent();
  card();
  update((s) => { s.asks.push({ id: "t1:4:d", address: "t1", turn: 4, state: "pending", kind: "QUESTION", question: "Pick one", options: [{ n: 1, label: "A" }], msg: "Pick one", agent: "a" }); });
  const e = Object.assign(new Engine(), { config: { classify: "off", toast: false } });
  H.terminals[0].status.state = "working"; H.terminals[0].turn = 5;
  e.tick(cx); clock += 3100; e.tick(cx);
  assert.equal(state("t1:p:4").state, "pending");
  assert.equal(state("t1:p:4").note, "Terminal moved on");
  assert.ok(state("t1:p:4").moved_on);
  assert.equal(state("t1:4:d").state, "stale", "a dialog that closed was answered in the terminal");
  clock += 5 * 3600 * 1000; e.tick(cx);
  assert.equal(state("t1:p:4").state, "pending", "hours later, still waiting");
  H.terminals = [];
  H.terminals.push({ address: "t2", state: "live", status: { app: "claude-code", state: "idle" }, turn: 1, labels: {} });
  e.tick(cx);
  assert.equal(state("t1:p:4").state, "stale");
  assert.equal(state("t1:p:4").note, "Agent closed");
});

test("an answer from a card whose terminal moved on goes to the agent as a new message", async () => {
  const a = agent("t1", { turn: 7 }); const ask = card("t1", 4); const p = panel();
  update((s) => { Object.assign(s.asks[0], { moved_on: Date.now(), note: "Terminal moved on" }); });
  p.sendText(state(ask.id), "Green", cx); await cx.last;
  assert.equal(state(ask.id).state, "delivered");
  assert.equal(state(ask.id).sent_turn, 7, "sent on the turn the terminal is on now");
  assert.deepEqual(a.calls.filter((c) => c.startsWith("send")), ["send --json t1 Green"]);
});

test("waiting cards are never cut by the card limit; finished ones are", () => {
  agent();
  const done = Array.from({ length: 80 }, (_, i) => ({ id: `t1:x:${i}`, address: "t1", turn: 1, state: "delivered", answered_at: Date.now(), delivery: "send", agent: "a" }));
  update((s) => { s.asks = [...done, { id: "t1:p:old", address: "t1", turn: 1, state: "pending", delivery: "send", kind: "QUESTION", question: "Old?", options: [], msg: "", agent: "a", moved_on: Date.now() }]; });
  const e = Object.assign(new Engine(), { config: { classify: "off", toast: false } });
  e.tick(cx);
  assert.equal(state("t1:p:old")?.state, "pending", "the oldest card, waiting, is kept");
  assert.equal(readState().asks.filter((a) => a.state === "delivered").length, 60);
});

test("the same ask again: the newest copy stays, older waiting or stale copies and their toasts go", () => {
  agent();
  const t0 = Date.now();
  const q = (id, address, state, ago, extra = {}) => ({ id, address, turn: 1, state, delivery: "send", kind: "QUESTION", question: "Retire the watch?", options: [], msg: "", agent: "a", detected_at: t0 - ago, ...extra });
  update((s) => { s.asks = [
    q("t1:p:3", "t1", "pending", 0),
    q("t1:p:2", "t1", "pending", 1000, { question: "retire  the WATCH?", moved_on: t0 }),
    q("t1:p:1", "t1", "stale", 2000, { note: "Agent closed" }),
    q("t1:p:0", "t1", "delivered", 3000, { answered_at: t0 }),
    q("t9:p:1", "t9", "pending", 500),
    q("t1:p:9", "t1", "pending", 5000, { question: "Something else?" }),
  ]; });
  const e = Object.assign(new Engine(), { config: { classify: "off", toast: false } });
  e.toast(state("t1:p:1"), "a is asking", "Retire the watch?");
  e.toast(state("t1:p:3"), "a is asking", "Retire the watch?");
  e.tick(cx);
  assert.equal(state("t1:p:3").state, "pending", "the newest copy stays");
  assert.equal(state("t1:p:2").state, "dismissed", "case and spacing do not make it a different ask");
  assert.equal(state("t1:p:2").note, "Replaced by a newer copy");
  assert.equal(state("t1:p:1").state, "dismissed", "a stale copy goes too");
  assert.equal(state("t1:p:0").state, "delivered", "answered ones stay in the history");
  assert.equal(state("t9:p:1").state, "pending", "another terminal's ask is its own");
  assert.equal(state("t1:p:9").state, "pending", "a different question stays");
  assert.deepEqual(H.closed, ["toast1"], "the old copy's toast closes, the newest one's stays");
});

test("closing a card from the panel closes its toast at once: an answer, Dismiss, or an answer that found the dialog gone", async () => {
  agent(); const p = panel();
  const ask = card(); update((s) => { s.asks[0].toast = "o1"; });
  p.sendText(state(ask.id), "Green", cx);
  assert.deepEqual(H.closed, ["o1"], "on sending, before it is delivered");
  await cx.last;
  assert.equal(state(ask.id).state, "delivered");
  assert.equal(state(ask.id).toast, undefined);
  card("t1", 5); update((s) => { s.asks[0].toast = "o2"; });
  p.set("t1:p:5", { state: "dismissed", ended_at: Date.now() });
  assert.deepEqual(H.closed, ["o1", "o2"]);
  update((s) => { s.asks = [{ id: "t1:4:d", address: "t1", turn: 4, state: "pending", kind: "QUESTION", question: "Pick", options: [{ n: 1, label: "A" }], msg: "Pick", agent: "a", toast: "o3" }]; });
  p.answer(state("t1:4:d"), { n: 1, label: "A" }, cx);
  assert.equal(state("t1:4:d").state, "stale", "the dialog was gone");
  assert.deepEqual(H.closed, ["o1", "o2", "o3"]);
  p.set("t1:4:d", { note: "x" });
  assert.deepEqual(H.closed, ["o1", "o2", "o3"], "closed once");
});

test("after a reload the engine closes a toast it knows only from its card", () => {
  agent();
  card(); update((s) => { Object.assign(s.asks[0], { toast: "o7", state: "dismissed", ended_at: Date.now() }); });
  const e = Object.assign(new Engine(), { config: { classify: "off", toast: false } });
  e.tick(cx);
  assert.deepEqual(H.closed, ["o7"]);
  assert.equal(state("t1:p:4").toast, undefined);
  e.tick(cx);
  assert.deepEqual(H.closed, ["o7"], "closed once");
});

// The person's unsent draft in the input box is wiped before the answer is pasted; the agent's
// greyed suggestion survives the wipe (a paste replaces it) and is not counted as a draft.
const RULE_LINE = "─".repeat(40);
const boxed = (...box) => `⏺ Which colour?\n✻ Baked for 2s · done\n\n${RULE_LINE}\n❯ ${box.join("\n  ")}\n${RULE_LINE}\n  ⏵⏵ auto mode on\n`;

test("inputBoxOn reads Claude Code's box and Codex's prompt line, not sent prompts", async () => {
  const { inputBoxOn } = await import("../mods/asks/state.js");
  assert.equal(inputBoxOn(boxed("")), "");
  assert.equal(inputBoxOn(boxed("my draft")), "my draft");
  assert.equal(inputBoxOn(boxed("line1", "line2")), "line1\nline2");
  assert.equal(inputBoxOn("❯ sent prompt\n⏺ ok\n✻ Baked · done\n"), "");
  assert.equal(inputBoxOn(fixture("codex-question")), "Ask Codex to do anything");
});

test("a typed draft is wiped before the answer is sent", async () => {
  const a = agent("t1", { screen: boxed("my draft") });
  a.onKeys = (args) => { if (args.includes("ctrl+u")) a.screen = boxed(""); };
  const ask = card();
  panel().sendText(ask, "Green", cx);
  await cx.last;
  const keys = a.calls.findIndex((c) => c.startsWith("keys t1 ctrl+u ctrl+k ctrl+k backspace"));
  const send = a.calls.findIndex((c) => c.startsWith("send"));
  assert.ok(keys >= 0 && send > keys, a.calls.join("\n"));
  assert.equal(state(ask.id).state, "delivered");
});

test("an empty box gets no keys, and a suggestion that survives the wipe does not stop the answer", async () => {
  let a = agent("t1", { screen: boxed("") });
  let ask = card();
  panel().sendText(ask, "Green", cx);
  await cx.last;
  assert.ok(!a.calls.some((c) => c.startsWith("keys")), a.calls.join("\n"));
  a = agent("t1", { screen: boxed('Try "refactor <filepath>"') });
  ask = card();
  panel().sendText(ask, "Green", cx);
  await cx.last;
  assert.ok(a.calls.some((c) => c.startsWith("send")), a.calls.join("\n"));
  assert.equal(state(ask.id).state, "delivered");
});
