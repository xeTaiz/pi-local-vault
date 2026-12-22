import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type AutoExtractMode = "off" | "dry-run" | "on";

export type PriorVaultUpdate = {
  targetPath?: string;
  instruction: string;
};

export type CandidateDraft = {
  question: string;
  instruction: string;
  context: string;
};

export type SessionChunk = {
  id: string;
  startEntryId?: string;
  endEntryId?: string;
  turnCount: number;
  text: string;
};

export type NativeBoolQuestion = {
  type: "bool";
  instructions: string;
};

export type NativeChoiceQuestion = {
  type: "choice";
  instructions: string;
  criteria: Record<string, null>;
};

export type NativeQuestion = NativeBoolQuestion | NativeChoiceQuestion;

export type RawJudgeAnswer = {
  type?: string;
  noul?: number;
  bool?: number;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
};

export type JudgeResponse = {
  model?: string;
  answers?: Record<string, RawJudgeAnswer | undefined>;
};

export type RuntimeModel = {
  api?: string;
  provider?: string;
  id?: string;
  requestModelId?: string;
};

export type RuntimeUI = {
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  setStatus?: (key: string, text: string | undefined) => void;
};

export type SessionManagerLike = {
  getBranch?: () => unknown[];
  getSessionId?: () => string | undefined;
  getSessionFile?: () => string | undefined;
};

export type AutoExtractContext = {
  models?: {
    resolve?: (spec: string) => RuntimeModel | undefined;
  };
  modelRegistry?: {
    getAvailable?: (mode?: "chat" | "all") => RuntimeModel[];
    find?: (provider: string, id: string) => RuntimeModel | undefined;
    awaitInitialBackgroundRefresh?: () => Promise<void>;
    getApiKey?: (model: RuntimeModel) => Promise<string | undefined>;
    getApiKeyAndHeaders?: (
      model: RuntimeModel,
    ) => Promise<{ ok?: boolean; apiKey?: string; headers?: Record<string, string> } | undefined>;
    complete?: (
      model: RuntimeModel,
      context: {
        systemPrompt: string;
        messages: Array<{ role: "user"; content: string; timestamp: number }>;
      },
      options?: Record<string, unknown>,
    ) => Promise<unknown>;
    resolveModelHeaders?: (
      model: RuntimeModel,
      signal?: AbortSignal,
    ) => Promise<Record<string, string> | undefined>;
  };
  ui?: RuntimeUI;
  sessionManager?: SessionManagerLike;
};

async function findConfiguredJudgeModel(
  registry: NonNullable<AutoExtractContext["modelRegistry"]>,
  isNative: (m: RuntimeModel | undefined) => m is RuntimeModel,
): Promise<RuntimeModel | undefined> {
  if (typeof registry.find !== "function") return undefined;
  let selector: string | undefined;
  try {
    const raw = await readFile(join(homedir(), ".omp", "agent", "config.yml"), "utf8");
    const match = raw.match(/^\s*judge:\s*["']?([^"'\s#]+)["']?/m);
    selector = match?.[1]?.trim();
  } catch {
    return undefined;
  }
  if (!selector || selector.startsWith("@")) return undefined;
  const slash = selector.indexOf("/");
  if (slash <= 0) return undefined;
  const provider = selector.slice(0, slash);
  const id = selector.slice(slash + 1).replace(/:[^:/]+$/, "");
  let found = registry.find(provider, id);
  if (!found && typeof registry.awaitInitialBackgroundRefresh === "function") {
    await registry.awaitInitialBackgroundRefresh();
    found = registry.find(provider, id);
  }
  return isNative(found) ? found : undefined;
}

export async function resolveModelAuth(
  registry: NonNullable<AutoExtractContext["modelRegistry"]>,
  model: RuntimeModel,
  signal?: AbortSignal,
): Promise<{ apiKey?: string; headers?: Record<string, string> }> {
  // Prefer OMP's getApiKeyAndHeaders so provider-level headers (e.g. models.json) are included.
  if (typeof registry.getApiKeyAndHeaders === "function") {
    const auth = await registry.getApiKeyAndHeaders(model);
    if (auth?.ok) {
      return { apiKey: auth.apiKey, headers: auth.headers };
    }
    return {};
  }
  const apiKey = typeof registry.getApiKey === "function" ? await registry.getApiKey(model) : undefined;
  const headers =
    typeof registry.resolveModelHeaders === "function"
      ? await registry.resolveModelHeaders(model, signal)
      : undefined;
  return { apiKey, headers };
}

export type AutoExtractDecision = {
  timestamp: string;
  sessionId: string;
  mode: AutoExtractMode;
  chunkId: string;
  stage: "durability" | "novelty" | "queued" | "dry-run" | "dropped";
  judgeModel?: string;
  durabilityScore?: number;
  shouldUpdateScore?: number;
  targetPath?: string;
  retrievedPaths?: string[];
  question?: string;
  instruction?: string;
  context?: string;
  idempotencyKey?: string;
  jobId?: string;
  reason?: string;
};

export type AutoExtractPassResult = {
  mode: AutoExtractMode;
  chunksEvaluated: number;
  chunksPassed: number;
  draftsExtracted: number;
  queued: number;
  logged: number;
  dropped: number;
  savedPaths: string[];
  decisions: AutoExtractDecision[];
  cursorEntryId?: string;
  errors: string[];
};

export type AutoExtractSettings = {
  mode: AutoExtractMode;
  source: "env" | "file" | "default";
  threshold: number;
  idleMs: number;
  minNewTurns: number;
  maxUpdatesPerPass: number;
  settingsFile: string;
  logFile: string;
};

export type AutoExtractDeps = {
  judge: (
    state: string,
    questions: Record<string, NativeQuestion>,
    ctx: AutoExtractContext | undefined,
    signal?: AbortSignal,
  ) => Promise<JudgeResponse>;
  extractDrafts: (
    chunkText: string,
    priorUpdates: PriorVaultUpdate[],
    ctx: AutoExtractContext | undefined,
    signal?: AbortSignal,
  ) => Promise<CandidateDraft[]>;
  readVault: (
    question: string,
    signal?: AbortSignal,
  ) => Promise<{ text: string; retrievalId?: string }>;
  queueUpdate: (
    body: { instruction: string; context: string; targetPath?: string },
    idempotencyKey: string,
    signal?: AbortSignal,
  ) => Promise<{ id?: string; state?: string }>;
  appendLog?: (entry: AutoExtractDecision) => Promise<void>;
};

export const STATUS_KEY = "local-vault-extract";
export const DEFAULT_MODE: AutoExtractMode = "dry-run";
export const DEFAULT_THRESHOLD = 0.65;
export const DEFAULT_IDLE_MS = 90_000;
export const DEFAULT_MIN_NEW_TURNS = 2;
export const DEFAULT_MAX_UPDATES_PER_PASS = 3;
export const DEFAULT_CHUNK_CHAR_BUDGET = 12_000;
const MAX_TOOL_RESULT_CHARS = 400;
const MAX_EXCERPT_CHARS_FOR_JUDGE = 10_000;
const MAX_PRIOR_UPDATE_INSTRUCTION_CHARS = 220;
const EXTRACT_MAX_TOKENS = 2_048;
const TEXT_JUDGE_MAX_TOKENS = 1_024;
const SHUTDOWN_TIMEOUT_MS = 4_000;

export const DURABILITY_JUDGE_INSTRUCTIONS = [
  "Does this coding-agent session chunk contain verified, durable, reusable engineering knowledge",
  "that is NOT already covered by the listed prior vault_update calls?",
  "Count as durable: verified root causes of non-obvious bugs or failure modes, architecture/API/schema/CLI/config",
  "contracts or decisions with rationale, measured benchmarks/limits/resource numbers, working operational",
  "procedures, or explicit persistent user preferences.",
  "Answer false for routine edits, status chatter, typos, unverified guesses, abandoned ideas, raw logs,",
  "or facts already covered by the listed prior vault_update calls.",
].join(" ");

export const EXTRACT_SYSTEM_PROMPT = `You extract self-contained, durable engineering knowledge from a coding-agent session chunk for a long-term Knowledge Vault.

Rules:
- Skip anything already covered by the listed prior vault_update calls.
- Skip routine edits, formatting, transient TODOs, status chatter, raw logs, and unverified guesses.
- Do NOT guess or include any targetPath field. The Vault lookup step selects the target note later.
- Every item must stand completely alone without access to the conversation or workspace: include exact file paths, commands, ports, model IDs, numbers, and caveats (such as provisional or unverified).
- Never include secrets, API keys, bearer tokens, or private credentials.

Return JSON only: an array of 0 to 3 items. Return [] if nothing durable qualifies.
[
  {
    "question": "short lookup question to check if this already exists in the Vault",
    "instruction": "what durable knowledge to add, revise, or reconcile, and why it matters",
    "context": "self-contained facts, evidence, commands, paths, numbers, and caveats"
  }
]`;

export const NOVELTY_JUDGE_INSTRUCTIONS = [
  "Does the proposed Knowledge Vault update add genuinely new durable facts, correct outdated information,",
  "or resolve an ambiguity compared to the existing Vault excerpts?",
  "Answer false if the excerpts already cover the same fact with equal or better accuracy,",
  "or if the proposed update lacks durable, verifiable substance.",
].join(" ");

export const TARGET_PATH_JUDGE_INSTRUCTIONS = [
  "Which retrieved Vault note path is the best non-binding placement hint for this update?",
  "Choose 'omit' if none of the retrieved notes is a clear fit.",
].join(" ");

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]"],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "$1-[REDACTED]"],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "$1_[REDACTED]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd)\s*[:=]\s*["']?)[^\s"',;}]{8,}/gi, "$1[REDACTED]"],
];

export function redactSecrets(input: string): string {
  let text = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseMode(raw: unknown): AutoExtractMode | undefined {
  if (typeof raw !== "string") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "off" || norm === "0" || norm === "false") return "off";
  if (norm === "dry-run" || norm === "dryrun" || norm === "dry") return "dry-run";
  if (norm === "on" || norm === "1" || norm === "true") return "on";
  return undefined;
}

function parseThreshold(raw: string | undefined): number {
  if (!raw) return DEFAULT_THRESHOLD;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 1) return DEFAULT_THRESHOLD;
  return num;
}

export function defaultSettingsFile(): string {
  return (
    process.env.LOCAL_VAULT_SETTINGS_FILE?.trim() ||
    join(homedir(), ".config", "pi", "local-vault-settings.json")
  );
}

export function defaultLogFile(): string {
  return (
    process.env.LOCAL_VAULT_AUTO_EXTRACT_LOG?.trim() ||
    join(homedir(), ".local", "state", "pi-local-vault", "auto-extract.jsonl")
  );
}

export async function loadAutoExtractSettings(): Promise<AutoExtractSettings> {
  const settingsFile = defaultSettingsFile();
  const logFile = defaultLogFile();
  const threshold = parseThreshold(process.env.LOCAL_VAULT_AUTO_EXTRACT_THRESHOLD?.trim());
  const envMode = parseMode(process.env.LOCAL_VAULT_AUTO_EXTRACT);

  let fileMode: AutoExtractMode | undefined;
  try {
    const raw = await readFile(settingsFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isObject(parsed)) {
      fileMode = parseMode(parsed.autoExtract);
    }
  } catch {
    // Missing or unreadable settings file falls back cleanly to default mode.
  }

  const mode: AutoExtractMode = envMode ?? fileMode ?? DEFAULT_MODE;
  const source: AutoExtractSettings["source"] = envMode
    ? "env"
    : fileMode
      ? "file"
      : "default";

  return {
    mode,
    source,
    threshold,
    idleMs: DEFAULT_IDLE_MS,
    minNewTurns: DEFAULT_MIN_NEW_TURNS,
    maxUpdatesPerPass: DEFAULT_MAX_UPDATES_PER_PASS,
    settingsFile,
    logFile,
  };
}

export async function saveAutoExtractMode(
  mode: AutoExtractMode,
  settingsFile = defaultSettingsFile(),
): Promise<void> {
  let existing: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(settingsFile, "utf8")) as unknown;
    if (isObject(parsed)) existing = parsed;
  } catch {
    // Start fresh when the file does not yet exist.
  }
  existing.autoExtract = mode;
  await mkdir(dirname(settingsFile), { recursive: true });
  await writeFile(settingsFile, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
}

function truncate(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

function stripSystemTags(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<advisory[\s\S]*?<\/advisory>/gi, "")
    .trim();
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function summarizeToolCalls(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const lines: string[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type !== "toolCall" && block.type !== "tool_use") continue;
    const name = asString(block.name) ?? "tool";
    const args = isObject(block.arguments)
      ? block.arguments
      : isObject(block.input)
        ? block.input
        : {};
    if (name === "vault_update") {
      const target = asString(args.targetPath);
      const instr = asString(args.instruction) ?? "";
      lines.push(
        `[tool:vault_update${target ? ` target=${target}` : ""}] ${truncate(instr, MAX_PRIOR_UPDATE_INSTRUCTION_CHARS)}`,
      );
    } else if (name === "vault_read") {
      const q = asString(args.question) ?? asString(args.query) ?? "";
      lines.push(`[tool:vault_read] ${truncate(q, 140)}`);
    } else if (name === "edit" || name === "write" || name === "read") {
      const path = asString(args.path) ?? "";
      lines.push(`[tool:${name}] ${truncate(path, 140)}`);
    } else if (name === "bash") {
      const cmd = asString(args.command) ?? "";
      lines.push(`[tool:bash] ${truncate(cmd, 140)}`);
    } else {
      lines.push(`[tool:${name}]`);
    }
  }
  return lines;
}

function entryIdOf(entry: unknown): string | undefined {
  if (!isObject(entry)) return undefined;
  return asString(entry.id);
}

function entryMessage(entry: unknown): Record<string, unknown> | undefined {
  if (!isObject(entry)) return undefined;
  if (entry.type === "message" && isObject(entry.message)) return entry.message;
  return undefined;
}

export function extractPriorUpdates(entries: unknown[]): PriorVaultUpdate[] {
  const seen = new Set<string>();
  const updates: PriorVaultUpdate[] = [];
  for (const entry of entries) {
    const msg = entryMessage(entry);
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isObject(block)) continue;
      if (block.type !== "toolCall" && block.type !== "tool_use") continue;
      if (block.name !== "vault_update") continue;
      const args = isObject(block.arguments)
        ? block.arguments
        : isObject(block.input)
          ? block.input
          : {};
      const instruction = asString(args.instruction);
      if (!instruction) continue;
      const targetPath = asString(args.targetPath);
      const summary = truncate(redactSecrets(instruction), MAX_PRIOR_UPDATE_INSTRUCTION_CHARS);
      const key = `${targetPath ?? ""}|${summary}`;
      if (seen.has(key)) continue;
      seen.add(key);
      updates.push(targetPath ? { targetPath, instruction: summary } : { instruction: summary });
    }
  }
  return updates;
}

export function sliceEntriesAfterCursor(
  entries: unknown[],
  cursorEntryId: string | undefined,
): unknown[] {
  if (!cursorEntryId) return entries;
  const idx = entries.findIndex((entry) => entryIdOf(entry) === cursorEntryId);
  if (idx === -1) return entries;
  return entries.slice(idx + 1);
}

export function chunkSessionEntries(
  entries: unknown[],
  options: { maxChars?: number } = {},
): SessionChunk[] {
  const maxChars = options.maxChars ?? DEFAULT_CHUNK_CHAR_BUDGET;
  const items: Array<{ entryId?: string; isTurn: boolean; text: string }> = [];

  for (const entry of entries) {
    const msg = entryMessage(entry);
    if (!msg) continue;
    const role = asString(msg.role);
    const entryId = entryIdOf(entry);

    if (role === "user") {
      const text = redactSecrets(stripSystemTags(extractMessageText(msg.content)));
      if (!text) continue;
      items.push({ entryId, isTurn: true, text: `USER:\n${text}` });
      continue;
    }

    if (role === "assistant") {
      const body = redactSecrets(extractMessageText(msg.content));
      const toolSummaries = summarizeToolCalls(msg.content).map(redactSecrets);
      const parts: string[] = [];
      if (body) parts.push(`ASSISTANT:\n${body}`);
      if (toolSummaries.length > 0) parts.push(toolSummaries.join("\n"));
      if (parts.length === 0) continue;
      items.push({ entryId, isTurn: true, text: parts.join("\n") });
      continue;
    }

    if (role === "toolResult" || role === "tool") {
      const toolName = asString(msg.toolName) ?? asString(msg.name) ?? "tool";
      if (toolName === "vault_read" || toolName === "vault_get") continue;
      const raw = redactSecrets(extractMessageText(msg.content));
      const isError = msg.isError === true;
      if (!raw && !isError) continue;
      const label = isError ? `RESULT(${toolName}, error)` : `RESULT(${toolName})`;
      items.push({ entryId, isTurn: false, text: `${label}: ${truncate(raw, MAX_TOOL_RESULT_CHARS)}` });
    }
  }

  const chunks: SessionChunk[] = [];
  let buffer: typeof items = [];
  let bufferLen = 0;

  const flush = () => {
    if (buffer.length === 0) return;
    const turnCount = buffer.filter((item) => item.isTurn).length;
    const text = buffer.map((item) => item.text).join("\n\n");
    const index = chunks.length + 1;
    chunks.push({
      id: `chunk-${index}`,
      startEntryId: buffer[0]?.entryId,
      endEntryId: buffer[buffer.length - 1]?.entryId,
      turnCount,
      text,
    });
    buffer = [];
    bufferLen = 0;
  };

  for (const item of items) {
    const itemLen = item.text.length + 2;
    if (buffer.length > 0 && bufferLen + itemLen > maxChars) {
      flush();
    }
    if (item.text.length > maxChars) {
      buffer.push({ ...item, text: item.text.slice(0, maxChars) });
      bufferLen = maxChars;
      flush();
      continue;
    }
    buffer.push(item);
    bufferLen += itemLen;
  }
  flush();

  return chunks;
}

export function formatPriorUpdates(priorUpdates: PriorVaultUpdate[]): string {
  if (priorUpdates.length === 0) return "(none in this session)";
  return priorUpdates
    .map((item, idx) => {
      const target = item.targetPath ? ` [${item.targetPath}]` : "";
      return `${idx + 1}.${target} ${item.instruction}`;
    })
    .join("\n");
}

export function extractRetrievedPaths(plainText: string): string[] {
  const seen = new Set<string>();
  for (const match of plainText.matchAll(/^\[(N\d+)(?:\.E\d+)?\]\s+"([^"]+)"/gm)) {
    const path = match[2]?.trim();
    if (path) seen.add(path);
  }
  return [...seen];
}

export function readBoolProbability(answer: RawJudgeAnswer | undefined): number {
  if (!answer) throw new Error("Judge returned no answer for bool question.");
  // Native judgment APIs may return `noul` or `bool` (matching jev-decision/core.ts).
  const raw = typeof answer.noul === "number" ? answer.noul : answer.bool;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error("Judge returned no valid boolean probability.");
  }
  return Math.min(1, Math.max(0, raw));
}

export function readChoiceSelection(
  answer: RawJudgeAnswer | undefined,
  allowedOptions: string[],
): string | undefined {
  if (!answer || allowedOptions.length === 0) return undefined;
  const allowed = new Set(allowedOptions);
  if (typeof answer.choice === "string" && allowed.has(answer.choice)) {
    return answer.choice;
  }
  const probs = answer.probabilities;
  if (!isObject(probs)) return undefined;
  let bestOption: string | undefined;
  let bestProb = -Infinity;
  for (const opt of allowedOptions) {
    const val = probs[opt];
    if (typeof val === "number" && Number.isFinite(val) && val > bestProb) {
      bestProb = val;
      bestOption = opt;
    }
  }
  return bestOption;
}

export function parseCandidateDrafts(rawText: string): CandidateDraft[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("[");
    const end = unfenced.lastIndexOf("]");
    if (start === -1 || end <= start) return [];
    try {
      parsed = JSON.parse(unfenced.slice(start, end + 1));
    } catch {
      return [];
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : isObject(parsed) && Array.isArray(parsed.items)
      ? parsed.items
      : [];

  const drafts: CandidateDraft[] = [];
  for (const item of list) {
    if (!isObject(item)) continue;
    const question = asString(item.question);
    const instruction = asString(item.instruction);
    const context = asString(item.context);
    if (!question || !instruction || !context) continue;
    // Deliberately ignore any targetPath field the extractor might emit.
    drafts.push({
      question: redactSecrets(question),
      instruction: redactSecrets(instruction),
      context: redactSecrets(context),
    });
  }
  return drafts;
}

function extractAssistantText(response: unknown): string {
  if (!isObject(response)) return "";
  if (typeof response.text === "string") return response.text.trim();
  if (!Array.isArray(response.content)) return "";
  const parts: string[] = [];
  for (const block of response.content) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

export function buildIdempotencyKey(
  sessionId: string,
  chunk: SessionChunk,
  draft: CandidateDraft,
): string {
  const hash = createHash("sha256")
    .update(`${sessionId}\n${chunk.startEntryId ?? ""}\n${chunk.endEntryId ?? ""}\n${draft.instruction}\n${draft.context}`)
    .digest("hex")
    .slice(0, 32);
  return `auto-extract-${hash}`;
}

export async function runNativeJudge(
  state: string,
  questions: Record<string, NativeQuestion>,
  ctx: AutoExtractContext | undefined,
  signal?: AbortSignal,
): Promise<JudgeResponse> {
  const resolver = ctx?.models?.resolve;
  const registry = ctx?.modelRegistry;
  if (!resolver || !registry) {
    throw new Error("OMP model resolver/registry unavailable for @judge.");
  }

  let piAi: Record<string, unknown>;
  try {
    // Literal dynamic import so OMP rewrites it to its host copy while standalone tsc/tests stay green.
    // @ts-expect-error -- provided at runtime by host OMP, not installed as an npm dependency.
    piAi = (await import("@oh-my-pi/pi-ai")) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`@oh-my-pi/pi-ai runtime unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }

  const judgeQuestions = piAi.judgeQuestions as
    | ((q: Record<string, NativeQuestion>) => unknown)
    | undefined;
  const isJudgmentApi = piAi.isJudgmentApi as ((api: unknown) => boolean) | undefined;

  const roleJudge = resolver("@judge");
  // OMP 19.4.10's getAvailable() defaults to "chat" and hides native judgment models (e.g. stencil/jev-latest).
  const isNative = (m: RuntimeModel | undefined): m is RuntimeModel =>
    Boolean(m) && typeof isJudgmentApi === "function" && isJudgmentApi(m?.api);
  let allModels = registry.getAvailable?.("all") ?? [];
  if (allModels.every((m) => !isNative(m)) && typeof registry.awaitInitialBackgroundRefresh === "function") {
    await registry.awaitInitialBackgroundRefresh();
    allModels = registry.getAvailable?.("all") ?? allModels;
  }
  const configuredJudge = await findConfiguredJudgeModel(registry, isNative);
  const nativeAvailable = allModels.find(isNative);
  const model =
    configuredJudge ??
    (isNative(roleJudge) ? roleJudge : undefined) ??
    nativeAvailable ??
    roleJudge ??
    resolver("@tiny") ??
    resolver("@smol");
  if (!model) {
    throw new Error("Model role @judge (and native/chat fallbacks) is not configured.");
  }
  const modelLabel =
    model.provider && model.id ? `${model.provider}/${model.id}` : model.id ?? "unknown";
  const createNativeJudge = piAi.createNativeJudge as
    | ((
        model: RuntimeModel,
        opts: { apiKey?: string; headers?: Record<string, string> },
      ) => { judge: (payload: unknown, opts?: { signal?: AbortSignal }) => Promise<JudgeResponse> })
    | undefined;
  const TextJudge = piAi.TextJudge as
    | (new (opts: Record<string, unknown>) => {
        judge: (payload: unknown, opts?: { signal?: AbortSignal }) => Promise<JudgeResponse>;
      })
    | undefined;
  const completeSimple = piAi.completeSimple as
    | ((
        model: RuntimeModel,
        context: {
          systemPrompt: string;
          messages: Array<{ role: "user"; content: string; timestamp: number }>;
        },
        options?: Record<string, unknown>,
      ) => Promise<unknown>)
    | undefined;

  if (typeof judgeQuestions !== "function") {
    throw new Error("@oh-my-pi/pi-ai does not export judgeQuestions.");
  }

  const { apiKey, headers } = await resolveModelAuth(registry, model, signal);
  const payload = {
    state,
    questions: judgeQuestions(questions),
  };

  if (typeof isJudgmentApi === "function" && isJudgmentApi(model.api) && typeof createNativeJudge === "function") {
    const judge = createNativeJudge(model, { apiKey, headers });
    const response = await judge.judge(payload, { signal });
    return { ...response, model: response.model ?? modelLabel };
  }

  if (typeof TextJudge !== "function" || typeof completeSimple !== "function") {
    throw new Error("Neither native judgment API nor TextJudge fallback is available for @judge.");
  }

  const judge = new TextJudge({
    api: model.api,
    provider: model.provider,
    model: model.requestModelId ?? model.id,
    parseRetries: 1,
    complete: async (prompt: { system: string; user: string }, opts?: { signal?: AbortSignal }) => {
      const msg = (await completeSimple(
        model,
        {
          systemPrompt: prompt.system,
          messages: [{ role: "user", content: prompt.user, timestamp: Date.now() }],
        },
        {
          apiKey,
          headers,
          maxTokens: TEXT_JUDGE_MAX_TOKENS,
          signal: opts?.signal ?? signal,
        },
      )) as { usage?: unknown };
      return { text: extractAssistantText(msg), usage: msg?.usage };
    },
  });
  const response = await judge.judge(payload, { signal });
  return { ...response, model: `text:${response.model ?? modelLabel}` };
}

export async function runTinyDraftExtractor(
  chunkText: string,
  priorUpdates: PriorVaultUpdate[],
  ctx: AutoExtractContext | undefined,
  signal?: AbortSignal,
): Promise<CandidateDraft[]> {
  const resolver = ctx?.models?.resolve;
  const registry = ctx?.modelRegistry;
  if (!resolver || !registry) {
    throw new Error("OMP model resolver/registry unavailable for @tiny.");
  }
  const model = resolver("@tiny") ?? resolver("@smol");
  if (!model) {
    throw new Error("Model role @tiny (and fallback @smol) is not configured.");
  }

  const promptContext = {
    systemPrompt: EXTRACT_SYSTEM_PROMPT,
    messages: [
      {
        role: "user" as const,
        content: [
          "Prior vault_update calls already made in this session:",
          formatPriorUpdates(priorUpdates),
          "",
          "Session chunk:",
          chunkText,
        ].join("\n"),
        timestamp: Date.now(),
      },
    ],
  };

  if (typeof registry.complete === "function") {
    const response = await registry.complete(model, promptContext, {
      maxTokens: EXTRACT_MAX_TOKENS,
      toolChoice: "none",
      signal,
    });
    return parseCandidateDrafts(extractAssistantText(response));
  }

  let completeSimple:
    | ((
        model: RuntimeModel,
        context: typeof promptContext,
        options?: Record<string, unknown>,
      ) => Promise<unknown>)
    | undefined;
  try {
    // @ts-expect-error -- provided at runtime by host OMP, not installed as an npm dependency.
    const piAi = (await import("@oh-my-pi/pi-ai")) as {
      completeSimple?: typeof completeSimple;
    };
    completeSimple = piAi.completeSimple;
  } catch (error) {
    throw new Error(`@oh-my-pi/pi-ai runtime unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof completeSimple !== "function") {
    throw new Error("@oh-my-pi/pi-ai does not export completeSimple.");
  }

  const { apiKey, headers } = await resolveModelAuth(registry, model, signal);

  const response = await completeSimple(model, promptContext, {
    apiKey,
    headers,
    maxTokens: EXTRACT_MAX_TOKENS,
    toolChoice: "none",
    signal,
  });
  return parseCandidateDrafts(extractAssistantText(response));
}

export async function runAutoExtractPass(input: {
  entries: unknown[];
  priorUpdates: PriorVaultUpdate[];
  sessionId: string;
  settings: AutoExtractSettings;
  ctx?: AutoExtractContext;
  deps: AutoExtractDeps;
  signal?: AbortSignal;
}): Promise<AutoExtractPassResult> {
  const { entries, priorUpdates, sessionId, settings, ctx, deps, signal } = input;
  const result: AutoExtractPassResult = {
    mode: settings.mode,
    chunksEvaluated: 0,
    chunksPassed: 0,
    draftsExtracted: 0,
    queued: 0,
    logged: 0,
    dropped: 0,
    savedPaths: [],
    decisions: [],
    errors: [],
  };

  if (settings.mode === "off") return result;

  const chunks = chunkSessionEntries(entries);
  if (chunks.length === 0) return result;
  result.cursorEntryId = chunks[chunks.length - 1]?.endEntryId;

  const recordDecision = async (decision: AutoExtractDecision) => {
    result.decisions.push(decision);
    if (deps.appendLog) {
      await deps.appendLog(decision);
    }
  };

  const workingPriors = [...priorUpdates];

  try {
    ctx?.ui?.setStatus?.(
      STATUS_KEY,
      `Vault: checking ${chunks.length} chunk${chunks.length === 1 ? "" : "s"}…`,
    );

    for (const chunk of chunks) {
      if (signal?.aborted) break;
      if (result.queued + result.logged >= settings.maxUpdatesPerPass) break;
      result.chunksEvaluated += 1;

      // Stage 1: native @judge durability gate (bool). Recompute inside loop so later chunks see earlier queued updates.
      const durabilityState = [
        "Prior vault_update calls already made in this session:",
        formatPriorUpdates(workingPriors),
        "",
        "Session chunk:",
        chunk.text,
      ].join("\n");

      let durabilityScore: number;
      let judgeModel: string | undefined;
      try {
        const res = await deps.judge(
          durabilityState,
          { durable: { type: "bool", instructions: DURABILITY_JUDGE_INSTRUCTIONS } },
          ctx,
          signal,
        );
        durabilityScore = readBoolProbability(res.answers?.durable);
        judgeModel = res.model;
      } catch (error) {
        result.errors.push(`durability(${chunk.id}): ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }

      if (durabilityScore < settings.threshold) {
        result.dropped += 1;
        await recordDecision({
          timestamp: new Date().toISOString(),
          sessionId,
          mode: settings.mode,
          chunkId: chunk.id,
          stage: "dropped",
          judgeModel,
          durabilityScore,
          reason: `durability ${durabilityScore.toFixed(2)} < ${settings.threshold.toFixed(2)}`,
        });
        continue;
      }

      result.chunksPassed += 1;

      // Stage 2: @tiny extracts self-contained drafts without guessing targetPath.
      let drafts: CandidateDraft[];
      try {
        drafts = await deps.extractDrafts(chunk.text, workingPriors, ctx, signal);
      } catch (error) {
        result.errors.push(`extract(${chunk.id}): ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }

      result.draftsExtracted += drafts.length;
      if (drafts.length === 0) {
        result.dropped += 1;
        await recordDecision({
          timestamp: new Date().toISOString(),
          sessionId,
          mode: settings.mode,
          chunkId: chunk.id,
          stage: "dropped",
          durabilityScore,
          reason: "extractor returned no drafts",
        });
        continue;
      }

      for (const draft of drafts) {
        if (signal?.aborted) break;
        if (result.queued + result.logged >= settings.maxUpdatesPerPass) break;

        // Stage 3: deterministic POST /v1/read lookup (zero LLM calls).
        let readText = "";
        try {
          const readRes = await deps.readVault(draft.question, signal);
          readText = readRes.text;
        } catch (error) {
          result.errors.push(`read(${chunk.id}): ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }

        const retrievedPaths = extractRetrievedPaths(readText);
        const excerptsForJudge = readText.slice(0, MAX_EXCERPT_CHARS_FOR_JUDGE);

        // Stage 4: native @judge novelty bool + targetPath choice (strictly from retrieved paths + "omit").
        const noveltyQuestions: Record<string, NativeQuestion> = {
          shouldUpdate: { type: "bool", instructions: NOVELTY_JUDGE_INSTRUCTIONS },
        };
        const pathOptions = [...retrievedPaths, "omit"];
        if (retrievedPaths.length > 0) {
          noveltyQuestions.targetPath = {
            type: "choice",
            instructions: TARGET_PATH_JUDGE_INSTRUCTIONS,
            criteria: Object.fromEntries(pathOptions.map((path) => [path, null])),
          };
        }

        const noveltyState = [
          "Proposed Vault update:",
          `Instruction: ${draft.instruction}`,
          `Context: ${draft.context}`,
          "",
          "Existing Vault excerpts retrieved for comparison:",
          excerptsForJudge || "(no matching Vault notes found)",
        ].join("\n");

        let shouldUpdateScore: number;
        let selectedPath: string | undefined;
        let noveltyJudgeModel = judgeModel;
        try {
          const res = await deps.judge(noveltyState, noveltyQuestions, ctx, signal);
          shouldUpdateScore = readBoolProbability(res.answers?.shouldUpdate);
          if (res.model) noveltyJudgeModel = res.model;
          if (retrievedPaths.length > 0) {
            const picked = readChoiceSelection(res.answers?.targetPath, pathOptions);
            if (picked && picked !== "omit") selectedPath = picked;
          }
        } catch (error) {
          result.errors.push(`novelty(${chunk.id}): ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }

        if (shouldUpdateScore < settings.threshold) {
          result.dropped += 1;
          await recordDecision({
            timestamp: new Date().toISOString(),
            sessionId,
            mode: settings.mode,
            chunkId: chunk.id,
            stage: "dropped",
            judgeModel: noveltyJudgeModel,
            durabilityScore,
            shouldUpdateScore,
            retrievedPaths,
            question: draft.question,
            instruction: draft.instruction,
            reason: `novelty ${shouldUpdateScore.toFixed(2)} < ${settings.threshold.toFixed(2)}`,
          });
          continue;
        }

        const idempotencyKey = buildIdempotencyKey(sessionId, chunk, draft);
        if (settings.mode === "dry-run") {
          result.logged += 1;
          if (selectedPath) result.savedPaths.push(selectedPath);
          await recordDecision({
            timestamp: new Date().toISOString(),
            sessionId,
            mode: settings.mode,
            chunkId: chunk.id,
            stage: "dry-run",
            judgeModel: noveltyJudgeModel,
            durabilityScore,
            shouldUpdateScore,
            targetPath: selectedPath,
            retrievedPaths,
            question: draft.question,
            instruction: draft.instruction,
            context: draft.context,
            idempotencyKey,
          });
          continue;
        }

        const payload: { instruction: string; context: string; targetPath?: string } = {
          instruction: draft.instruction,
          context: draft.context,
        };
        if (selectedPath) payload.targetPath = selectedPath;

        try {
          const queued = await deps.queueUpdate(payload, idempotencyKey, signal);
          result.queued += 1;
          if (selectedPath) result.savedPaths.push(selectedPath);
          workingPriors.push(
            selectedPath
              ? { targetPath: selectedPath, instruction: truncate(draft.instruction, MAX_PRIOR_UPDATE_INSTRUCTION_CHARS) }
              : { instruction: truncate(draft.instruction, MAX_PRIOR_UPDATE_INSTRUCTION_CHARS) },
          );
          await recordDecision({
            timestamp: new Date().toISOString(),
            sessionId,
            mode: settings.mode,
            chunkId: chunk.id,
            stage: "queued",
            judgeModel: noveltyJudgeModel,
            durabilityScore,
            shouldUpdateScore,
            targetPath: selectedPath,
            retrievedPaths,
            question: draft.question,
            instruction: draft.instruction,
            context: draft.context,
            idempotencyKey,
            jobId: queued.id,
          });
        } catch (error) {
          result.errors.push(`queue(${chunk.id}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  } finally {
    ctx?.ui?.setStatus?.(STATUS_KEY, undefined);
  }

  const notice = formatCompletionNotice(result);
  if (notice) {
    ctx?.ui?.notify?.(notice, "info");
  }

  return result;
}

export function formatCompletionNotice(result: AutoExtractPassResult): string | undefined {
  if (result.mode === "on" && result.queued > 0) {
    if (result.queued === 1 && result.savedPaths[0]) {
      return `Vault: queued 1 update (${result.savedPaths[0]})`;
    }
    return `Vault: queued ${result.queued} update${result.queued === 1 ? "" : "s"} from session`;
  }
  if (result.mode === "dry-run" && result.logged > 0) {
    return `Vault: dry-run logged ${result.logged} candidate${result.logged === 1 ? "" : "s"}`;
  }
  return undefined;
}

async function appendJsonlLog(logFile: string, entry: AutoExtractDecision): Promise<void> {
  await mkdir(dirname(logFile), { recursive: true });
  await appendFile(logFile, `${JSON.stringify(entry)}\n`, "utf8");
}

function countTurns(entries: unknown[]): number {
  let count = 0;
  for (const entry of entries) {
    const msg = entryMessage(entry);
    if (!msg) continue;
    if (msg.role === "user" || msg.role === "assistant") count += 1;
  }
  return count;
}

export function createAutoExtractController(options: {
  readVault: AutoExtractDeps["readVault"];
  queueUpdate: AutoExtractDeps["queueUpdate"];
  deps?: Partial<AutoExtractDeps>;
  loadSettings?: () => Promise<AutoExtractSettings>;
  saveMode?: (mode: AutoExtractMode, settingsFile?: string) => Promise<void>;
}) {
  const loadSettings = options.loadSettings ?? loadAutoExtractSettings;
  const saveMode = options.saveMode ?? saveAutoExtractMode;

  let cursorEntryId: string | undefined;
  let sessionId = "unknown";
  let priorUpdates: PriorVaultUpdate[] = [];
  let idleTimer: NodeJS.Timeout | undefined;
  let inFlight: Promise<AutoExtractPassResult | undefined> | undefined;
  let lastContext: AutoExtractContext | undefined;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const syncSession = (ctx: AutoExtractContext | undefined, resetCursor: boolean) => {
    if (ctx) lastContext = ctx;
    const nextSessionId = ctx?.sessionManager?.getSessionId?.() ?? sessionId;
    if (resetCursor || nextSessionId !== sessionId) {
      cursorEntryId = undefined;
      priorUpdates = [];
      sessionId = nextSessionId;
    }
    const branch = ctx?.sessionManager?.getBranch?.();
    if (Array.isArray(branch)) {
      const scanned = extractPriorUpdates(branch);
      for (const item of scanned) recordPriorUpdate(item);
    }
  };

  const recordPriorUpdate = (update: PriorVaultUpdate) => {
    const instr = truncate(redactSecrets(update.instruction), MAX_PRIOR_UPDATE_INSTRUCTION_CHARS);
    if (!instr) return;
    const exists = priorUpdates.some(
      (p) => (p.targetPath ?? "") === (update.targetPath ?? "") && p.instruction === instr,
    );
    if (!exists) {
      priorUpdates.push(
        update.targetPath
          ? { targetPath: update.targetPath, instruction: instr }
          : { instruction: instr },
      );
    }
  };

  const trigger = async (
    reason: "compact" | "idle" | "switch" | "shutdown" | "manual",
    entriesOverride: unknown[] | undefined,
    ctx: AutoExtractContext | undefined,
    opts?: { force?: boolean; timeoutMs?: number },
  ): Promise<AutoExtractPassResult | undefined> => {
    if (ctx) lastContext = ctx;
    const settings = await loadSettings();
    if (settings.mode === "off" && !opts?.force) return undefined;
    if (inFlight) return inFlight;

    const rawBranch = entriesOverride ?? lastContext?.sessionManager?.getBranch?.();
    if (!Array.isArray(rawBranch) || rawBranch.length === 0) return undefined;

    const pending = opts?.force ? rawBranch : sliceEntriesAfterCursor(rawBranch, cursorEntryId);
    const turns = countTurns(pending);
    if (turns === 0) return undefined;
    if (reason === "idle" && turns < settings.minNewTurns) return undefined;

    const scannedPriors = extractPriorUpdates(rawBranch);
    for (const item of scannedPriors) recordPriorUpdate(item);

    const controller = new AbortController();
    const timeoutMs = opts?.timeoutMs ?? (reason === "shutdown" ? SHUTDOWN_TIMEOUT_MS : undefined);
    const timer =
      timeoutMs !== undefined
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;

    const deps: AutoExtractDeps = {
      judge: options.deps?.judge ?? runNativeJudge,
      extractDrafts: options.deps?.extractDrafts ?? runTinyDraftExtractor,
      readVault: options.deps?.readVault ?? options.readVault,
      queueUpdate: options.deps?.queueUpdate ?? options.queueUpdate,
      appendLog:
        options.deps?.appendLog ??
        ((entry) => appendJsonlLog(settings.logFile, entry)),
    };

    inFlight = runAutoExtractPass({
      entries: pending,
      priorUpdates: [...priorUpdates],
      sessionId,
      settings,
      ctx: lastContext,
      deps,
      signal: controller.signal,
    })
      .then((res) => {
        if (res.cursorEntryId && res.errors.length === 0 && !controller.signal.aborted) {
          cursorEntryId = res.cursorEntryId;
        }
        return res;
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        inFlight = undefined;
      });

    return inFlight;
  };

  const scheduleIdle = async (ctx: AutoExtractContext | undefined) => {
    clearIdleTimer();
    const settings = await loadSettings();
    if (settings.mode === "off") return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      void trigger("idle", undefined, ctx);
    }, settings.idleMs);
    if (typeof idleTimer.unref === "function") idleTimer.unref();
  };

  return {
    recordPriorUpdate,
    clearIdleTimer,
    syncSession,
    scheduleIdle,
    trigger,
    async statusText(): Promise<string> {
      const s = await loadSettings();
      return [
        `Vault auto-extract: ${s.mode} (source: ${s.source})`,
        `Threshold: ${s.threshold} | idle: ${Math.round(s.idleMs / 1000)}s | max/pass: ${s.maxUpdatesPerPass}`,
        `Prior vault_update calls tracked: ${priorUpdates.length}`,
        `Cursor: ${cursorEntryId ?? "(start)"}`,
        `Settings: ${s.settingsFile}`,
        `Dry-run log: ${s.logFile}`,
      ].join("\n");
    },
    async setMode(mode: AutoExtractMode): Promise<AutoExtractSettings> {
      await saveMode(mode);
      if (mode === "off") clearIdleTimer();
      return loadSettings();
    },
    getState() {
      return {
        sessionId,
        cursorEntryId,
        priorUpdateCount: priorUpdates.length,
      };
    },
  };
}
