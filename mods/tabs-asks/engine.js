// Detection and understanding. Runs inside the tab bar mod because that copy is always
// shown, so asks are found and counted before the panel is ever opened. The screen and
// report parsers live in parse.js (no Herdr import), so they can be tested with plain Node.
import { terminals, agents, focused, hc, exec, notify, closeOverlay, appHome } from "herdr";
import { readState, update, hash, statusOf, reportOf, msgOf, agentName, wizardOn, declinedOn, logAnswer, MAX_ASKS, KEEP_MS } from "./state.js";
import { SCHEMA, normalize, parseScreen, parseReport, parseLastMessage, parseClaudeMessages, isWaiting, endedOnScreen, spinnerOnScreen } from "./parse.js";
export { SCHEMA, normalize, parseScreen, parseReport, parseLastMessage, parseClaudeMessage, parseCodexMessage } from "./parse.js";
const MAX_CHECKED = 300;
// Bumped by hand when the engine changes, so asks.log names the build that is running.
const ENGINE_BUILD = "2026-12-09 same-as";
const TOAST_MS = 24 * 3600 * 1000;
const TOAST_CLOSES = new Set(["sending", "delivered", "dismissed"]);
const PEEK_MS = 10000;
const REREAD_MS = 5000;
// The card shown when neither the Claude Code nor the Codex CLI is on the machine.
export const NOTICE_ID = "notice:no-classifier";
export const NOTICE_TEXT = "Asks reads plain-text questions with the Claude Code or Codex CLI, and neither is on this machine. Only those two agents are supported for now; dialogs still work. More agents are coming: ask for yours at github.com/sachin-philip/herdr-agent-ask/issues.";
const noticeAsk = (now) => ({ id: NOTICE_ID, notice: true, address: null, pane: null, space: null, space_name: "", agent: "Asks", program: null, app: null, cwd: null, turn: 0, msg: "",
  detected_at: now, state: "pending", kind: "NOTICE", question: NOTICE_TEXT, options: [], recommended: null, context: "", raw: "", source: "none", confidence: 1, enriched: true,
  answer: null, answered_at: null, error: null, note: null });
const one = (s) => (s ?? "").replace(/\s+/g, " ").trim();
// A prose question (answered by a message, not a key) outlives its turn: when the terminal moves
// on, the card stays waiting, and an answer from it goes to the agent as a new message.
const prose = (a) => a.delivery === "send" && !a.stopped;
const movedOn = (a, now) => { a.moved_on ??= now; a.note = "Terminal moved on"; delete a.gone_since; };

export class Engine {
  constructor() { this.config = null; this.peeked = new Map(); this.settled = new Map(); this.enriching = new Set(); this.notified = new Set(); this.checking = new Set(); this.toasts = new Map(); this.started = false; }

  // Called every two seconds and from render: agents() is live, so a blocked agent is seen at once.
  tick(cx) {
    const now = Date.now();
    const live = terminals().filter((t) => t.state === "live");
    const byAddress = new Map(live.map((t) => [t.address, t]));
    const list = agents();
    const fresh = [], stopped = [], toCheck = [], toPeek = [], healed = [];
    update((s) => {
      for (const t of live) {
        if (statusOf(t) !== "blocked") continue;
        const msg = msgOf(t);
        const id = `${t.address}:${t.turn ?? 0}:${hash(msg)}`;
        const known = s.asks.find((a) => a.id === id);
        if (known) {
          // Marked stale while the dialog is in fact still up (a reload, a slow report): bring it back.
          if (known.state === "stale") { known.state = "pending"; known.note = null; delete known.ended_at; }
          continue;
        }
        for (const a of s.asks) if (a.address === t.address && a.state === "pending") { if (prose(a)) movedOn(a, now); else { a.state = "stale"; a.note = "Resolved in terminal"; a.ended_at = now; } }
        const agent = list.find((x) => x.address === t.address) ?? null;
        const report = reportOf(t), parsed = parseReport(report);
        const ask = {
          id, address: t.address, pane: agent?.pane ?? null, space: agent?.space ?? t.labels?.["herdr.space"] ?? null,
          space_name: agent?.space_name ?? (t.labels?.where ?? "").split(" / ")[0] ?? "",
          agent: agentName(agent, t), program: agent?.program ? { key: agent.program.key, name: agent.program.name, icon: agent.program.icon, tint: agent.program.tint } : null,
          app: report?.app ?? agent?.app ?? null, cwd: t.cwd ?? null, turn: t.turn ?? 0, msg,
          detected_at: now, state: "pending",
          kind: parsed?.kind ?? "UNCLEAR", question: parsed?.question ?? "", options: parsed?.options ?? [], recommended: parsed?.recommended ?? null,
          context: "", raw: "", source: parsed?.source ?? "none", confidence: parsed ? 1 : 0, enriched: false,
          answer: null, answered_at: null, error: null, note: null,
        };
        // A logged-out agent: the report says it all, there is no dialog to read.
        if (ask.kind === "STOPPED") ask.enriched = true;
        s.asks.unshift(ask);
        fresh.push(ask);
      }
      // A turn that stopped on an error the agent reports (no connection, the API down): one
      // card per (terminal, turn) with Continue, which sends "continue" as a message.
      for (const t of live) {
        if (statusOf(t) !== "error") continue;
        const id = `${t.address}:e:${t.turn ?? 0}`;
        if (s.asks.some((a) => a.id === id)) continue;
        for (const a of s.asks) if (a.address === t.address && a.state === "pending") { if (prose(a)) movedOn(a, now); else { a.state = "stale"; a.note = "Resolved in terminal"; a.ended_at = now; } }
        const agent = list.find((x) => x.address === t.address) ?? null;
        const ask = {
          id, address: t.address, pane: agent?.pane ?? null, space: agent?.space ?? t.labels?.["herdr.space"] ?? null,
          space_name: agent?.space_name ?? (t.labels?.where ?? "").split(" / ")[0] ?? "",
          agent: agentName(agent, t), program: agent?.program ? { key: agent.program.key, name: agent.program.name, icon: agent.program.icon, tint: agent.program.tint } : null,
          app: reportOf(t)?.app ?? agent?.app ?? null, cwd: t.cwd ?? null, turn: t.turn ?? 0, msg: msgOf(t),
          detected_at: now, state: "pending", delivery: "send", stopped: true,
          kind: "STOPPED", question: one(msgOf(t)) || "Stopped on an error", options: [{ n: 1, label: "Continue", send: "continue", detail: "" }], recommended: null,
          context: "", raw: "", source: "report", confidence: 1, enriched: true,
          answer: null, answered_at: null, error: null, note: null,
        };
        s.asks.unshift(ask);
        stopped.push(ask);
      }
      // Right after a reload terminals() can be empty or without reports for a moment: a card
      // goes stale only when its dialog has been gone for 3 s, and never while nothing is listed.
      if (live.length) for (const a of s.asks) {
        if (a.notice) continue;
        const t = byAddress.get(a.address);
        const st = statusOf(t);
        // An answer the panel gave up on (no reaction in time) was often just held by hc until
        // the terminal went quiet: once the agent moves on, it was delivered after all.
        if (a.state === "failed") {
          if (!t) { a.state = "stale"; a.note = "Agent closed"; a.ended_at = now; continue; }
          // Only a turn that moved on means the answer landed. A dialog that merely closed may
          // have been cancelled in the terminal: that card is resolved there, not delivered.
          if (a.sent_turn != null && (t.turn ?? 0) > a.sent_turn) { a.state = "delivered"; a.answered_at = now; a.error = null; a.note = "Picked up late"; healed.push(a); continue; }
          if (a.delivery !== "send" && !(st === "blocked" && msgOf(t) === a.msg)) { a.state = "stale"; a.note = "Resolved in terminal"; a.ended_at = now; continue; }
          if (now - (a.sent_at ?? a.detected_at) > 10 * 60 * 1000) { a.state = "stale"; a.note = "Not delivered"; a.ended_at = now; }
          continue;
        }
        if (a.state === "sending") continue;
        if (a.state !== "pending") continue;
        if (a.moved_on) { if (!t) { a.state = "stale"; a.note = "Agent closed"; a.ended_at = now; } continue; }
        const gone = !t ? "Agent closed"
          : a.stopped ? (st === "error" && (t.turn ?? 0) === (a.turn ?? 0) ? null : "Continued in terminal")
          : a.waiting ? null
          : a.delivery === "send" ? ((st === "idle" || st === "done") && (t.turn ?? 0) === (a.turn ?? 0) ? null : "Answered in terminal")
          : st !== "blocked" || msgOf(t) !== a.msg ? "Resolved in terminal" : null;
        if (!gone) { delete a.gone_since; continue; }
        a.gone_since ??= now;
        if (now - a.gone_since >= 3000) { if (t && prose(a)) movedOn(a, now); else { a.state = "stale"; a.note = gone; a.ended_at = now; delete a.gone_since; } }
      }
      // Finished turns: a turn the agent ended in prose may still be a question for the person.
      // Each (address, turn) is checked once; the first pass skips turns already idle when we started.
      s.checked ??= [];
      const checked = new Set(s.checked);
      if (this.config && this.config.trailing_questions !== false && this.config.classify !== "off") for (const t of live) {
        const st = statusOf(t);
        // Herdr reports a Claude Code that has asked its question and is only waiting on background
        // agents or shells as working, so it never goes idle: read its screen now and then instead.
        // terminals() has no `agent` field: the app is in the report.
        if (st === "working" && (reportOf(t)?.app ?? t.agent) === "claude-code" && this.started && now - (this.peeked.get(t.address) ?? 0) >= PEEK_MS) { this.peeked.set(t.address, now); toPeek.push(t); continue; }
        if (st !== "done" && st !== "idle") continue;
        const key = `${t.address}:p:${t.turn ?? 0}`;
        if (checked.has(key) || s.asks.some((a) => a.id === key)) continue;
        checked.add(key); s.checked.push(key);
        if (!this.started && st === "idle") continue;
        toCheck.push(t);
      }
      if (s.checked.length > MAX_CHECKED) s.checked = s.checked.slice(-MAX_CHECKED);
      // The same ask again from the same terminal (same question, or the same agent message under it):
      // the newest copy stays, older ones still waiting or stale are dismissed, which closes their toasts.
      const seen = new Set();
      for (const a of [...s.asks].sort((x, y) => (y.detected_at ?? 0) - (x.detected_at ?? 0))) {
        if (a.notice || a.state === "dismissed") continue;
        const keys = [one(a.question).toLowerCase(), one(a.raw)].filter(Boolean).map((k, i) => `${a.address}\u0000${i}\u0000${k}`);
        if (keys.some((k) => seen.has(k)) && (a.state === "pending" || a.state === "stale")) { a.state = "dismissed"; a.note = "Replaced by a newer copy"; a.ended_at = now; continue; }
        for (const k of keys) seen.add(k);
      }
      // Waiting cards stay until answered or dismissed, however many there are; the rest are cut to
      // the newest MAX_ASKS and kept for KEEP_MS.
      const open = (a) => a.state === "pending" || a.state === "sending";
      const rest = s.asks.filter((a) => !open(a) && now - (a.ended_at ?? a.answered_at ?? a.detected_at) < KEEP_MS).slice(0, MAX_ASKS);
      const kept = new Set(rest);
      s.asks = s.asks.filter((a) => open(a) || kept.has(a));
    });
    // One line per load (a save reloads the mod), so asks.log shows which build is running.
    if (this.config && !this.started) this.debug(`engine started (${ENGINE_BUILD})`);
    if (this.config) this.started = true;
    this.retractToasts();
    for (const a of healed) logAnswer(a, this.config, a.answered_at, "picked up late");
    for (const t of toCheck) this.checkTurn(t, list.find((x) => x.address === t.address) ?? null, cx);
    for (const t of toPeek) this.checkTurn(t, list.find((x) => x.address === t.address) ?? null, cx, true);
    for (const ask of stopped) if (this.config?.toast && this.toastable(ask.address)) this.toast(ask, `${ask.agent} stopped`, ask.question);
    for (const ask of fresh) {
      if (ask.kind !== "STOPPED") this.enrich(ask.id, cx);
      if (this.config?.toast !== false && !this.notified.has(ask.id) && this.toastable(ask.address)) {
        this.notified.add(ask.id);
        this.toast(ask, `${ask.agent} is asking`, ask.question || "needs your input");
      }
    }
  }

  // Read the screen for numbering, the question line and context; ask a model only when the
  // report said nothing usable (another agent, or an unknown report).
  enrich(id, cx) {
    if (this.enriching.has(id)) return;
    this.enriching.add(id);
    cx.spawn(async (cx) => {
      try {
        const ask = readState().asks.find((a) => a.id === id);
        if (!ask) return;
        let screen = null;
        try {
          const r = await hc(["read", ask.address, "--json"]);
          if (r.code === 0) screen = JSON.parse(r.stdout);
        } catch {}
        const text = screen?.text ?? "";
        const parsed = parseScreen(text);
        const patch = { raw: text.split("\n").slice(-40).join("\n").slice(-3000), context: parsed.context, enriched: true };
        const tabs = wizardOn(text);
        if (tabs) {
          // Several questions in one dialog: the report only knows the first, so no option on the
          // card would be safe to press. The card says so and opens the terminal.
          Object.assign(patch, { kind: "DECISION", wizard: true, options: [], recommended: null,
            question: `${tabs.length} questions in one dialog: ${tabs.join(" · ")}. Answer them in the terminal.` });
          update((s) => { const a = s.asks.find((x) => x.id === id); if (a) Object.assign(a, patch); });
          return;
        }
        if (ask.source === "report") {
          // Keep the report's words; take the screen's numbering, question line and details when they line up.
          if (ask.options.length && parsed.options.length >= ask.options.length && ask.options.every((o, i) => parsed.options[i].label.startsWith(o.label.slice(0, 12)))) {
            patch.options = ask.options.map((o, i) => ({ ...o, n: parsed.options[i].n, detail: parsed.options[i].detail }));
          } else if (!ask.options.length && parsed.options.length) {
            patch.options = parsed.options;
          }
          if (parsed.question && ask.kind === "APPROVAL") patch.question = `${parsed.question} ${ask.question}`.trim();
        } else if (parsed.options.length) {
          patch.options = parsed.options; patch.source = "screen"; patch.confidence = 0.7;
          patch.kind = parsed.options.some((o) => /^yes\b/i.test(o.label)) && parsed.options.some((o) => /^no\b/i.test(o.label)) ? "APPROVAL" : "DECISION";
          if (parsed.question) patch.question = parsed.question;
        }
        if (this.config?.classify !== "off" && (this.config?.classify === "always" || (ask.source !== "report" && !patch.options?.length))) {
          const model = await this.classify(text, ask);
          if (model) {
            const seen = model.options.filter((o) => text.includes(o));
            if (seen.length === model.options.length && model.confidence >= 0.6) {
              patch.kind = model.kind; patch.question = model.question || patch.question || ask.question; patch.context = model.context || patch.context;
              if (!patch.options?.length && !ask.options.length) patch.options = model.options.map((label, i) => ({ n: parsed.options[i]?.n ?? i + 1, label, detail: "" }));
              patch.recommended = model.recommended; patch.source = patch.source === "screen" ? "screen+model" : "model"; patch.confidence = model.confidence;
            } else if (ask.source !== "report") { patch.kind = "UNCLEAR"; }
          }
        }
        if (patch.kind !== "UNCLEAR" && !(patch.options?.length ?? ask.options.length) && (patch.kind ?? ask.kind) !== "QUESTION" && ask.source !== "report") patch.kind = "UNCLEAR";
        update((s) => { const a = s.asks.find((x) => x.id === id); if (a) Object.assign(a, patch); });
      } finally { this.enriching.delete(id); cx.notify(); }
    });
  }

  // A toast stays up until its card is answered from Asks or dismissed (or the toast is clicked).
  // A card gone stale because the terminal moved on keeps its toast: the question is still worth
  // reading. notify() treats timeout: null as its 5 s default, so the timeout is a day.
  toast(ask, title, body) {
    const id = notify({ title, body, level: "warning", timeout: TOAST_MS, action: { name: "tabs-asks.open" } });
    if (!id) return;
    // On the card too, so the panel closes it the moment the card is acted on, and a reload keeps it.
    this.toasts.set(ask.id, id);
    update((s) => { const a = s.asks.find((x) => x.id === ask.id); if (a) a.toast = id; });
  }
  retractToasts() {
    const closed = new Set();
    const close = (id) => { if (closed.has(id)) return; closed.add(id); try { closeOverlay(id); } catch (e) { this.debug(`close toast ${id}: ${e?.message ?? e}`); } };
    const asks = readState().asks;
    const states = new Map(asks.map((a) => [a.id, a.state]));
    for (const [askId, id] of this.toasts) {
      const st = states.get(askId);
      if (st && !TOAST_CLOSES.has(st)) continue;
      this.toasts.delete(askId);
      close(id);
    }
    // Toasts posted before a reload are known only from their cards.
    const done = asks.filter((a) => a.toast && TOAST_CLOSES.has(a.state));
    if (!done.length) return;
    for (const a of done) close(a.toast);
    update((s) => { for (const a of s.asks) if (a.toast && TOAST_CLOSES.has(a.state)) delete a.toast; });
  }
  // A toast for the terminal the person is looking at is noise unless `notify_when_focused` says otherwise.
  toastable(address) { return this.config?.notify_when_focused === true || focused()?.terminal !== address; }

  // With `debug: true` in asks.json, one line per step goes to ~/.config/herdr-app/asks.log.
  debug(line) {
    if (!this.config?.debug) return;
    exec("sh", ["-c", 'printf "%s %s\n" "$(date +%H:%M:%S)" "$1" >> "$2"', "asks", String(line).slice(0, 600), `${appHome()}/asks.log`]).catch(() => {});
  }

  // `tabs-asks.recheck`: forget the finished-turn checks for every live agent's current
  // turn, so the next tick reads those turns again (after a rule change, or a miss).
  recheck() {
    const live = terminals().filter((t) => t.state === "live");
    const keys = new Set(live.map((t) => `${t.address}:p:${t.turn ?? 0}`));
    update((s) => {
      s.checked = (s.checked ?? []).filter((k) => !keys.has(k));
      s.asks = s.asks.filter((a) => !(keys.has(a.id) && a.state !== "delivered"));
    });
    this.debug(`recheck ${[...keys].join(" ")}`);
  }

  // Read the finished turn; if it ends asking the person something, make a QUESTION card.
  // `peek`: the terminal is still "working" (background agents). Its screen is read and the turn
  // only checked when it ends in "✻ Waiting for N background …"; the question's text names the
  // check (`:w:<hash>`), since the turn number does not change while the agent waits.
  checkTurn(t, agent, cx, peek = false) {
    let key = `${t.address}:p:${t.turn ?? 0}`;
    const guard = peek ? `${t.address}:peek` : key;
    if (this.checking.has(guard)) return;
    this.checking.add(guard);
    cx.spawn(async (cx) => {
      try {
        const app = reportOf(t)?.app ?? agent?.app ?? null;
        const read = async () => {
          const r = await hc(["read", t.address, "--json", "--lines", "100"]);
          if (r.code !== 0) { this.debug(`${key} read failed: ${r.stderr}`); return null; }
          const text = JSON.parse(r.stdout).text ?? "";
          // Newest turn first. A turn the engine never saw finish (a wake-up started right after it)
          // may hold a question nobody has answered; at most three turns are tried.
          const last = parseLastMessage(text, app);
          const turns = app === "codex" ? [last] : parseClaudeMessages(text).reverse().filter((m) => m.hasQuestion).slice(0, 3);
          if (!turns.length) turns.push(last);
          return { text, turns };
        };
        let got = await read();
        if (!got) return;
        // A finished turn whose first read has no question is read once more a little later, while the
        // terminal is still on that turn: the screen can be briefly wrong (2026-12-09 12:54, 205 chars
        // and no question read from a turn that ended asking one; the same screen parsed whole later).
        if (!peek && !got.turns[0].hasQuestion) {
          await new Promise((res) => cx.timer.after(REREAD_MS, () => res()));
          const now = terminals().find((x) => x.address === t.address && x.state === "live");
          const st = statusOf(now);
          if (now && (now.turn ?? 0) === (t.turn ?? 0) && (st === "done" || st === "idle")) {
            const again = await read();
            if (again) { this.debug(`${key} reread: ${again.turns[0].message.length} chars, question=${again.turns[0].hasQuestion}`); got = again; }
          }
        }
        const { text, turns } = got;
        // A card made while the agent waited on background work stays up until its question leaves
        // the screen (the person answered in the terminal); wake-ups do not end it.
        const onScreen = new Set(turns.filter((m) => m.hasQuestion).map((m) => m.message.slice(-3000)));
        update((s) => { for (const a of s.asks) if (a.waiting && !a.moved_on && a.address === t.address && a.state === "pending" && !onScreen.has(a.raw)) movedOn(a, Date.now()); });
        if (peek) {
          // Background agents print "Waiting for N background"; a background shell leaves a done footer
          // while the report says "N shell(s) still running" (or "N monitor(s) still running" for a Monitor tool).
          const shells = /\b\d+ (?:shells?|monitors?) still running\b/.test(msgOf(t)) && endedOnScreen(text);
          // Neither marker is reliable: a short turn ends with no footer, and background tasks keep the
          // terminal "working" with an empty msg (cg-libxml2 t27, 2026-12-17 15:07: no card). So a turn
          // also counts as ended when its last message ends in the question, no spinner is live, and
          // that message is the same as at the previous peek (PEEK_MS earlier): the output stopped.
          const last = parseClaudeMessages(text).at(-1);
          const lastHash = last?.hasQuestion ? hash(last.message.slice(-3000)) : null;
          const prev = this.settled.get(t.address);
          this.settled.set(t.address, lastHash);
          // A status msg naming live work ("Reading files") means the turn is still going.
          const idleMsg = !msgOf(t) || /\bstill running\b/.test(msgOf(t));
          const stopped = lastHash != null && prev === lastHash && idleMsg && !spinnerOnScreen(text);
          const why = isWaiting(text) ? "background agents" : shells ? "background shell" : stopped ? "output stopped" : null;
          if (!why || !turns[0].hasQuestion) return;
          key = `${t.address}:w:${hash(turns[0].message.slice(-3000))}`;
          let seen = false;
          update((s) => { s.checked ??= []; if (s.checked.includes(key) || s.asks.some((a) => a.id === key)) seen = true; else s.checked.push(key); });
          if (seen) return;
          this.debug(`${key} peek: ${why}, turn ended on screen`);
        }
        let message = "", model = null, replaces = [];
        for (const turn of turns) {
          this.debug(`${key} message ${turn.message.length} chars, question=${turn.hasQuestion}`);
          if (!turn.hasQuestion || turn.message.length < 8) continue;
          // Not questions for the person: a login prompt or an API error the agent printed.
          if (/API Error|Please run \/login|rate limit/i.test(turn.message)) { this.debug(`${key} skipped: error text`); continue; }
          // The same question seen again after a wake-up is the card already on screen.
          const raw = turn.message.slice(-3000);
          if (readState().asks.some((a) => a.address === t.address && (a.state === "pending" || a.state === "sending") && a.raw === raw)) { this.debug(`${key} skipped: card already open`); return; }
          const open = readState().asks.filter((a) => a.address === t.address && a.delivery === "send" && !a.stopped && (a.state === "pending" || a.state === "stale"))
            .sort((x, y) => (y.detected_at ?? 0) - (x.detected_at ?? 0)).slice(0, 8);
          const m = normalize(await this.classify(turn.message, { app, program: agent?.program, msg: "" }, "message", open.map((a) => a.question)));
          replaces = (Array.isArray(m?.same_as) ? m.same_as : []).map((i) => open[i]?.id).filter(Boolean);
          this.debug(`${key} model: ${JSON.stringify(m)}`);
          if (m && m.asks && m.confidence >= 0.6) { message = turn.message; model = m; break; }
        }
        if (!model) return;
        const now = Date.now();
        const ask = {
          id: key, address: t.address, pane: agent?.pane ?? null, space: agent?.space ?? t.labels?.["herdr.space"] ?? null,
          space_name: agent?.space_name ?? (t.labels?.where ?? "").split(" / ")[0] ?? "",
          agent: agentName(agent, t), program: agent?.program ? { key: agent.program.key, name: agent.program.name, icon: agent.program.icon, tint: agent.program.tint } : null,
          app: reportOf(t)?.app ?? agent?.app ?? null, cwd: t.cwd ?? null, turn: t.turn ?? 0, msg: "",
          detected_at: now, state: "pending", delivery: "send",
          kind: "QUESTION", question: model.question, options: model.options.map((label, i) => ({ n: i + 1, label, detail: "" })), recommended: model.recommended,
          questions: (model.questions ?? []).map((q) => ({ text: q.text, options: q.options.map((label, i) => ({ n: i + 1, label, detail: "" })), recommended: q.recommended })),
          context: model.context, raw: message.slice(-3000), source: "model", confidence: model.confidence, enriched: true,
          answer: null, answered_at: null, error: null, note: null, waiting: peek,
        };
        let added = false;
        update((s) => {
          if (s.asks.some((a) => a.id === key)) return;
          s.asks.unshift(ask); added = true;
          for (const a of s.asks) if (replaces.includes(a.id) && (a.state === "pending" || a.state === "stale")) { a.state = "dismissed"; a.note = "Replaced by a newer copy"; a.ended_at = now; }
        });
        if (added && replaces.length) { this.debug(`${key} replaces ${replaces.join(", ")}`); this.retractToasts(); }
        if (added && this.config?.toast && this.toastable(t.address)) this.toast(ask, `${ask.agent} is asking`, ask.question);
      } catch (e) { this.debug(`${key} check failed: ${e?.message ?? e}`); }
      finally { this.checking.delete(guard); cx.notify(); }
    });
  }

  // `open`: questions this terminal asked earlier that are still on a card, newest first. The model says
  // which of them the message asks again, so a re-asked question replaces its older card.
  async classify(text, ask, mode = "dialog", open = []) {
    const prompt = mode === "message" ? [
      "A coding agent just finished a turn and printed this message to the person. Decide whether it is waiting on an answer. Return JSON only.",
      "asks: true only if the agent needs the person to decide, confirm or tell it something before it can usefully continue (a real question, a choice, a go-ahead). false for rhetorical questions, offers like 'let me know if you want X', summaries, or finished work.",
      "kind: QUESTION when asks is true, else UNCLEAR.",
      "question: the thing being asked, under 160 characters, in the person's language, no preamble. If the message asks several separate questions, summarise what they are about, e.g. '9 questions before scaffolding: backend, first user, stack…'.",
      "questions: when the message asks several separate questions, one entry per question, in order: text = the question in its own words (no numbering); options = the alternatives the message lists under THAT question, as short labels in its own words, in order, empty if it gives none; recommended = 0-based index of the one the agent says it prefers, else null. Empty array for a single question.",
      "options: alternatives the message offers as answers to ONE question (A or B, yes or no, a list of candidates), as short labels in its own words, in order. A list of questions is never options. Empty if it asks open-endedly or asks several questions. Never invent.",
      "recommended: 0-based index of the option the agent said it prefers, else null.",
      "context: under 120 characters, past tense, what the agent did this turn.",
      "confidence: 0 to 1.",
      ...(open.length ? [
        "Questions this agent asked earlier that nobody has answered yet, numbered from 0:",
        ...open.map((q, i) => `${i}. ${one(q)}`),
        "same_as: the numbers of those earlier questions that this message asks again: the same request, even if worded differently or with updated details. Empty if none, or if the message asks something new.",
      ] : ["same_as: always empty here."]),
      `Agent program: ${ask.app ?? ask.program?.name ?? "unknown"}.`,
      "Message:", "```", text.slice(-6000), "```",
    ].join("\n") : [
      "You classify a dialog a coding agent shows a person in its terminal. Return JSON only.",
      "kind: APPROVAL = a permission or confirmation gate; DECISION = enumerated options to choose from; QUESTION = open-ended; UNCLEAR = anything else or no dialog.",
      "question: what is being asked, under 160 characters, in the person's language, no preamble.",
      "options: copied verbatim from the screen, in order, without their numbers. Never invent, merge or reorder. Empty if none.",
      "questions: always empty here.",
      "recommended: 0-based index of an option the agent itself marked recommended, else null.",
      "context: under 120 characters, past tense, what the agent was doing when it stopped.",
      "confidence: 0 to 1.",
      "same_as: always empty here.",
      `Agent program: ${ask.app ?? ask.program?.name ?? "unknown"}. Status report: ${JSON.stringify(ask.msg)}.`,
      "Screen (last lines):", "```", text.split("\n").slice(-45).join("\n").slice(-6000), "```",
    ].join("\n");
    const backend = await this.backend();
    if (!backend) { this.debug("no classifier: neither claude nor codex is on PATH"); return null; }
    try {
      const o = backend === "codex" ? await this.askCodex(prompt) : await this.askClaude(prompt);
      return o && Array.isArray(o.options) ? o : null;
    } catch (e) { this.debug(`${backend} threw: ${e?.message ?? e}`); return null; }
  }

  // Which CLI runs the classifier: `classifier` in asks.json (`claude` or `codex`), or `auto`:
  // claude when installed, else codex, else nothing (and a one-time notice asking for an issue
  // so another agent's CLI can be added). Looked up once; reset when the config is reloaded.
  async backend() {
    const want = this.config?.classifier ?? "auto";
    if (want === "claude") return "claude";
    if (want === "codex") return (await this.codexBin()) ? "codex" : null;
    if (this._backend !== undefined) return this._backend;
    const r = await exec("sh", ["-c", "command -v claude >/dev/null 2>&1 && echo claude"]);
    this._backend = r.code === 0 && /claude/.test(r.stdout) ? "claude" : (await this.codexBin()) ? "codex" : null;
    this.debug(`classifier: ${this._backend ?? "none"}`);
    // Neither CLI: say so where the person looks, as a card in every space (once; Dismiss keeps
    // it away). The card goes by itself once a CLI turns up.
    const now = Date.now(), found = this._backend;
    update((s) => {
      const has = s.asks.some((a) => a.id === NOTICE_ID);
      if (!found && !has) s.asks.unshift(noticeAsk(now));
      if (found && has) s.asks = s.asks.filter((a) => a.id !== NOTICE_ID);
    });
    return this._backend;
  }

  // The newest codex on this machine: Codex's own installer leaves an older copy in
  // ~/.local/bin that can sit first on PATH, and old versions reject newer model names.
  async codexBin() {
    if (this._codex !== undefined) return this._codex;
    const r = await exec("sh", ["-c", 'for b in "$(command -v codex 2>/dev/null)" /opt/homebrew/bin/codex /usr/local/bin/codex "$HOME/.local/bin/codex" "$HOME/.codex/bin/codex"; do [ -n "$b" ] && [ -x "$b" ] && printf "%s %s\n" "$b" "$("$b" --version 2>/dev/null | head -1)"; done']);
    let best = null, bestV = [];
    for (const line of (r.stdout ?? "").split("\n")) {
      const m = /^(\S+) .*?(\d+)\.(\d+)\.(\d+)/.exec(line.trim());
      if (!m) continue;
      const v = [+m[2], +m[3], +m[4]];
      const newer = !best || v[0] > bestV[0] || (v[0] === bestV[0] && (v[1] > bestV[1] || (v[1] === bestV[1] && v[2] > bestV[2])));
      if (newer) { best = m[1]; bestV = v; }
    }
    this._codex = best;
    this.debug(`codex: ${best ?? "none"}${best ? " " + bestV.join(".") : ""}`);
    return best;
  }

  async askClaude(prompt) {
    // Skipping the person's MCP servers and settings cuts the CLI's start from ~4 s to ~1 s;
    // the classifier needs neither (it runs no tools). A login that lives in settings
    // (apiKeyHelper, env) needs them though: on an auth error the call is made once more with
    // settings on, and that is remembered.
    const base = ["-p", "--no-session-persistence", "--model", this.config?.model ?? "haiku", "--output-format", "json", "--json-schema", SCHEMA, "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
    const lean = !this._claudeNeedsSettings;
    let r = await exec("claude", [...base, ...(lean ? ["--setting-sources", ""] : []), prompt]);
    const text = `${r.stderr} ${r.stdout}`;
    if (lean && (r.code !== 0 || /"is_error":\s*true/.test(r.stdout)) && /log ?in|auth|api key|credential|unauthori[sz]ed|401/i.test(text)) {
      this.debug("claude: auth error without settings; retrying with the person's settings on");
      this._claudeNeedsSettings = true;
      r = await exec("claude", [...base, prompt]);
    }
    if (r.code !== 0) { this.debug(`claude exit ${r.code}: ${r.stderr} ${r.stdout.slice(0, 200)}`); return null; }
    const out = JSON.parse(r.stdout);
    if (out.is_error) { this.debug(`claude error: ${String(out.result).slice(0, 200)}`); return null; }
    return out.structured_output ?? (typeof out.result === "string" ? JSON.parse(out.result) : null);
  }

  // `codex exec` with the same schema: the schema goes to a file (that is how codex takes it)
  // and the answer is the last JSON line it prints. stdin is closed, or codex waits on it.
  async askCodex(prompt) {
    const schema = `${appHome()}/asks-schema.json`;
    const model = this.config?.codex_model ? ["-m", this.config.codex_model] : [];
    const bin = await this.codexBin();
    if (!bin) { this.debug("codex: not found"); return null; }
    const r = await exec("sh", ["-c", 'printf "%s" "$1" > "$2" || exit 1; bin="$3"; schema="$2"; prompt="$4"; shift 4; exec "$bin" exec --ephemeral --skip-git-repo-check -s read-only --output-schema "$schema" "$@" "$prompt" < /dev/null', "asks", SCHEMA, schema, bin, prompt, ...model]);
    if (r.code !== 0) { this.debug(`codex exit ${r.code}: ${one(r.stderr).slice(0, 200)} ${one(r.stdout).slice(0, 200)}`); return null; }
    const lines = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"));
    for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch {} }
    this.debug(`codex gave no JSON: ${one(r.stdout).slice(0, 200)}`);
    return null;
  }
}
