import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { emptyInteractionSignals } from "../../interaction.js";
import { attachToolResults, home, listDirs, parseJsonLine, readHeadLines, readJsonl, statOrNull } from "./shared.js";

/**
 * Antigravity (`agy`): ~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
 *
 * Each conversation directory stores compact JSONL turns (`USER_INPUT`, `PLANNER_RESPONSE`,
 * plus internal `SYSTEM` / `EPHEMERAL_MESSAGE` / `CHECKPOINT` / `GENERIC` entries). `cwd` is
 * inferred from workspace paths in early `tool_calls` (outside `~/.gemini/`) or from
 * `USER_INPUT`, falling back to `os.homedir()` for workspace-less chats so user-scope runs
 * still retain them. Override roots via `ANTIGRAVITY_BRAIN_DIR` or `ANTIGRAVITY_HOME`.
 */

const HEADER_LINES = 60;
const SKIP_DIRS = new Set(["tempmediaStorage"]);
const IGNORED_CWD_FRAGMENTS = ["/.gemini/"];
const SKIP_TYPES = new Set(["EPHEMERAL_MESSAGE", "CHECKPOINT", "CONVERSATION_HISTORY", "SYSTEM_MESSAGE"]);

export const name = "antigravity";

function expandEnvPath(value) {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (trimmed === "~") return home();
  if (trimmed.startsWith("~/")) return path.join(home(), trimmed.slice(2));
  return path.resolve(trimmed);
}

export function storeRoots() {
  const brainDir = expandEnvPath(process.env.ANTIGRAVITY_BRAIN_DIR);
  if (brainDir) return [brainDir];
  const agyHome = expandEnvPath(process.env.ANTIGRAVITY_HOME);
  if (agyHome) return [path.join(agyHome, "brain")];
  return [home(".gemini", "antigravity", "brain")];
}

export function enumerate() {
  const out = [];
  for (const root of storeRoots()) {
    for (const dir of listDirs(root)) {
      if (SKIP_DIRS.has(path.basename(dir))) continue;
      const file = path.join(dir, ".system_generated", "logs", "transcript.jsonl");
      const stat = statOrNull(file);
      if (!stat || stat.size === 0) continue;
      out.push({ key: file, path: file, mtimeMs: stat.mtimeMs, bytes: stat.size });
    }
  }
  return out;
}

function conversationId(file) {
  const logsDir = path.dirname(file);
  const sysDir = path.dirname(logsDir);
  const convDir = path.dirname(sysDir);
  return path.basename(convDir) || path.basename(file, ".jsonl");
}

function parseJsonValue(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  const first = trimmed[0];
  if (first === '"' || first === "{" || first === "[") {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function decodeArgs(rawArgs) {
  const parsed = parseJsonValue(rawArgs);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = parseJsonValue(v);
  }
  return out;
}

function isUsableCwd(p) {
  if (typeof p !== "string" || !path.isAbsolute(p)) return false;
  if (IGNORED_CWD_FRAGMENTS.some((frag) => p.includes(frag)) && !p.includes("/.gemini/antigravity/scratch/")) {
    return false;
  }
  if (p === "/") return false;
  return true;
}

function toDir(candidate) {
  if (!isUsableCwd(candidate)) return null;
  try {
    const stat = fs.statSync(candidate);
    return stat.isDirectory() ? candidate : path.dirname(candidate);
  } catch {
    const base = path.basename(candidate);
    return base.includes(".") && !base.startsWith(".") ? path.dirname(candidate) : candidate;
  }
}

function extractCwdFromCommand(cmd) {
  if (typeof cmd !== "string") return null;
  const cdMatch = cmd.match(/(?:^|[;&|]\s*|\s)(?:cd|git\s+-C)\s+["\x27]?(\/[^\s"\x27&;|]+)/);
  if (cdMatch) {
    const dir = toDir(cdMatch[1]);
    if (dir) return dir;
  }
  const absMatch = cmd.match(/(\/(?:Users|home|workspace|repos)\/[^\s"\x27&;|]+)/);
  return absMatch ? toDir(absMatch[1]) : null;
}

function extractCwdFromEntry(entry) {
  for (const tc of entry.tool_calls || []) {
    const args = decodeArgs(tc?.args);
    for (const key of ["cwd", "Cwd", "DirectoryPath", "SearchPath", "Path", "TargetFile", "AbsolutePath"]) {
      const dir = toDir(args[key]);
      if (dir) return dir;
    }
    const fromCmd = extractCwdFromCommand(args.CommandLine || args.command);
    if (fromCmd) return fromCmd;
  }
  if (entry.type === "USER_INPUT" && typeof entry.content === "string") {
    const wsMatch = entry.content.match(/Workspace(?:\s+Path)?:\s*(\/[^\s<>\x27"]+)/i);
    if (wsMatch) {
      const dir = toDir(wsMatch[1]);
      if (dir) return dir;
    }
    const repoMatch = entry.content.match(/(\/(?:Users|home)\/[^/\s<>\x27"]+\/(?:repos|workspace)\/[^/\s<>\x27"]+)/);
    if (repoMatch) {
      const dir = toDir(repoMatch[1]);
      if (dir) return dir;
    }
  }
  return null;
}

function stripUserContent(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "");
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) text = reqMatch[1];
  return text.trim();
}

export function classify(candidate) {
  let cwd = null;
  let startedAt = null;
  let model = null;
  let hasTurn = false;

  for (const line of readHeadLines(candidate.path, HEADER_LINES)) {
    const entry = parseJsonLine(line);
    if (!entry || entry.source === "SYSTEM" || SKIP_TYPES.has(entry.type)) continue;
    if (entry.type === "USER_INPUT" || entry.type === "PLANNER_RESPONSE") hasTurn = true;
    if (!startedAt && entry.created_at) {
      const parsedTs = Date.parse(entry.created_at);
      if (Number.isFinite(parsedTs)) startedAt = parsedTs;
    }
    if (!model && entry.model) model = String(entry.model);
    if (!cwd) cwd = extractCwdFromEntry(entry);
  }

  if (!hasTurn) return null;
  return {
    id: conversationId(candidate.path),
    cwd: cwd || os.homedir(),
    gitBranch: null,
    remotes: [],
    startedAt: startedAt || candidate.mtimeMs,
    model,
    interactionSignals: emptyInteractionSignals(),
  };
}

export function read(ref) {
  const entries = readJsonl(ref.path);
  const events = [];
  let model = null;

  for (const entry of entries) {
    if (!entry || entry.source === "SYSTEM" || SKIP_TYPES.has(entry.type)) continue;
    if (entry.type === "USER_INPUT") {
      const text = stripUserContent(entry.content);
      if (text) events.push({ kind: "message", role: "user", text });
    } else if (entry.type === "PLANNER_RESPONSE") {
      model = model || entry.model || null;
      if (typeof entry.content === "string" && entry.content.trim()) {
        events.push({ kind: "message", role: "assistant", text: entry.content.trim() });
      }
      for (const tc of entry.tool_calls || []) {
        if (!tc?.name) continue;
        events.push({
          kind: "tool",
          name: String(tc.name),
          input: decodeArgs(tc.args),
        });
      }
    }
  }

  return { events: attachToolResults(events), model };
}
