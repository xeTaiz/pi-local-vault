import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import localVault, {
  VAULT_SUMMARY_SYSTEM_PROMPT,
  formatGetResult,
  formatJobStatusResult,
  formatQueuedJobResult,
  formatReadResult,
} from "./index.js";

type RegisteredTool = {
  name: string;
  description: string;
  loadMode?: string;
  parameters: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  execute: (
    toolCallId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{
    content: Array<{ type: string; text: string }>;
    details: unknown;
  }>;
};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const environmentKeys = [
  "WH_SESSION_ROLE",
  "LOCAL_VAULT_READONLY",
  "LOCAL_VAULT_URL",
  "LOCAL_VAULT_TOKEN_FILE",
  "LOCAL_VAULT_TAILNET_DNS_SUFFIX",
  "LOCAL_VAULT_SUMMARY_MODEL",
];
const originalEnvironment = Object.fromEntries(
  environmentKeys.map((key) => [key, process.env[key]]),
);
beforeEach(() => {
  delete process.env.WH_SESSION_ROLE;
  delete process.env.LOCAL_VAULT_READONLY;
  delete process.env.LOCAL_VAULT_SUMMARY_MODEL;
});
afterEach(() => {
  for (const key of environmentKeys) restoreEnv(key, originalEnvironment[key]);
});

test("registers the minimal Pi and OMP tool contract", () => {
  const tools = new Map<string, RegisteredTool>();
  localVault({
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
  } as never);

  assert.deepEqual([...tools.keys()], [
    "vault_read",
    "vault_get",
    "vault_job_status",
    "vault_update",
    "vault_research",
  ]);
  assert.equal(tools.get("vault_status"), undefined);

  const read = tools.get("vault_read");
  assert.ok(read);
  assert.equal(read.loadMode, "essential");
  assert.deepEqual(Object.keys(read.parameters.properties ?? {}).sort(), [
    "detail",
    "question",
  ]);

  const update = tools.get("vault_update");
  assert.ok(update);
  assert.equal(update.loadMode, "essential");
  assert.ok(update.parameters.required?.includes("context"));
  assert.ok("targetPath" in (update.parameters.properties ?? {}));
  assert.match(update.description, /infrastructure/i);

  const get = tools.get("vault_get");
  assert.ok(get);
  assert.equal(get.loadMode, undefined);

  const jobStatus = tools.get("vault_job_status");
  assert.ok(jobStatus);
  assert.equal(jobStatus.loadMode, undefined);

  const research = tools.get("vault_research");
  assert.ok(research);
  assert.equal(research.loadMode, undefined);
  assert.ok("idempotencyKey" in (research.parameters.properties ?? {}));
});

test("task role cannot register writes even without the launcher read-only flag", () => {
  process.env.WH_SESSION_ROLE = "task";
  process.env.LOCAL_VAULT_READONLY = "0";
  const names: string[] = [];
  localVault({ registerTool: (tool: RegisteredTool) => names.push(tool.name) } as never);
  assert.deepEqual(names, ["vault_read", "vault_get", "vault_job_status"]);
});

test("explicit read-only mode removes writes for an otherwise writable PM", () => {
  process.env.WH_SESSION_ROLE = "pm";
  process.env.LOCAL_VAULT_READONLY = "1";
  const names: string[] = [];
  localVault({ registerTool: (tool: RegisteredTool) => names.push(tool.name) } as never);
  assert.deepEqual(names, ["vault_read", "vault_get", "vault_job_status"]);
});

test("sends exact read, get, update, and research requests and returns compact text", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-local-vault-"));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "test-token\n", "utf8");
  process.env.LOCAL_VAULT_URL = "http://127.0.0.1:8088";
  process.env.LOCAL_VAULT_TOKEN_FILE = tokenFile;

  const tools = new Map<string, RegisteredTool>();
  localVault({
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
  } as never);

  const requests: Array<{ url: string; init: RequestInit; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, init: init ?? {}, body });
    if (url.endsWith("/v1/updates")) {
      return new Response(JSON.stringify({ error: "compat" }), { status: 404 });
    }
    if (url.endsWith("/v1/read")) {
      return new Response(
        "Retrieval: 11111111-1111-4111-8111-111111111111\n\n[N001.E01] \"projects/local-vault/deployment.md\":1-5 (relevance: 0.91)\nUses llama.cpp d1-2B-Q8_0.",
        {
          status: 200,
          headers: {
            "content-type": "text/plain",
            "x-retrieval-id": "11111111-1111-4111-8111-111111111111",
            "x-request-id": "req-1",
          },
        },
      );
    }
    if (url.endsWith("/v1/get")) {
      return new Response(
        JSON.stringify({
          schemaVersion: "local-vault.get.v1",
          nodeId: "N001",
          path: "projects/local-vault/deployment.md",
          status: "verified",
          contentRevision: "abcdef1234567890",
          tokens: 1200,
          markdown: "# Deployment\nFull note body.",
          candidate: { maxBm25: 19.5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/v1/update") || url.endsWith("/v1/research")) {
      return new Response(
        JSON.stringify({
          id: "job-123",
          kind: url.endsWith("/v1/research") ? "research" : "update",
          state: "queued",
          request: {
            instruction: "huge echoed instruction",
            context: "huge echoed context",
          },
          target_path: (body as { targetPath?: string })?.targetPath ?? null,
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  let readDefaultRes;
  let readDetailedRes;
  let getRes;
  let updateRes;
  let researchRes;
  try {
    readDefaultRes = await tools.get("vault_read")?.execute("read1", {
      question: "q",
      detail: "default",
    });
    readDetailedRes = await tools.get("vault_read")?.execute("read2", {
      question: "q",
      detail: "detailed",
    });
    getRes = await tools.get("vault_get")?.execute("get", {
      retrievalId: "11111111-1111-4111-8111-111111111111",
      nodeId: "N001",
    });
    updateRes = await tools.get("vault_update")?.execute("update", {
      instruction: "durable",
      context: "self-contained evidence",
      targetPath: "projects/local-vault/deployment.md",
    });
    researchRes = await tools.get("vault_research")?.execute("research", {
      topic: "Research https://arxiv.org/abs/2601.00001",
      idempotencyKey: "scholar-inbox.abc123",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(
    requests.map((request) => request.url),
    [
      "http://127.0.0.1:8088/v1/read",
      "http://127.0.0.1:8088/v1/read",
      "http://127.0.0.1:8088/v1/get",
      "http://127.0.0.1:8088/v1/updates",
      "http://127.0.0.1:8088/v1/update",
      "http://127.0.0.1:8088/v1/research",
    ],
  );
  assert.deepEqual(requests[0].body, {
    query: "q",
    searchBudget: "default",
    detail: "default",
  });
  assert.deepEqual(requests[1].body, {
    query: "q",
    searchBudget: "thorough",
    detail: "detailed",
  });
  assert.equal(new Headers(requests[0].init.headers).get("accept"), "text/plain");
  assert.deepEqual(requests[2].body, {
    retrievalId: "11111111-1111-4111-8111-111111111111",
    nodeId: "N001",
  });
  assert.deepEqual(requests[3].body, {
    instruction: "durable",
    context: "self-contained evidence",
    targetPath: "projects/local-vault/deployment.md",
  });
  assert.deepEqual(requests[4].body, requests[3].body);
  assert.deepEqual(requests[5].body, {
    topic: "Research https://arxiv.org/abs/2601.00001",
  });
  assert.equal(
    new Headers(requests[5].init.headers).get("x-idempotency-key"),
    "scholar-inbox.abc123",
  );

  const firstUpdateHeaders = new Headers(requests[3].init.headers);
  const compatibilityHeaders = new Headers(requests[4].init.headers);
  assert.equal(
    firstUpdateHeaders.get("x-idempotency-key"),
    compatibilityHeaders.get("x-idempotency-key"),
  );

  // Server-side plain text is returned verbatim; ids come from response headers
  assert.equal(
    readDefaultRes?.content[0].text,
    'Retrieval: 11111111-1111-4111-8111-111111111111\n\n[N001.E01] "projects/local-vault/deployment.md":1-5 (relevance: 0.91)\nUses llama.cpp d1-2B-Q8_0.',
  );
  assert.deepEqual(readDefaultRes?.details, {
    retrievalId: "11111111-1111-4111-8111-111111111111",
    requestId: "req-1",
  });

  // Verify raw markdown vault_get formatting
  const getText = getRes?.content[0].text ?? "";
  assert.equal(
    getText,
    "--- [N001] projects/local-vault/deployment.md | status: verified | rev: abcdef12 | 1200 tok ---\n\n# Deployment\nFull note body.",
  );

  // Verify queued receipt omits echoed instruction/context
  const updateText = updateRes?.content[0].text ?? "";
  assert.equal(updateText, "job: job-123 | state: queued | hint: projects/local-vault/deployment.md");
  assert.ok(!updateText.includes("huge echoed"));
  assert.equal(researchRes?.content[0].text, "job: job-123 | state: queued");
});

test('detail="summary" defaults to server-side summary and sends no client LLM call', async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-local-vault-summary-"));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "test-token\n", "utf8");
  process.env.LOCAL_VAULT_URL = "http://127.0.0.1:8088";
  process.env.LOCAL_VAULT_TOKEN_FILE = tokenFile;
  const tools = new Map<string, RegisteredTool>();
  localVault({ registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool) } as never);

  const bodies: unknown[] = [];
  const accepts: Array<string | null> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    accepts.push(new Headers(init?.headers).get("accept"));
    return new Response("Retrieval: r\n\nServer summary [N002].\n\nSources:\n[N002] a.md", {
      status: 200,
      headers: { "x-retrieval-id": "r" },
    });
  }) as typeof fetch;
  let completeCalls = 0;
  const ctx = {
    models: { resolve: () => ({ id: "m" }) },
    modelRegistry: { complete: async () => (completeCalls++, { content: [] }) },
  };
  try {
    const result = await tools.get("vault_read")?.execute(
      "s1",
      { question: "Q?", detail: "summary" },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(bodies[0], { query: "Q?", searchBudget: "default", detail: "summary" });
    assert.equal(accepts[0], "text/plain");
    assert.equal(completeCalls, 0);
    assert.ok(result?.content[0].text.includes("Server summary [N002]."));
    assert.deepEqual(result?.details, { retrievalId: "r" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("LOCAL_VAULT_SUMMARY_MODEL override fetches default plain text and distills client-side", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-local-vault-summary-"));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "test-token\n", "utf8");
  process.env.LOCAL_VAULT_URL = "http://127.0.0.1:8088";
  process.env.LOCAL_VAULT_TOKEN_FILE = tokenFile;
  process.env.LOCAL_VAULT_SUMMARY_MODEL = "@tiny";
  const tools = new Map<string, RegisteredTool>();
  localVault({ registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool) } as never);

  const bodies: unknown[] = [];
  const accepts: Array<string | null> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    accepts.push(new Headers(init?.headers).get("accept"));
    return new Response(
      'Retrieval: 22222222-2222-4222-8222-222222222222\n\n[N002.E01] "projects/local-vault/deployment.md":3-9 (relevance: 0.87)\nRuns LiquidAI/d1-2B-GGUF:Q8_0.',
      { status: 200, headers: { "x-retrieval-id": "22222222-2222-4222-8222-222222222222" } },
    );
  }) as typeof fetch;

  let resolvedSpec = "";
  let capturedSystemPrompt = "";
  let capturedUserPrompt = "";
  let capturedMaxTokens = 0;
  const makeCtx = (behavior: "ok" | "throw") => ({
    models: {
      resolve(spec: string) {
        resolvedSpec ||= spec;
        return { provider: "stencil", id: "deepseek-v4.1-flash" };
      },
    },
    modelRegistry: {
      async complete(
        _model: unknown,
        context: { systemPrompt: string; messages: Array<{ content: string }> },
        options: { maxTokens?: number },
      ) {
        if (behavior === "throw") throw new Error("boom");
        capturedSystemPrompt = context.systemPrompt;
        capturedUserPrompt = context.messages[0].content;
        capturedMaxTokens = options.maxTokens ?? 0;
        return {
          stopReason: "stop",
          content: [{ type: "text", text: "Runs LiquidAI/d1-2B-GGUF:Q8_0 [N002]." }],
        };
      },
    },
  });

  try {
    const result = await tools.get("vault_read")?.execute(
      "sum1",
      { question: "Which model?", detail: "summary" },
      undefined,
      undefined,
      makeCtx("ok"),
    );
    const text = result?.content[0].text ?? "";
    assert.deepEqual(bodies[0], { query: "Which model?", searchBudget: "default", detail: "default" });
    assert.equal(accepts[0], "text/plain");
    assert.equal(resolvedSpec, "@tiny");
    assert.equal(capturedSystemPrompt, VAULT_SUMMARY_SYSTEM_PROMPT);
    assert.equal(capturedMaxTokens, 2500);
    assert.ok(capturedUserPrompt.includes("Which model?"));
    assert.ok(capturedUserPrompt.includes("Runs LiquidAI/d1-2B-GGUF:Q8_0."));
    assert.ok(
      text.includes(
        "Retrieval: 22222222-2222-4222-8222-222222222222 (summary via stencil/deepseek-v4.1-flash)",
      ),
    );
    assert.ok(text.includes("Runs LiquidAI/d1-2B-GGUF:Q8_0 [N002]."));
    assert.ok(text.endsWith("Sources:\n[N002] projects/local-vault/deployment.md"));

    // Fails open to the plain-text excerpts.
    const failed = await tools.get("vault_read")?.execute(
      "sum2",
      { question: "Which model?", detail: "summary" },
      undefined,
      undefined,
      makeCtx("throw"),
    );
    const failedText = failed?.content[0].text ?? "";
    assert.ok(failedText.includes("summary generation failed: boom"));
    assert.ok(failedText.includes("Runs LiquidAI/d1-2B-GGUF:Q8_0."));

    // Non-summary details are returned directly with no client LLM involvement.
    capturedUserPrompt = "";
    const detailed = await tools.get("vault_read")?.execute(
      "sum3",
      { question: "Which model?", detail: "detailed" },
      undefined,
      undefined,
      makeCtx("ok"),
    );
    assert.deepEqual(bodies[2], { query: "Which model?", searchBudget: "thorough", detail: "detailed" });
    assert.equal(capturedUserPrompt, "");
    assert.ok(detailed?.content[0].text.startsWith("Retrieval: 2222"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("compact formatters handle empty reads, queued jobs, and job status", () => {
  const emptyRead = formatReadResult({
    retrievalId: "33333333-3333-4333-8333-333333333333",
    searchBudget: "default",
    candidates: [{ nodeId: "N001", path: "a.md", leafAction: "zero" }],
    evidence: { text: "", parts: [] },
    warnings: [],
  });
  assert.equal(
    emptyRead,
    'retrieval: 33333333-3333-4333-8333-333333333333\nNo relevant excerpts found.\nTry detail="detailed" if broader search coverage is needed.',
  );

  assert.equal(
    formatQueuedJobResult({ id: "abc", state: "queued", request: { context: "big" } }),
    "job: abc | state: queued",
  );

  assert.equal(
    formatJobStatusResult({
      id: "abc",
      kind: "update",
      state: "failed",
      attempt_count: 3,
      request: { context: "big" },
      error: "rate limited",
    }),
    "job: abc | kind: update | state: failed | attempts: 3\nerror: rate limited",
  );

  assert.equal(
    formatJobStatusResult({
      id: "abc",
      kind: "update",
      state: "completed",
      attempt_count: 1,
      result: {
        contentRevision: "1234567890abcdef",
        changedPaths: ["projects/local-vault/deployment.md"],
      },
    }),
    "job: abc | kind: update | state: completed | attempts: 1\nrev: 1234567890ab\nchanged: projects/local-vault/deployment.md",
  );

  assert.equal(
    formatGetResult({
      nodeId: "N003",
      path: "notes/x.md",
      markdown: "# X\nHello.",
    }),
    "--- [N003] notes/x.md ---\n\n# X\nHello.",
  );
});

test("accepts configured MagicDNS suffix over HTTP", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-local-vault-magicdns-"));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "test-token\n", "utf8");
  const previousUrl = process.env.LOCAL_VAULT_URL;
  const previousTokenFile = process.env.LOCAL_VAULT_TOKEN_FILE;
  const previousSuffix = process.env.LOCAL_VAULT_TAILNET_DNS_SUFFIX;
  const originalFetch = globalThis.fetch;
  process.env.LOCAL_VAULT_URL = "http://desktop.hs.d0me.xyz:8088";
  process.env.LOCAL_VAULT_TOKEN_FILE = tokenFile;
  process.env.LOCAL_VAULT_TAILNET_DNS_SUFFIX = "hs.d0me.xyz";
  let requestedUrl = "";
  globalThis.fetch = (async (input: string | URL | Request) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const tools = new Map<string, RegisteredTool>();
    localVault({
      registerTool(tool: RegisteredTool) {
        tools.set(tool.name, tool);
      },
    } as never);
    await tools.get("vault_read")?.execute("read", { question: "q" });
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("LOCAL_VAULT_URL", previousUrl);
    restoreEnv("LOCAL_VAULT_TOKEN_FILE", previousTokenFile);
    restoreEnv("LOCAL_VAULT_TAILNET_DNS_SUFFIX", previousSuffix);
  }

  assert.equal(requestedUrl, "http://desktop.hs.d0me.xyz:8088/v1/read");
});

test("does not accept a hostname outside the configured MagicDNS suffix", async () => {
  const previousUrl = process.env.LOCAL_VAULT_URL;
  const previousSuffix = process.env.LOCAL_VAULT_TAILNET_DNS_SUFFIX;
  process.env.LOCAL_VAULT_URL = "http://not-hs.d0me.xyz:8088";
  process.env.LOCAL_VAULT_TAILNET_DNS_SUFFIX = "hs.d0me.xyz";

  try {
    const tools = new Map<string, RegisteredTool>();
    localVault({
      registerTool(tool: RegisteredTool) {
        tools.set(tool.name, tool);
      },
    } as never);
    const read = tools.get("vault_read");
    assert.ok(read);
    await assert.rejects(read.execute("read", { question: "q" }), /must use HTTPS/);
  } finally {
    restoreEnv("LOCAL_VAULT_URL", previousUrl);
    restoreEnv("LOCAL_VAULT_TAILNET_DNS_SUFFIX", previousSuffix);
  }
});
