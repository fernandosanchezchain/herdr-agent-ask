// The screen and report parsers against real screens (tests/fixtures), with plain Node:
//   node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseLastMessage, parseClaudeMessage, parseClaudeMessages, isWaiting, endedOnScreen, parseCodexMessage, parseScreen, parseReport, normalize } from "../mods/tabs-asks/parse.js";

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), "utf8");

test("Claude Code: a finished turn that asks a plain-text question", () => {
  const r = parseLastMessage(fixture("claude-question"), "claude-code");
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /Should the todo app store tasks in SQLite or in a JSON file\?/);
  assert.match(r.message, /2\. JSON file/);
  assert.doesNotMatch(r.message, /Ask me, as plain text/, "the person's own prompt is not part of the message");
  assert.doesNotMatch(r.message, /Brewed for/, "the done footer is dropped");
});

test("Claude Code: text typed into the prompt box but not sent is not the last prompt", () => {
  const screen = fixture("claude-question");
  const withDraft = screen.replace(/\n❯\s*\n/, "\n❯ my unsent draft\n");
  assert.notEqual(withDraft, screen, "fixture has an empty prompt box to fill");
  const r = parseLastMessage(withDraft, "claude-code");
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /SQLite or in a JSON file\?/);
});

test("Claude Code: several numbered questions in one message, only the last turn", () => {
  const r = parseLastMessage(fixture("claude-multi-question"), "claude-code");
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /1\. Who uses the todo app\?/);
  assert.match(r.message, /3\. How should completed tasks be handled\?/);
  assert.match(r.message, /Command line \(recommended\)/);
  assert.doesNotMatch(r.message, /SQLite or in a JSON file/, "the previous turn is not included");
});

test("Claude Code: an AskUserQuestion dialog on screen", () => {
  const d = parseScreen(fixture("claude-dialog"));
  assert.equal(d.question, "Which colour should the heading be?");
  assert.deepEqual(d.options.slice(0, 3).map((o) => [o.n, o.label, o.detail]), [
    [1, "Green (Recommended)", "Recommended colour for the heading."],
    [2, "Red", "Use red for the heading."],
    [3, "Blue", "Use blue for the heading."],
  ]);
  assert.equal(d.cursor, 1, "the cursor sits on option 1");
});

test("Claude Code: the status report carries the dialog, no model needed", () => {
  const q = parseReport({ kind: "question", msg: "answer: Which colour should the heading be? (Green (Recommended) · Red · Blue)" });
  assert.equal(q.kind, "DECISION");
  assert.equal(q.question, "Which colour should the heading be?");
  assert.deepEqual(q.options.map((o) => o.label), ["Green (Recommended)", "Red", "Blue"]);
  assert.equal(q.recommended, 0);
  const p = parseReport({ kind: "permission", msg: "approve Bash: rm -rf build" });
  assert.equal(p.kind, "APPROVAL");
  assert.equal(p.question, "Allow Bash: rm -rf build");
  assert.equal(parseReport({}), null);
});

test("Codex: a finished turn that asks a question with bullet answers", () => {
  const r = parseLastMessage(fixture("codex-question"), "codex");
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /^Question: What would you like Herdr to help you do\?/);
  assert.match(r.message, /• Track what each agent is working on/);
  assert.doesNotMatch(r.message, /Worked for/, "the footer is dropped");
  assert.doesNotMatch(r.message, /Ask Codex to do anything/, "the input box is not the prompt");
});

test("Codex: a reply without a question, and the content fallback when the app is unknown", () => {
  const r = parseLastMessage(fixture("codex-no-question"), "codex");
  assert.equal(r.hasQuestion, false);
  assert.match(r.message, /^Got it/);
  assert.deepEqual(parseLastMessage(fixture("codex-no-question"), null), r, "no app report: Codex's format is found by content");
  assert.equal(parseClaudeMessage(fixture("codex-no-question")).message, "", "Claude's parser finds no prompt on a Codex screen");
});

test("Codex: text typed into the input box but not sent is not the last prompt", () => {
  const withDraft = fixture("codex-question").replace("› Ask Codex to do anything", "› my unsent draft");
  const r = parseCodexMessage(withDraft);
  assert.match(r.message, /^Question: What would you like Herdr/);
});

test("normalize: a list of questions never becomes clickable options", () => {
  const n = normalize({ asks: true, options: ["What A?", "What B?", "Also C?"], questions: [], recommended: 0 });
  assert.deepEqual(n.options, []);
  assert.equal(n.recommended, null);
  assert.deepEqual(n.questions.map((q) => q.text), ["What A?", "What B?", "Also C?"]);
});

test("normalize: real options stay, and per-question options are cleaned", () => {
  const n = normalize({ asks: true, options: ["SQLite", "JSON file"], questions: [], recommended: 0 });
  assert.deepEqual(n.options, ["SQLite", "JSON file"]);
  assert.equal(n.recommended, 0);
  const m = normalize({ asks: true, options: [], questions: [{ text: "Who?", options: ["A", "B"], recommended: 7 }, { text: "Which?", options: ["C"], recommended: 0 }], recommended: null });
  assert.deepEqual(m.questions.map((q) => [q.text, q.options, q.recommended]), [["Who?", ["A", "B"], null], ["Which?", ["C"], 0]]);
  assert.equal(normalize(null), null);
});

test("Claude Code: background wake-ups leave several done footers after one prompt; the last turn is the message", () => {
  const r = parseLastMessage(fixture("claude-background-wakeups"), "claude-code");
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /Should I merge the release branch now\?/);
  assert.match(r.message, /2\. Hold/);
  assert.doesNotMatch(r.message, /CronCreate|Nothing to report yet|still running/, "earlier wake-ups are not part of the message");
  assert.doesNotMatch(r.message, /Churned for/, "the done footer is dropped");
});

test("Claude Code: a question in an earlier turn is found when a background wake-up printed after it", () => {
  const segs = parseClaudeMessages(fixture("claude-question-then-wakeup"));
  assert.equal(segs.length, 2);
  assert.equal(segs[1].hasQuestion, false, "the last turn is the scheduled run, which asks nothing");
  assert.equal(segs[0].hasQuestion, true);
  assert.match(segs[0].message, /Should I keep waiting for the probe\?/);
  assert.equal(parseClaudeMessage(fixture("claude-question-then-wakeup")).hasQuestion, false, "the single-message reader still returns the last turn");
});

test("Claude Code: a multi-paragraph prompt (a paste with blank lines) is not the agent's message", () => {
  const r = parseClaudeMessage(fixture("claude-pasted-prompt"));
  assert.equal(r.hasQuestion, false, "the question inside the person's paste is not the agent asking");
  assert.match(r.message, /Nothing is pending/);
  assert.doesNotMatch(r.message, /Should I keep waiting/);
});

test("Claude Code: a question followed by '✻ Waiting for N background agents' is a finished turn", () => {
  const screen = fixture("claude-waiting-background");
  const r = parseClaudeMessage(screen);
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /Should I run the count on node a\?/);
  assert.match(r.message, /2\. No, skip this count/);
  assert.doesNotMatch(r.message, /Waiting for/, "the footer is dropped");
  assert.equal(isWaiting(screen), true);
});

test("Claude Code: a background agent's wake-up after '✻ Waiting for N background agents' is the last turn", () => {
  const screen = fixture("claude-waiting-then-wakeup-question");
  const segs = parseClaudeMessages(screen);
  assert.equal(segs.length, 2, "the wake-up after the last footer is a turn, not a recap");
  assert.equal(segs[0].hasQuestion, false);
  assert.match(segs[1].message, /What should I post on #296\?/);
  assert.match(segs[1].message, /3\. Post nothing/);
  const r = parseClaudeMessage(screen);
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /What should I post on #296\?/);
  assert.doesNotMatch(segs[0].message, /Agent\(/, "the Agent tool line is dropped");
  const turns = segs.reverse().filter((m) => m.hasQuestion).slice(0, 3);
  assert.match(turns[0].message, /What should I post on #296\?/, "the engine's newest-first pick is the wake-up");
});

test("Claude Code: isWaiting is false while the agent is still printing after the footer", () => {
  const screen = fixture("claude-waiting-background");
  assert.equal(isWaiting(screen.replace("\n\n    ", "\n\n    ").replace(/(✻ Waiting for 3 background agents to finish\n)/, "$1\n⏺ Bash(ls)\n")), false);
  assert.equal(isWaiting(fixture("claude-question")), false, "a '· done' footer is not a wait");
});

test("Claude Code: the turn is read when the last prompt has scrolled out of the lines read", () => {
  const screen = fixture("claude-waiting-background").replace(/^❯ Run the nightly[^\n]*\n\n/, "");
  const r = parseClaudeMessage(screen);
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /Should I run the count on node a\?/);
  assert.deepEqual(parseClaudeMessages("some shell output\nno agent here\n"), [], "a screen with no agent text yields no turn");
});

test("Claude Code: a turn that ended while a background shell runs is ended on screen", () => {
  const screen = fixture("claude-shell-still-running");
  assert.equal(endedOnScreen(screen), true);
  assert.equal(isWaiting(screen), false, "not the background-agents footer");
  const r = parseClaudeMessage(screen);
  assert.equal(r.hasQuestion, true);
  assert.match(r.message, /Should I look into that miss next\?/);
  assert.equal(endedOnScreen(screen.replace("✻ Cogitated for 52s · done 1:14 PM\n", "✻ Cogitated for 52s · done 1:14 PM\n\n⏺ Bash(ls)\n")), false, "the agent printed after the footer");
  assert.equal(endedOnScreen(screen.replace("✻ Cogitated for 52s · done 1:14 PM\n", "✻ Cogitated for 52s · done 1:14 PM\n\n❯ do the next thing\n")), false, "a prompt was sent after it");
  assert.equal(endedOnScreen(screen.replace("· done 1:14 PM", "(52s · ↓ 2.9k tokens)")), false, "a spinner, not a footer");
});
