import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import {
  type AutoExtractDecision,
  type AutoExtractDeps,
  type AutoExtractSettings,
  type NativeQuestion,
  chunkSessionEntries,
  createAutoExtractController,
  extractPriorUpdates,
  extractRetrievedPaths,
  parseCandidateDrafts,
  readBoolProbability,
  readChoiceSelection,
  redactSecrets,
  resolveModelAuth,
  runAutoExtractPass,
  saveAutoExtractMode,
  loadAutoExtractSettings,
} from "./auto_extract.js";
import localVault from "./index.js";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const envKeys = [
  "WH_SESSION_ROLE",
  "LOCAL_VAULT_READONLY",
  "LOCAL_VAULT_AUTO_EXTRACT",
  "LOCAL_VAULT_AUTO_EXTRACT_THRESHOLD",
  "LOCAL_VAULT_SETTINGS_FILE",
  "LOCAL_VAULT_AUTO_EXTRACT_LOG",
];
const originalEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

beforeEach(() => {
  for (const k of envKeys) delete process.env[k];
});
afterEach(() => {
  for (const k of envKeys) restoreEnv(k, originalEnv[k]);
});

const sampleEntries = [
  {
    id: "e1",
    type: "message",
    message: {
      role: "user",
      content: "<system-reminder>ignore</system-reminder>Why does auth fail when Bearer sk-secretsecretsecret123456 is used?",
    },
  },
  {
    id: "e2",
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Root cause: token file had a trailing newline causing HTTP 401." },
        {
          type: "toolCall",
          name: "vault_update",
          arguments: {
            targetPath: "projects/auth/tokens.md",
            instruction: "Document trailing newline issue in token loader.",
          },
        },
      ],
    },
  },
  {
    id: "e3",
    type: "message",
    message: {
      role: "toolResult",
      toolName: "vault_read",
      content: [{ type: "text", text: "HUGE VAULT READ DUMP SHOULD BE SKIPPED" }],
    },
  },
  {
    id: "e4",
    type: "message",
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Also verified OMP 19.4.10 emits agent_end with willContinue=true and has no agent_settled event.",
        },
      ],
    },
  },
];

function makeSettings(overrides: Partial<AutoExtractSettings> = {}): AutoExtractSettings {
  return {
    mode: "on",
    source: "default",
    threshold: 0.65,
    idleMs: 90_000,
    minNewTurns: 2,
    maxUpdatesPerPass: 3,
    settingsFile: "/tmp/unused-settings.json",
    logFile: "/tmp/unused-log.jsonl",
    ...overrides,
  };
}

test("redactSecrets removes bearer tokens, API keys, and private keys", () => {
  const input =
    "Authorization: Bearer abcdefghijklmnop api_key=mysecretvalue123 sk-1234567890abcdef1234 -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----";
  const out = redactSecrets(input);
  assert.doesNotMatch(out, /abcdefghijklmnop/);
  assert.doesNotMatch(out, /mysecretvalue123/);
  assert.doesNotMatch(out, /1234567890abcdef1234/);
  assert.doesNotMatch(out, /BEGIN RSA PRIVATE KEY/);
});

test("extractPriorUpdates and chunkSessionEntries skip vault_read dumps and strip system tags", () => {
  const priors = extractPriorUpdates(sampleEntries);
  assert.equal(priors.length, 1);
  assert.equal(priors[0]?.targetPath, "projects/auth/tokens.md");
  assert.match(priors[0]?.instruction ?? "", /trailing newline/i);

  const chunks = chunkSessionEntries(sampleEntries);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.startEntryId, "e1");
  assert.equal(chunks[0]?.endEntryId, "e4");
  assert.equal(chunks[0]?.turnCount, 3);
  assert.doesNotMatch(chunks[0]?.text ?? "", /system-reminder/);
  assert.doesNotMatch(chunks[0]?.text ?? "", /HUGE VAULT READ DUMP/);
  assert.doesNotMatch(chunks[0]?.text ?? "", /sk-secretsecretsecret/);
});

test("readBoolProbability accepts both noul and bool fields", () => {
  assert.equal(readBoolProbability({ noul: 0.82 }), 0.82);
  assert.equal(readBoolProbability({ bool: 0.31 }), 0.31);
  assert.equal(readBoolProbability({ noul: 0, bool: 0.9 }), 0);
  assert.throws(() => readBoolProbability({}));
});

test("readChoiceSelection respects choice field and probability ranking", () => {
  const opts = ["a.md", "b.md", "omit"];
  assert.equal(readChoiceSelection({ choice: "b.md" }, opts), "b.md");
  assert.equal(
    readChoiceSelection({ choice: "invented.md", probabilities: { "a.md": 0.7, "b.md": 0.2, omit: 0.1 } }, opts),
    "a.md",
  );
  assert.equal(readChoiceSelection({ probabilities: { "a.md": 0.1, omit: 0.85 } }, opts), "omit");
});

test("parseCandidateDrafts ignores any targetPath emitted by @tiny", () => {
  const drafts = parseCandidateDrafts(
    '```json\n[{"question":"OMP agent_settled","instruction":"Record event name","context":"OMP 19.4.10 emits agent_end.","targetPath":"guessed/bad.md"}]\n```',
  );
  assert.equal(drafts.length, 1);
  assert.deepEqual(Object.keys(drafts[0] ?? {}).sort(), ["context", "instruction", "question"]);
});

test("extractRetrievedPaths deduplicates plain-text Vault headers", () => {
  const text = [
    '[N001.E01] "projects/omp/hooks.md" (score 0.9)',
    "excerpt 1",
    '[N001.E02] "projects/omp/hooks.md" (score 0.7)',
    "excerpt 2",
    '[N002] "projects/local-vault/api.md" (score 0.6)',
  ].join("\n");
  assert.deepEqual(extractRetrievedPaths(text), [
    "projects/omp/hooks.md",
    "projects/local-vault/api.md",
  ]);
});

test("runAutoExtractPass queues with judge-selected targetPath and notifies once", async () => {
  const judgeCalls: Array<{ state: string; questions: Record<string, NativeQuestion> }> = [];
  const queuedBodies: Array<{ body: { instruction: string; context: string; targetPath?: string }; key: string }> = [];
  const statusUpdates: Array<string | undefined> = [];
  const notices: string[] = [];

  const deps: AutoExtractDeps = {
    async judge(state, questions) {
      judgeCalls.push({ state, questions });
      if ("durable" in questions) {
        return { answers: { durable: { noul: 0.91 } } };
      }
      return {
        answers: {
          shouldUpdate: { bool: 0.88 },
          targetPath: { choice: "projects/omp/hooks.md" },
        },
      };
    },
    async extractDrafts() {
      return [
        {
          question: "What lifecycle event replaces agent_settled in OMP 19.4.10?",
          instruction: "Document OMP 19.4.10 extension events.",
          context: "OMP 19.4.10 emits agent_end with willContinue=true and omits agent_settled.",
        },
      ];
    },
    async readVault() {
      return {
        text: '[N001] "projects/omp/hooks.md"\nLegacy note mentioning Pi hooks.\n[N002] "projects/other.md"\nUnrelated.',
      };
    },
    async queueUpdate(body, key) {
      queuedBodies.push({ body, key });
      return { id: "job-1", state: "queued" };
    },
  };

  const res = await runAutoExtractPass({
    entries: sampleEntries,
    priorUpdates: extractPriorUpdates(sampleEntries),
    sessionId: "sess-1",
    settings: makeSettings({ mode: "on" }),
    ctx: {
      ui: {
        setStatus: (_k, text) => statusUpdates.push(text),
        notify: (msg) => notices.push(msg),
      },
    },
    deps,
  });

  assert.equal(judgeCalls.length, 2);
  assert.match(judgeCalls[0]!.state, /projects\/auth\/tokens\.md/);
  assert.ok("targetPath" in judgeCalls[1]!.questions);
  assert.equal(res.queued, 1);
  assert.deepEqual(res.savedPaths, ["projects/omp/hooks.md"]);
  assert.equal(queuedBodies[0]?.body.targetPath, "projects/omp/hooks.md");
  assert.match(queuedBodies[0]?.key ?? "", /^auto-extract-[0-9a-f]{32}$/);
  assert.equal(statusUpdates.at(-1), undefined);
  assert.deepEqual(notices, ["Vault: queued 1 update (projects/omp/hooks.md)"]);
});

test("runAutoExtractPass omits targetPath when choice is omit or no paths retrieved", async () => {
  const queuedBodies: Array<{ instruction: string; context: string; targetPath?: string }> = [];
  const questionSets: Array<string[]> = [];

  const deps: AutoExtractDeps = {
    async judge(_state, questions) {
      questionSets.push(Object.keys(questions));
      if ("durable" in questions) return { answers: { durable: { noul: 0.9 } } };
      return { answers: { shouldUpdate: { noul: 0.85 }, targetPath: { choice: "omit" } } };
    },
    async extractDrafts() {
      return [
        { question: "q1", instruction: "i1", context: "c1" },
        { question: "q2", instruction: "i2", context: "c2" },
      ];
    },
    async readVault(question) {
      return {
        text: question === "q1" ? '[N001] "unrelated.md"\nUnrelated.' : "(no matches)",
      };
    },
    async queueUpdate(body) {
      queuedBodies.push(body);
      return { id: "job-x", state: "queued" };
    },
  };

  const res = await runAutoExtractPass({
    entries: sampleEntries,
    priorUpdates: [],
    sessionId: "sess-2",
    settings: makeSettings({ mode: "on" }),
    deps,
  });

  assert.equal(res.queued, 2);
  assert.deepEqual(questionSets[1], ["shouldUpdate", "targetPath"]);
  assert.deepEqual(questionSets[2], ["shouldUpdate"]);
  assert.equal("targetPath" in queuedBodies[0]!, false);
  assert.equal("targetPath" in queuedBodies[1]!, false);
});

test("runAutoExtractPass dry-run logs candidates without queueing updates", async () => {
  const logged: AutoExtractDecision[] = [];
  let queueCalls = 0;

  const res = await runAutoExtractPass({
    entries: sampleEntries,
    priorUpdates: [],
    sessionId: "sess-3",
    settings: makeSettings({ mode: "dry-run" }),
    deps: {
      async judge(_state, questions) {
        if ("durable" in questions) return { answers: { durable: { noul: 0.8 } } };
        return { answers: { shouldUpdate: { noul: 0.79 } } };
      },
      async extractDrafts() {
        return [{ question: "q", instruction: "i", context: "c" }];
      },
      async readVault() {
        return { text: "" };
      },
      async queueUpdate() {
        queueCalls += 1;
        return { id: "nope" };
      },
      async appendLog(entry) {
        logged.push(entry);
      },
    },
  });

  assert.equal(queueCalls, 0);
  assert.equal(res.logged, 1);
  assert.equal(logged[0]?.stage, "dry-run");
});

test("settings persistence and env override work cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-local-vault-settings-"));
  const file = join(dir, "settings.json");
  process.env.LOCAL_VAULT_SETTINGS_FILE = file;

  assert.equal((await loadAutoExtractSettings()).mode, "dry-run");
  await saveAutoExtractMode("on", file);
  const loaded = await loadAutoExtractSettings();
  assert.equal(loaded.mode, "on");
  assert.equal(loaded.source, "file");
  const disk = JSON.parse(await readFile(file, "utf8")) as { autoExtract: string };
  assert.equal(disk.autoExtract, "on");

  process.env.LOCAL_VAULT_AUTO_EXTRACT = "off";
  const overridden = await loadAutoExtractSettings();
  assert.equal(overridden.mode, "off");
  assert.equal(overridden.source, "env");
});

test("extension registers /vault-auto-extract and OMP hooks (no agent_settled)", async () => {
  const events: string[] = [];
  const commands: string[] = [];
  localVault({
    registerTool() {},
    registerCommand(name: string) {
      commands.push(name);
    },
    on(event: string) {
      events.push(event);
    },
  } as never);

  assert.deepEqual(commands, ["vault-auto-extract"]);
  assert.ok(events.includes("session_before_compact"));
  assert.ok(events.includes("session_before_switch"));
  assert.ok(events.includes("agent_end"));
  assert.ok(events.includes("session_shutdown"));
  assert.equal(events.includes("agent_settled"), false);

  const taskEvents: string[] = [];
  const taskCommands: string[] = [];
  process.env.WH_SESSION_ROLE = "task";
  localVault({
    registerTool() {},
    registerCommand(name: string) {
      taskCommands.push(name);
    },
    on(event: string) {
      taskEvents.push(event);
    },
  } as never);
  assert.deepEqual(taskCommands, []);
  assert.deepEqual(taskEvents, []);
});

test("controller ignores agent_end with willContinue=true and advances cursor after clean pass", async () => {
  let judgeCount = 0;
  const controller = createAutoExtractController({
    readVault: async () => ({ text: "" }),
    queueUpdate: async () => ({ id: "j1" }),
    loadSettings: async () => makeSettings({ mode: "dry-run", idleMs: 25, minNewTurns: 2 }),
    deps: {
      judge: async (_state, q) => {
        judgeCount += 1;
        return "durable" in q
          ? { answers: { durable: { noul: 0.2 } } }
          : { answers: { shouldUpdate: { noul: 0.2 } } };
      },
      extractDrafts: async () => [],
      appendLog: async () => {},
    },
  });

  const ctx = {
    sessionManager: {
      getSessionId: () => "sess-ctrl",
      getBranch: () => sampleEntries,
    },
  };
  controller.syncSession(ctx, true);
  const first = await controller.trigger("compact", sampleEntries, ctx);
  assert.equal(first?.chunksEvaluated, 1);
  assert.equal(controller.getState().cursorEntryId, "e4");
  assert.equal(judgeCount, 1);

  const second = await controller.trigger("compact", sampleEntries, ctx);
  assert.equal(second, undefined);
  assert.equal(judgeCount, 1);
});

test("later chunks in the same pass see updates queued by earlier chunks", async () => {
  const bigPad = "x".repeat(7_000);
  const twoChunkEntries = [
    { id: "c1", type: "message", message: { role: "user", content: `Chunk 1: ${bigPad}` } },
    { id: "c2", type: "message", message: { role: "user", content: `Chunk 2: ${bigPad}` } },
  ];
  const durabilityStates: string[] = [];

  const res = await runAutoExtractPass({
    entries: twoChunkEntries,
    priorUpdates: [],
    sessionId: "sess-multi",
    settings: makeSettings({ mode: "on" }),
    deps: {
      async judge(state, questions) {
        if ("durable" in questions) {
          durabilityStates.push(state);
          return { answers: { durable: { bool: 0.9 } } };
        }
        return { answers: { shouldUpdate: { bool: 0.9 }, targetPath: { choice: "notes/a.md" } } };
      },
      async extractDrafts(chunkText) {
        if (chunkText.includes("Chunk 1")) {
          return [{ question: "q1", instruction: "Queued from chunk 1", context: "ctx1" }];
        }
        return [];
      },
      async readVault() {
        return { text: '[N001] "notes/a.md"\nExisting.' };
      },
      async queueUpdate() {
        return { id: "job-1", state: "queued" };
      },
    },
  });

  assert.equal(res.queued, 1);
  assert.equal(durabilityStates.length, 2);
  assert.doesNotMatch(durabilityStates[0] ?? "", /Queued from chunk 1/);
  assert.match(durabilityStates[1] ?? "", /\[notes\/a\.md\] Queued from chunk 1/);
});

test("resolveModelAuth prefers getApiKeyAndHeaders over legacy methods", async () => {
  let legacyCalled = false;
  const auth = await resolveModelAuth(
    {
      async getApiKeyAndHeaders() {
        return { ok: true, apiKey: "k-new", headers: { "X-Custom": "1" } };
      },
      async getApiKey() {
        legacyCalled = true;
        return "k-old";
      },
      async resolveModelHeaders() {
        legacyCalled = true;
        return { "X-Old": "1" };
      },
    },
    { provider: "9router", id: "cc/claude-haiku-5-5" },
  );
  assert.equal(legacyCalled, false);
  assert.deepEqual(auth, { apiKey: "k-new", headers: { "X-Custom": "1" } });

  const fallback = await resolveModelAuth(
    {
      async getApiKey() {
        return "k-legacy";
      },
      async resolveModelHeaders() {
        return { "X-Legacy": "1" };
      },
    },
    { provider: "openai", id: "gpt" },
  );
  assert.deepEqual(fallback, { apiKey: "k-legacy", headers: { "X-Legacy": "1" } });
});
