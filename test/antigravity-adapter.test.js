import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as antigravity from "../src/discovery/adapters/antigravity.js";
import { discoverTranscripts, getAdapter } from "../src/discovery/index.js";
import { loadConfig } from "../src/config.js";
import { resolveRepo } from "../src/repo.js";
import { State } from "../src/state.js";
import { initRepo, tmpdir } from "./helpers/remote.js";

function writeTranscript(brainRoot, convId, rows) {
  const dir = path.join(brainRoot, convId, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

test("antigravity adapter honors ANTIGRAVITY_BRAIN_DIR and ANTIGRAVITY_HOME", () => {
  const prevBrain = process.env.ANTIGRAVITY_BRAIN_DIR;
  const prevHome = process.env.ANTIGRAVITY_HOME;
  try {
    process.env.ANTIGRAVITY_BRAIN_DIR = "/tmp/agy-brain-override";
    assert.deepEqual(antigravity.storeRoots(), [path.resolve("/tmp/agy-brain-override")]);
    delete process.env.ANTIGRAVITY_BRAIN_DIR;
    process.env.ANTIGRAVITY_HOME = "/tmp/agy-home-override";
    assert.deepEqual(antigravity.storeRoots(), [path.join(path.resolve("/tmp/agy-home-override"), "brain")]);
  } finally {
    if (prevBrain === undefined) delete process.env.ANTIGRAVITY_BRAIN_DIR;
    else process.env.ANTIGRAVITY_BRAIN_DIR = prevBrain;
    if (prevHome === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = prevHome;
  }
});

test("antigravity adapter enumerates, classifies, and reads turns and tool calls cleanly", () => {
  const brain = tmpdir("agy-brain");
  const repo = initRepo(path.join(brain, "demo-repo"));
  fs.mkdirSync(path.join(brain, "tempmediaStorage"), { recursive: true });
  writeTranscript(brain, "tempmediaStorage", [{ type: "USER_INPUT", content: "ignore" }]);

  const file = writeTranscript(brain, "11111111-2222-3333-4444-555555555555", [
    { source: "SYSTEM", type: "EPHEMERAL_MESSAGE", content: "system noise", created_at: "2026-11-27T01:00:00Z" },
    {
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST>\nFix the parser\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
      created_at: "2026-11-27T01:00:01Z",
    },
    {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      content: "Reading config first.",
      tool_calls: [
        {
          name: "read_file",
          args: { Path: JSON.stringify(path.join(os.homedir(), ".gemini", "antigravity", "SKILL.md")) },
        },
        { name: "read_file", args: { Path: JSON.stringify(path.join(repo, "index.js")) } },
      ],
      created_at: "2026-11-27T01:00:02Z",
    },
  ]);

  const noTurnFile = writeTranscript(brain, "22222222-3333-4444-5555-666666666666", [
    { source: "SYSTEM", type: "CHECKPOINT", content: "chk" },
  ]);

  const prev = process.env.ANTIGRAVITY_BRAIN_DIR;
  process.env.ANTIGRAVITY_BRAIN_DIR = brain;
  try {
    const candidates = antigravity.enumerate();
    assert.deepEqual(candidates.map((c) => path.basename(path.dirname(path.dirname(path.dirname(c.path))))).sort(), [
      "11111111-2222-3333-4444-555555555555",
      "22222222-3333-4444-5555-666666666666",
    ]);

    const candidate = candidates.find((c) => c.path === file);
    const descriptor = antigravity.classify(candidate);
    assert.equal(descriptor.id, "11111111-2222-3333-4444-555555555555");
    assert.equal(descriptor.cwd, repo);
    assert.equal(descriptor.model, "gemini-4-neon-high");
    assert.equal(descriptor.startedAt, Date.parse("2026-11-27T01:00:01Z"));

    const ignoredCandidate = candidates.find((c) => c.path === noTurnFile);
    assert.equal(antigravity.classify(ignoredCandidate), null);

    const parsed = antigravity.read({ path: file });
    assert.equal(parsed.model, "gemini-4-neon-high");
    const msgs = parsed.events.filter((e) => e.kind === "message");
    assert.deepEqual(msgs, [
      { kind: "message", role: "user", text: "Fix the parser" },
      { kind: "message", role: "assistant", text: "Reading config first." },
    ]);
    const tools = parsed.events.filter((e) => e.kind === "tool");
    assert.equal(tools.length, 2);
    assert.equal(tools[1].name, "read_file");
    assert.equal(tools[1].input.Path, path.join(repo, "index.js"));
  } finally {
    if (prev === undefined) delete process.env.ANTIGRAVITY_BRAIN_DIR;
    else process.env.ANTIGRAVITY_BRAIN_DIR = prev;
  }
});

test("antigravity associates a scratch checkout under .gemini with its repository", () => {
  const root = tmpdir("agy-scratch");
  const repo = initRepo(path.join(root, ".gemini", "antigravity", "scratch", "project"));
  const file = writeTranscript(root, "scratch-session", [
    { source: "USER_EXPLICIT", type: "USER_INPUT", content: "Fix the project" },
    { source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { cwd: repo } }] },
  ]);
  assert.equal(antigravity.classify({ path: file }).cwd, repo);
});

test("discoverTranscripts discovers antigravity transcripts for the matching repo", async () => {
  const brain = tmpdir("agy-disc");
  const repoDir = initRepo(path.join(brain, "my-project"));
  writeTranscript(brain, "33333333-4444-5555-6666-777777777777", [
    {
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST>Run tests</USER_REQUEST>",
      created_at: new Date().toISOString(),
    },
    {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      tool_calls: [{ name: "run_command", args: { CommandLine: JSON.stringify(`cd ${repoDir} && npm test`) } }],
    },
  ]);

  const prev = process.env.ANTIGRAVITY_BRAIN_DIR;
  process.env.ANTIGRAVITY_BRAIN_DIR = brain;
  try {
    const config = loadConfig(repoDir, { discovery: { harnesses: ["antigravity"], since: "30d" } });
    config.discovery.hosts = [];
    config.state = new State(path.join(repoDir, ".backpass"));
    const repo = resolveRepo(repoDir);
    const res = await discoverTranscripts({ repo, config });
    assert.equal(res.perHarness.antigravity.matched, 1);
    assert.equal(res.transcripts[0].harness, "antigravity");
    assert.equal(res.transcripts[0].nativeId, "33333333-4444-5555-6666-777777777777");
  } finally {
    if (prev === undefined) delete process.env.ANTIGRAVITY_BRAIN_DIR;
    else process.env.ANTIGRAVITY_BRAIN_DIR = prev;
  }
});

test("antigravity is enabled in default discovery harnesses and accepts agy alias", () => {
  const repoDir = initRepo(path.join(tmpdir("agy-default"), "demo"));
  const defaultCfg = loadConfig(repoDir);
  assert.ok(defaultCfg.discovery.harnesses.includes("antigravity"));
  const aliasCfg = loadConfig(repoDir, { discovery: { harnesses: ["agy", "antigravity"] } });
  assert.deepEqual(aliasCfg.discovery.harnesses, ["antigravity"]);
  assert.equal(getAdapter("agy")?.name, "antigravity");
});
