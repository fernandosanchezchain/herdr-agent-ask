// What the engine reads off a terminal: Claude Code's and Codex's screens, Claude Code's
// status report, and the classifier's answer. Pure functions, no Herdr import: `node --test
// tests/` runs them against real screens in tests/fixtures.

// A prompt the person sent, not the input box at the bottom (which sits under a rule
// and may hold text typed but not yet sent).
function sentPrompt(lines, i) {
  if (!/^❯\s+\S/.test(lines[i])) return false;
  let j = i - 1;
  while (j >= 0 && !lines[j].trim()) j--;
  return !(j >= 0 && RULE.test(lines[j]));
}

// A list of separate questions is not a list of answers. If the model returned the
// questions as options (or several questions at once), there is nothing to click: the
// card lists the questions and takes one typed answer.
export function normalize(model) {
  if (!model) return model;
  const isQ = (s) => /\?\s*$/.test(s);
  const sub = (q) => {
    const o = typeof q === "string" ? { text: q } : q ?? {};
    const options = (Array.isArray(o.options) ? o.options : []).map((x) => String(x).trim()).filter((x) => x && !isQ(x));
    const recommended = Number.isInteger(o.recommended) && o.recommended >= 0 && o.recommended < options.length ? o.recommended : null;
    return { text: String(o.text ?? "").trim(), options, recommended };
  };
  const questions = (Array.isArray(model.questions) ? model.questions : []).map(sub).filter((q) => q.text);
  const options = Array.isArray(model.options) ? model.options.map((o) => String(o).trim()).filter(Boolean) : [];
  const asking = options.filter(isQ).length;
  if (questions.length > 1 || (options.length > 1 && asking >= Math.ceil(options.length / 2))) {
    return { ...model, options: [], recommended: null, questions: questions.length > 1 ? questions : options.filter(isQ).map(sub) };
  }
  return { ...model, options, questions: [] };
}

export const SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    asks: { type: "boolean" },
    kind: { type: "string", enum: ["APPROVAL", "DECISION", "QUESTION", "UNCLEAR"] },
    question: { type: "string" },
    options: { type: "array", items: { type: "string" } },
    questions: { type: "array", items: { type: "object", properties: {
      text: { type: "string" }, options: { type: "array", items: { type: "string" } }, recommended: { type: ["integer", "null"] },
    }, required: ["text", "options", "recommended"], additionalProperties: false } },
    recommended: { type: ["integer", "null"] },
    context: { type: "string" },
    confidence: { type: "number" },
    same_as: { type: "array", items: { type: "integer" } },
  },
  required: ["asks", "kind", "question", "options", "questions", "recommended", "context", "confidence", "same_as"],
  additionalProperties: false,
});

const OPTION = /^\s*([>❯]\s*)?(\d{1,2})\.\s+(.*?)\s*$/;
const RULE = /^[\s─╌═━]+$/;

// Numbered options on a screen, with the cursor's line and the line under each option.
export function parseScreen(text) {
  // Some agents draw the dialog inside a box ("│ > 1. Yes"), and newer Claude Code draws a bar
  // before the question line ("│ Which colour?"): the borders come off first.
  const lines = (text ?? "").replace(/\r/g, "").split("\n").map((l) => l.replace(/^\s*│\s?/, "").replace(/\s*│\s*$/, ""));
  // Only the dialog at the bottom: start after the last rule above the first option run.
  let options = [], cursor = null, context = "", question = "";
  for (let i = 0; i < lines.length; i++) {
    const m = OPTION.exec(lines[i]);
    if (!m) continue;
    const n = Number(m[2]);
    if (options.length && n !== options.at(-1).n + 1) { options = []; cursor = null; }
    if (!options.length && n !== 1) continue;
    const detail = lines[i + 1] && !OPTION.test(lines[i + 1]) && !RULE.test(lines[i + 1]) && /^\s{4,}\S/.test(lines[i + 1]) ? lines[i + 1].trim() : "";
    options.push({ n, label: m[3], detail });
    if (m[1]) cursor = n;
  }
  if (options.length) {
    const first = lines.findIndex((l) => OPTION.exec(l)?.[2] === "1" && l.includes(options[0].label));
    for (let i = first - 1; i >= 0 && first - i < 12; i--) {
      const l = lines[i].trim();
      if (!l || RULE.test(l)) continue;
      if (/\?\s*$/.test(l) && !question) { question = l; continue; }
      if (question) break;
    }
  }
  // Context: the agent's last line of prose in the current turn (after the last prompt the person sent).
  let start = 0;
  for (let i = lines.length - 1; i >= 0; i--) if (sentPrompt(lines, i)) { start = i; break; }
  for (let i = lines.length - 1; i >= start; i--) {
    const l = lines[i];
    if (/^⏺\s+\S/.test(l) && !/^⏺\s+(User answered|Write\(|Read\(|Bash\(|Edit\()/.test(l)) { context = l.replace(/^⏺\s+/, "").trim(); break; }
  }
  return { options, cursor, context, question };
}

// Claude Code says what it wants in its status report: no model needed.
export function parseReport(report) {
  const msg = report?.msg ?? "";
  if (report?.kind === "question") {
    const m = /^answer:\s*([\s\S]*?)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*$/.exec(msg);
    if (m) {
      const opts = m[2].split(" · ").map((s) => s.trim()).filter(Boolean);
      const rec = opts.findIndex((o) => /\(recommended\)/i.test(o));
      return { kind: "DECISION", question: m[1], options: opts.map((label, i) => ({ n: i + 1, label, detail: "" })), recommended: rec >= 0 ? rec : null, source: "report" };
    }
    return { kind: "QUESTION", question: msg.replace(/^answer:\s*/, ""), options: [], recommended: null, source: "report" };
  }
  if (report?.kind === "permission") {
    const m = /^approve\s+([^:]+):\s*([\s\S]*)$/.exec(msg);
    return { kind: "APPROVAL", question: m ? `Allow ${m[1]}: ${m[2]}` : msg.replace(/^approve\s*/, "Allow "), options: [], recommended: null, source: "report" };
  }
  // Logged out (an expired or invalid login): nothing sent would get through, so the card
  // has no answers and says where to fix it.
  if (report?.kind === "auth") return { kind: "STOPPED", question: `Logged out: run /login in the terminal.${msg ? ` (${msg})` : ""}`, options: [], recommended: null, source: "report" };
  if (report?.kind) return { kind: "UNCLEAR", question: msg || `${report.kind}`, options: [], recommended: null, source: "report" };
  return null;
}

// Codex: the person's prompts start with `›`, the agent's messages with `•` (continuation
// lines indented two spaces), tool calls are `•` bullets too (`Ran`, `Explored`, `Called`…)
// with their output under `└`, and a turn ends with `Worked for 4s • 9:14 PM`. The input box
// at the bottom is also a `›` line (`Ask Codex to do anything`, or text typed but not sent):
// a prompt counts only when a `•` line follows it before the next `›`.
const CODEX_TOOL = /^•\s+(Ran|Explored|Called|Edited|Read|Searched|Updated Plan|Proposed|Added|Deleted|Wrote|Listed|Web search|Viewed|Created)\b/;
export function parseCodexMessage(text) {
  const lines = (text ?? "").replace(/\r/g, "").split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0 && start < 0; i--) {
    const m = /^›\s+(\S.*)$/.exec(lines[i]);
    if (!m || /^Ask Codex to do anything/.test(m[1])) continue;
    for (let j = i + 1; j < lines.length && !/^›/.test(lines[j]); j++) if (/^•\s/.test(lines[j])) { start = i; break; }
  }
  if (start < 0) return { message: "", hasQuestion: false };
  const out = [];
  let skipping = false;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^›/.test(l) || /^\s+Worked for\s/.test(l)) break;
    if (/^\s*[⚠■]/.test(l)) continue;
    if (/^•\s/.test(l)) {
      skipping = CODEX_TOOL.test(l);
      if (!skipping) out.push(l.replace(/^•\s+/, "").trimEnd());
      continue;
    }
    if (skipping) continue;
    out.push(l.replace(/^\s{2}/, "").trimEnd());
  }
  const message = out.join("\n").trim();
  return { message, hasQuestion: /\?(\s|$)/.test(message) };
}

// The agent's own words since the person's last prompt, without tool lines and the
// "✻ done" footer: what a finished turn said. hasQuestion is the cheap pre-filter.
// `app` (the terminal's status report) picks the screen format; without it, Claude Code's
// is tried first and Codex's when that finds no prompt.
export function parseLastMessage(text, app = null) {
  if (app === "codex") return parseCodexMessage(text);
  const r = parseClaudeMessage(text);
  return r.message || app ? r : parseCodexMessage(text);
}

const TOOL_LINE = /^[⏺•]\s+(Write|Read|Bash|Edit|Grep|Glob|Update|Search|Task|Agent)\(/;
// "⏺ Agent "…" finished · 1m 45s": Claude Code's notice that a background agent ended, not agent text.
const STATUS_LINE = /^[⏺●•]\s+.*\bfinished · \d/;

// The turns the agent has finished since the person last sent a prompt, oldest first. Background
// wake-ups print their own "✻ … done" footer without a new prompt, so one prompt can be followed
// by several turns; only the last is what the agent said most recently, but an earlier one may
// hold a question nobody has answered yet.
export function parseClaudeMessages(text) {
  const lines = (text ?? "").replace(/\r/g, "").split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (sentPrompt(lines, i)) { start = i; break; }
  // A long run (background agents) pushes the last prompt out of the lines read; the whole
  // window is then since that prompt. Only for a Claude Code screen: it prints agent text as "⏺".
  if (start < 0 && !lines.some((l) => /^⏺\s/.test(l))) return [];
  // "✻ Baked for 2m · done", and "✻ Waiting for 4 background agents to finish": with background
  // work running Claude Code prints the second where the first would go, and the turn is over.
  const FOOTER = /^[✻✢✶✽*]\s.*·\s*(done|idle)|^[✻✢✶✽*]\s+Waiting for \d+ background/;
  // Skip the prompt's own continuation lines up to the agent's first line. A pasted prompt has
  // blank and unindented lines of its own, so indentation alone does not mark where it ends.
  let i = start + 1;
  while (i < lines.length && !/^[⏺●•]\s/.test(lines[i]) && !FOOTER.test(lines[i]) && !RULE.test(lines[i]) && !/^❯/.test(lines[i])) i++;
  let end = lines.length;
  for (let k = i; k < lines.length; k++) if (RULE.test(lines[k]) || /^❯/.test(lines[k])) { end = k; break; }
  // Each chunk runs up to a footer. Text after the last footer is a recap ("※ recap: …"), which
  // belongs to no turn, unless the agent printed there: a background agent that finished after
  // "✻ Waiting for N background agents" wakes the turn, and its output has no footer of its own.
  const chunks = [];
  let from = i;
  for (let k = i; k < end; k++) if (FOOTER.test(lines[k])) { chunks.push([from, k]); from = k + 1; }
  if (!chunks.length) chunks.push([i, end]);
  else if (lines.slice(from, end).some((l) => /^[⏺●•]\s/.test(l) && !TOOL_LINE.test(l) && !STATUS_LINE.test(l))) chunks.push([from, end]);
  return chunks.map(([a, z]) => {
    const out = [];
    let skipDialog = false;
    for (let k = a; k < z; k++) {
      const l = lines[k];
      if (/^\s*(⎿|Searched for|Read \d|Ran \d|Listed \d|Wrote \d|Edited \d)/.test(l)) continue;
      // A dialog the person answered or declined leaves "⏺ User declined to answer questions" and
      // the questions under it on screen: not something the agent is asking now.
      if (/^[⏺●]\s+User (declined|answered)/.test(l)) { skipDialog = true; continue; }
      if (skipDialog && /^\s{2,}/.test(l)) continue;
      skipDialog = false;
      if (TOOL_LINE.test(l)) continue;
      out.push(l.replace(/^[⏺•]\s+/, "").trimEnd());
    }
    const message = out.join("\n").trim();
    return { message, hasQuestion: /\?(\s|$)/.test(message) };
  });
}

// True when the agent has said its piece and is only waiting on background work: the last footer
// is "✻ Waiting for N background …" and the agent printed nothing after it. Herdr reports such a
// terminal as working, so the engine reads its screen instead of waiting for it to go idle.
export function isWaiting(text) {
  const lines = (text ?? "").replace(/\r/g, "").split("\n");
  // From the bottom up: the input box and the status rows under it are indented or not agent output.
  for (let k = lines.length - 1; k >= 0; k--) {
    if (/^[✻✢✶✽*]\s+Waiting for \d+ background/.test(lines[k])) return true;
    if (/^[⏺●•]\s/.test(lines[k]) || /^[✻✢✶✽*]\s/.test(lines[k])) return false;
  }
  return false;
}

// True when Claude Code's live spinner is the agent's last line ("✽ Flummoxing… (24s · ↓ 1.4k tokens)"):
// a turn is in progress. A "· done" footer and "Waiting for N background" are not spinners.
export function spinnerOnScreen(text) {
  const lines = (text ?? "").replace(/\r/g, "").split("\n");
  for (let k = lines.length - 1; k >= 0; k--) {
    if (sentPrompt(lines, k)) return false;
    if (/^[✻✢✶✽*·]\s+\S[^(]*…\s*\(/.test(lines[k]) && !/·\s*done\b|Waiting for \d+ background/.test(lines[k])) return true;
    if (/^[⏺●•]\s/.test(lines[k]) || /^[✻✢✶✽*]\s/.test(lines[k])) return false;
  }
  return false;
}

// True when the screen shows a finished turn: the agent's last line is a "✻ … · done" footer, with
// no prompt sent after it. Claude Code ends a turn that way while a background shell it started is
// still running, and Herdr keeps reporting that terminal as working ("1 shell still running").
export function endedOnScreen(text) {
  const lines = (text ?? "").replace(/\r/g, "").split("\n");
  for (let k = lines.length - 1; k >= 0; k--) {
    if (sentPrompt(lines, k)) return false;
    if (/^[✻✢✶✽*]\s.*·\s*done\b/.test(lines[k])) return true;
    if (/^[⏺●•]\s/.test(lines[k]) || /^[✻✢✶✽*]\s/.test(lines[k])) return false;
  }
  return false;
}

// The most recent turn: what a finished turn said.
export function parseClaudeMessage(text) {
  return parseClaudeMessages(text).at(-1) ?? { message: "", hasQuestion: false };
}
