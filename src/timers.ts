// Finds the timeouts and timers in a tool call: timeout arguments, defaults the
// agent applies on its own, and sleep/timeout inside shell commands. The web UI
// counts them down from when the call started.

import type { ToolTimer } from "./protocol.ts";

/** Claude Code's own Bash limits, when the env doesn't change them. */
const CLAUDE_BASH_DEFAULT_MS = 120_000;
const CLAUDE_BASH_MAX_MS = 600_000;
const CLAUDE_MONITOR_DEFAULT_MS = 300_000;
const CLAUDE_MONITOR_MAX_MS = 1_800_000;
const CLAUDE_TASK_OUTPUT_DEFAULT_MS = 30_000;
const CLAUDE_TASK_OUTPUT_MAX_MS = 600_000;
const WAKEUP_MIN_MS = 60_000;
const WAKEUP_MAX_MS = 3_600_000;
const MAX_COMMAND_SCAN = 20_000;
const MAX_TIMERS = 8;

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const num = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
};

/** A sleep/timeout duration: 30, 1.5, 10m. Undefined for variables and the like. */
function shellDuration(s: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(s);
  if (!m) return undefined;
  const ms = Number(m[1]) * UNIT_MS[m[2] || "s"];
  return ms > 0 ? ms : undefined;
}

/** Blank out heredoc bodies, comments and quoted text (same length), so words in them don't read as commands. */
function blankQuoted(cmd: string): string {
  const fill = (t: string) => t.replace(/[^\n]/g, "_");
  return cmd
    .replace(/(<<-?\s*(["']?)([A-Za-z_]\w*)\2[^\n]*\n)([\s\S]*?)(\n[ \t]*\3(?=\s|$)|$)/g, (_, head, _q, _tag, body, end) => head.replace(/["']/g, "_") + fill(body) + fill(end))
    .replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?<=^|\s)#[^\n]*/g, (t) => (t === "\\\n" ? "  " : t[0] === "#" ? " ".repeat(t.length) : fill(t)));
}

/** Commands that finish right away, so a sleep after them still starts about when the call does. */
const INSTANT = /^(?:cd|export|set|echo|printf|pwd|true|:|mkdir|date|unset|local|pushd|popd)(?:\s|$)|^[A-Za-z_]\w*=\S*$/;
const PREFIX = /^(?:(?:[A-Za-z_]\w*=\S*|sudo|nohup|exec|time|command|env|then|else|\{|!)\s+)*/;

/** sleep and timeout calls in a shell command. */
export function shellTimers(command: string): ToolTimer[] {
  const out: ToolTimer[] = [];
  // Only statements that run first have a known start time.
  let first = true;
  let loops = 0;
  const parts = blankQuoted(command.slice(0, MAX_COMMAND_SCAN)).split(/(&&|\|\||\|&?|;+|\n|\(|\)|(?<![<>&])&(?![>&]))/);
  for (let i = 0; i < parts.length; i += 2) {
    let stmt = parts[i].trim();
    if (!stmt) continue;
    if (/^(?:while|until|for)\s/.test(stmt)) {
      loops++;
      // The condition of a while/until loop is a command of its own.
      stmt = stmt.replace(/^(?:while|until)\s+/, "");
      first = false;
    }
    if (/^done\b/.test(stmt)) {
      loops = Math.max(0, loops - 1);
      continue;
    }
    stmt = stmt.replace(/^do\s+/, "").replace(PREFIX, "");
    const words = stmt.split(/\s+/);
    if (words[0] === "sleep") {
      let ms = 0;
      for (const w of words.slice(1)) {
        if (/^\d*[<>]/.test(w)) break;
        const d = shellDuration(w);
        if (d === undefined) {
          ms = 0;
          break;
        }
        ms += d;
      }
      // `sleep 5 &` doesn't hold anything up.
      if (ms && parts[i + 1] !== "&") out.push({ kind: loops ? "poll" : "sleep", ms, label: stmt.slice(0, 60), pending: !first || undefined });
    } else if (words[0] === "timeout" || words[0] === "gtimeout") {
      let j = 1;
      while (j < words.length && words[j].startsWith("-")) j += /^(?:-k|-s|--signal|--kill-after)$/.test(words[j]) ? 2 : 1;
      const ms = shellDuration(words[j] ?? "");
      if (ms) out.push({ kind: "timeout", ms, label: `timeout ${words[j]} ${words[j + 1] ?? ""}`.trim().slice(0, 60), pending: !first || undefined });
    }
    if (!INSTANT.test(stmt)) first = false;
  }
  return out;
}

const cap = (ms: number, max: number) => Math.min(ms, max);

/** Timeout-ish arguments of any other tool, with the unit from the name where it says. */
function genericTimers(name: string, args: any): ToolTimer[] {
  const out: ToolTimer[] = [];
  const waits = /wait|sleep/i.test(name);
  for (const [key, v] of Object.entries({ ...(args.options && typeof args.options === "object" ? args.options : {}), ...args })) {
    const n = num(v);
    if (n === undefined) continue;
    const m = /^(timeout|maxwait|waittimeout|wait|sleep|delay|yieldtime|time)(?:in)?(ms|millis|milliseconds|s|secs?|seconds|m|mins?|minutes)?$/.exec(key.toLowerCase().replace(/[_-]/g, ""));
    if (!m) continue;
    const [, what, unit] = m;
    const limit = what === "timeout" || what === "maxwait" || what === "waittimeout";
    // A bare "time" or "delay" could be anything unless the tool is about waiting.
    if (!limit && !waits && (!unit || what === "time")) continue;
    // No unit: tools that take ms rarely get under a second, and ones that take seconds rarely get over 1000.
    const ms = !unit ? (n >= 1000 ? n : n * 1000) : unit.startsWith("mil") || unit === "ms" ? n : unit.startsWith("s") ? n * 1000 : n * 60_000;
    out.push({ kind: limit ? "timeout" : "sleep", ms, label: key });
  }
  return out;
}

function clean(timers: ToolTimer[]): ToolTimer[] | undefined {
  const ok = timers.filter((t) => Number.isFinite(t.ms) && t.ms > 0).slice(0, MAX_TIMERS);
  return ok.length ? ok : undefined;
}

/** Timers in a pi tool call. pi's bash takes seconds and has no default. */
export function piTimers(name: string, args: any): ToolTimer[] | undefined {
  if (!args || typeof args !== "object") return undefined;
  if (name === "bash") {
    const s = num(args.timeout);
    return clean([...(s ? [{ kind: "timeout" as const, ms: s * 1000, label: "tool limit" }] : []), ...(typeof args.command === "string" ? shellTimers(args.command) : [])]);
  }
  if (name === "codemode") {
    const opts = /^\s*\/\/ @options:([^\r\n]*)/.exec(String(args.code ?? ""))?.[1];
    const ms = num(/"timeout_ms"\s*:\s*(\d+)/.exec(opts ?? "")?.[1]);
    return clean(ms ? [{ kind: "timeout", ms, label: "script limit" }] : []);
  }
  return clean(genericTimers(name, args));
}

/** Timers in a Claude Code tool call. Its built-in tools take milliseconds and have defaults. */
export function claudeTimers(name: string, args: any): ToolTimer[] | undefined {
  if (!args || typeof args !== "object") return undefined;
  switch (name) {
    case "Bash":
    case "PowerShell": {
      if (args.run_in_background) return undefined; // returns right away and has no limit
      const def = num(process.env.BASH_DEFAULT_TIMEOUT_MS) ?? CLAUDE_BASH_DEFAULT_MS;
      const max = Math.max(num(process.env.BASH_MAX_TIMEOUT_MS) ?? CLAUDE_BASH_MAX_MS, def);
      const asked = num(args.timeout);
      // At the limit Claude Code usually moves the command to the background instead of killing it.
      return clean([{ kind: "timeout", ms: cap(asked ?? def, max), label: asked ? "tool limit" : "default tool limit" }, ...(typeof args.command === "string" ? shellTimers(args.command) : [])]);
    }
    case "Monitor":
      return clean([{ kind: "expire", ms: cap(num(args.timeout_ms) ?? CLAUDE_MONITOR_DEFAULT_MS, CLAUDE_MONITOR_MAX_MS), label: "monitor expires", detached: true }]);
    case "ScheduleWakeup": {
      const s = num(args.delaySeconds);
      if (args.stop || !s) return undefined;
      return clean([{ kind: "wake", ms: Math.max(WAKEUP_MIN_MS, cap(s * 1000, WAKEUP_MAX_MS)), label: "session wakes up", detached: true }]);
    }
    case "TaskOutput":
      if (args.block === false) return undefined;
      return clean([{ kind: "timeout", ms: cap(num(args.timeout) ?? CLAUDE_TASK_OUTPUT_DEFAULT_MS, CLAUDE_TASK_OUTPUT_MAX_MS), label: "wait limit" }]);
    default:
      return clean(genericTimers(name, args));
  }
}

/** Timers of a codemode script's nested call, from pi's shortened JSON preview of its arguments. */
export function previewTimers(name: string, preview: string | undefined): ToolTimer[] | undefined {
  if (!preview) return undefined;
  try {
    return piTimers(name, JSON.parse(preview));
  } catch {
    const m = /"(timeout(?:Ms|_ms|Seconds)?)"\s*:\s*(\d+(?:\.\d+)?)/.exec(preview); // cut off mid-JSON
    return m ? piTimers(name, { [m[1]]: Number(m[2]) }) : undefined;
  }
}
