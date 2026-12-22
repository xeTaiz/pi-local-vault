import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  type AutoExtractContext,
  type AutoExtractMode,
  createAutoExtractController,
} from "./auto_extract.js";

const REQUEST_TIMEOUT_MS = 120_000;
const MAX_ERROR_BODY_CHARS = 2_000;
// Generous ceiling so reasoning-enabled @smol models do not exhaust maxTokens
// on internal thinking before finishing a <1,000-token visible summary.
const SUMMARY_MAX_TOKENS = 2_500;

export const VAULT_SUMMARY_SYSTEM_PROMPT = `You distill retrieved Knowledge Vault excerpts into a concise, accurate answer for another engineering agent.

Rules:
- Use ONLY facts present in the supplied excerpts. Never invent, extrapolate, or fill gaps from general knowledge.
- Answer the user's question directly and concisely; stay well under 1,000 tokens.
- Preserve exact file paths, commands, ports, version numbers, model IDs, dates, thresholds, and caveats (such as provisional, outdated, unverified, or not-yet-implemented status).
- If the excerpts conflict, state both claims with their dates or sources rather than silently picking one.
- If the excerpts do not answer part or all of the question, state explicitly what is missing.
- Cite supporting nodes inline as [N001] (matching the excerpt headers). Do not add a separate bibliography; the caller appends the source list.
- Output plain Markdown with no preamble or meta-commentary.`;

type JsonPayload = null | boolean | number | string | JsonPayload[] | { [key: string]: JsonPayload };

type JsonObject = { [key: string]: JsonPayload };

type ReadDetail = "summary" | "default" | "detailed";

type RuntimeModel = {
  provider?: string;
  id?: string;
};

type RuntimeContext = {
  models?: {
    resolve?: (spec: string) => RuntimeModel | undefined;
  };
  modelRegistry?: {
    complete?: (
      model: RuntimeModel,
      context: {
        systemPrompt: string;
        messages: Array<{ role: "user"; content: string; timestamp: number }>;
      },
      options?: Record<string, unknown>,
    ) => Promise<unknown>;
    getApiKey?: (model: RuntimeModel) => Promise<string | undefined>;
    resolveModelHeaders?: (model: RuntimeModel, signal?: AbortSignal) => Promise<Record<string, string> | undefined>;
  };
};

class RemoteVaultHttpError extends Error {
  constructor(
    readonly status: number,
    readonly payload: JsonPayload,
    message: string,
  ) {
    super(message);
    this.name = "RemoteVaultHttpError";
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isTailnetIpv4(hostname: string): boolean {
  const octets = hostname.split(".");
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet))) {
    return false;
  }
  const values = octets.map(Number);
  return values.every((value) => value >= 0 && value <= 255) && values[0] === 100 && values[1] >= 64 && values[1] <= 127;
}

function tailnetDnsSuffix(): string | undefined {
  const raw = process.env.LOCAL_VAULT_TAILNET_DNS_SUFFIX?.trim();
  if (!raw) return undefined;
  const suffix = raw.replace(/^\./, "").replace(/\.$/, "").toLowerCase();
  if (
    suffix.length > 253 ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(suffix) ||
    suffix.includes("..")
  ) {
    throw new Error("LOCAL_VAULT_TAILNET_DNS_SUFFIX must be a valid DNS suffix");
  }
  return suffix;
}

function isTailnetDnsName(hostname: string, suffix: string | undefined): boolean {
  return suffix !== undefined && hostname.toLowerCase().endsWith(`.${suffix}`);
}

function remoteConfig(): { baseUrl: string; tokenFile: string } {
  const configuredUrl = process.env.LOCAL_VAULT_URL ?? "http://127.0.0.1:8088";
  const secretsDir = process.env.AGENT_SECRETS_DIR || join(homedir(), ".config", "agent-secrets");
  const tokenFile =
    process.env.LOCAL_VAULT_TOKEN_FILE || join(secretsDir, "shared", "local-vault.token");

  let url: URL;
  try {
    url = new URL(configuredUrl);
  } catch {
    throw new Error("LOCAL_VAULT_URL must be a valid absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("LOCAL_VAULT_URL must use HTTP or HTTPS");
  }
  const loopbackHosts: Record<string, true> = {
    "127.0.0.1": true,
    localhost: true,
    "::1": true,
    "[::1]": true,
  };
  const dnsSuffix = tailnetDnsSuffix();
  if (
    url.protocol === "http:" &&
    !loopbackHosts[url.hostname] &&
    !isTailnetIpv4(url.hostname) &&
    !isTailnetDnsName(url.hostname, dnsSuffix)
  ) {
    throw new Error(
      "LOCAL_VAULT_URL must use HTTPS except for loopback, Tailnet IPv4 " +
        "(100.64.0.0/10), or a hostname below LOCAL_VAULT_TAILNET_DNS_SUFFIX",
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("LOCAL_VAULT_URL must not contain credentials, a query, or a fragment");
  }

  return { baseUrl: url.toString().replace(/\/$/, ""), tokenFile };
}

async function bearerToken(tokenFile: string): Promise<string> {
  let token: string;
  try {
    token = (await readFile(tokenFile, "utf8")).trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read LOCAL_VAULT_TOKEN_FILE: ${detail}`);
  }
  if (!token) {
    throw new Error("LOCAL_VAULT_TOKEN_FILE is empty");
  }
  return token;
}

function parsePayload(body: string): JsonPayload {
  if (!body) return null;
  try {
    return JSON.parse(body) as JsonPayload;
  } catch {
    return body;
  }
}

function errorDetail(payload: JsonPayload): string {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return (text || "empty response body").slice(0, MAX_ERROR_BODY_CHARS);
}

type RawResponse = { body: string; headers: Headers };

async function requestRaw(
  method: "GET" | "POST",
  endpoint:
    | "/v1/read"
    | "/v1/get"
    | "/v1/updates"
    | "/v1/update"
    | "/v1/research"
    | `/v1/jobs/${string}`,
  body: unknown,
  signal?: AbortSignal,
  idempotencyKey?: string,
  accept = "application/json",
): Promise<RawResponse> {
  const { baseUrl, tokenFile } = remoteConfig();
  const token = await bearerToken(tokenFile);
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort(signal?.reason);
  if (signal?.aborted) abortFromCaller();
  else signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      accept,
      authorization: `Bearer ${token}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey) headers["x-idempotency-key"] = idempotencyKey;

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new Error(`Remote Vault request timed out after ${REQUEST_TIMEOUT_MS} ms`);
      }
      if (signal?.aborted) throw new Error("Remote Vault request was aborted");
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Remote Vault network error: ${detail}`);
    }

    let responseBody: string;
    try {
      responseBody = await response.text();
    } catch (error) {
      if (timedOut) {
        throw new Error(`Remote Vault request timed out after ${REQUEST_TIMEOUT_MS} ms`);
      }
      if (signal?.aborted) throw new Error("Remote Vault request was aborted");
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Remote Vault network error while reading the response: ${detail}`);
    }

    if (!response.ok) {
      const payload = parsePayload(responseBody);
      throw new RemoteVaultHttpError(
        response.status,
        payload,
        `Remote Vault ${method} ${endpoint} failed with HTTP ${response.status}: ${errorDetail(payload)}`,
      );
    }
    return { body: responseBody, headers: response.headers };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortFromCaller);
  }
}

async function request(
  method: "GET" | "POST",
  endpoint: Parameters<typeof requestRaw>[1],
  body: unknown,
  signal?: AbortSignal,
  idempotencyKey?: string,
): Promise<JsonPayload> {
  const { body: responseBody } = await requestRaw(method, endpoint, body, signal, idempotencyKey);
  return parsePayload(responseBody);
}

async function submitUpdate(args: unknown, signal?: AbortSignal): Promise<JsonPayload> {
  const idempotencyKey = randomUUID();
  try {
    return await request("POST", "/v1/updates", args, signal, idempotencyKey);
  } catch (error) {
    if (!(error instanceof RemoteVaultHttpError) || (error.status !== 404 && error.status !== 405)) {
      throw error;
    }
    return request("POST", "/v1/update", args, signal, idempotencyKey);
  }
}

function parseLeadingCommentMeta(text: string): {
  status?: string;
  updated?: string;
  body: string;
} {
  const match = text.match(/^<!--\s*([^>]+?)\s*-->\r?\n+/);
  if (!match) return { body: text.trimEnd() };
  const fields: Record<string, string> = {};
  for (const segment of match[1].split(";")) {
    const colon = segment.indexOf(":");
    if (colon === -1) continue;
    const key = segment.slice(0, colon).trim().toLowerCase();
    const value = segment.slice(colon + 1).trim();
    if (key && value) fields[key] = value;
  }
  return {
    status: fields.status,
    updated: fields.updated,
    body: text.slice(match[0].length).trimEnd(),
  };
}

function formatRelevance(part: JsonObject): string | undefined {
  const relevance = asNumber(part.relevance);
  if (relevance !== undefined) return `relevance: ${relevance.toFixed(2)}`;
  const priority = asNumber(part.priority);
  if (priority !== undefined) return `priority: ${priority}/3`;
  return undefined;
}

type ReadSourceEntry = {
  nodeId: string;
  path: string;
  bestRelevance?: number;
  bestPriority?: number;
  partialPercent?: number;
};

function collectReadStructure(payload: JsonObject) {
  const retrievalId = asString(payload.retrievalId);
  const searchBudget = asString(payload.searchBudget);
  const warnings = Array.isArray(payload.warnings)
    ? payload.warnings.filter((w): w is string => typeof w === "string" && w.length > 0)
    : [];
  const candidatesByNode = new Map<string, JsonObject>();
  const omittedCandidates: JsonObject[] = [];
  if (Array.isArray(payload.candidates)) {
    for (const candidate of payload.candidates) {
      if (!isObject(candidate)) continue;
      const nodeId = asString(candidate.nodeId);
      if (nodeId) candidatesByNode.set(nodeId, candidate);
      if (candidate.evidenceOmittedByBudget === true) omittedCandidates.push(candidate);
    }
  }
  const evidence = isObject(payload.evidence) ? payload.evidence : undefined;
  const parts = Array.isArray(evidence?.parts)
    ? evidence.parts.filter((part): part is JsonObject => isObject(part))
    : [];
  return { retrievalId, searchBudget, warnings, candidatesByNode, omittedCandidates, parts };
}

export function formatReadResult(payload: JsonPayload): string {
  if (!isObject(payload)) {
    return typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  }
  const { retrievalId, searchBudget, warnings, candidatesByNode, omittedCandidates, parts } =
    collectReadStructure(payload);

  const lines: string[] = [];
  if (retrievalId) lines.push(`retrieval: ${retrievalId}`);
  if (warnings.length > 0) lines.push(`warnings: ${warnings.join("; ")}`);

  if (parts.length === 0) {
    lines.push("No relevant excerpts found.");
    if (searchBudget === "default") {
      lines.push('Try detail="detailed" if broader search coverage is needed.');
    }
    return lines.join("\n");
  }

  let hasPartial = false;
  for (const part of parts) {
    const nodeId = asString(part.nodeId) ?? "N000";
    const candidate = candidatesByNode.get(nodeId);
    const path = asString(candidate?.path) ?? "unknown";
    const rawText = asString(part.text) ?? "";
    const { status, updated, body } = parseLeadingCommentMeta(rawText);

    const meta: string[] = [];
    const rel = formatRelevance(part);
    if (rel) meta.push(rel);
    if (status) meta.push(status);
    if (updated) meta.push(`updated: ${updated}`);
    const pct = asNumber(candidate?.includedPercent);
    if (pct !== undefined && pct < 100) {
      hasPartial = true;
      meta.push(`partial (${pct}% of note)`);
    }

    const metaSuffix = meta.length > 0 ? ` | ${meta.join(" | ")}` : "";
    lines.push("", `--- [${nodeId}] ${path}${metaSuffix} ---`, body);
  }

  if (omittedCandidates.length > 0) {
    hasPartial = true;
    lines.push("", "Omitted by token budget:");
    for (const candidate of omittedCandidates) {
      const nodeId = asString(candidate.nodeId) ?? "N000";
      const path = asString(candidate.path) ?? "unknown";
      const tokens = asNumber(candidate.noteTokens);
      const tokenSuffix = tokens !== undefined ? ` (${tokens} tok)` : "";
      lines.push(`- [${nodeId}] ${path}${tokenSuffix}`);
    }
  }

  if (hasPartial && retrievalId) {
    lines.push(
      "",
      `Partial notes above: fetch a full note only if needed via vault_get(retrievalId="${retrievalId}", nodeId="N...").`,
    );
  }

  return lines.join("\n");
}

function collectSourcesForSummary(payload: JsonObject): ReadSourceEntry[] {
  const { candidatesByNode, parts } = collectReadStructure(payload);
  const byNode = new Map<string, ReadSourceEntry>();
  for (const part of parts) {
    const nodeId = asString(part.nodeId) ?? "N000";
    const candidate = candidatesByNode.get(nodeId);
    const path = asString(candidate?.path) ?? "unknown";
    const rel = asNumber(part.relevance);
    const prio = asNumber(part.priority);
    const pct = asNumber(candidate?.includedPercent);
    const existing = byNode.get(nodeId);
    if (!existing) {
      byNode.set(nodeId, {
        nodeId,
        path,
        bestRelevance: rel,
        bestPriority: prio,
        partialPercent: pct !== undefined && pct < 100 ? pct : undefined,
      });
    } else {
      if (rel !== undefined && (existing.bestRelevance === undefined || rel > existing.bestRelevance)) {
        existing.bestRelevance = rel;
      }
      if (prio !== undefined && (existing.bestPriority === undefined || prio > existing.bestPriority)) {
        existing.bestPriority = prio;
      }
    }
  }
  return [...byNode.values()];
}

export function formatSummaryResult(
  payload: JsonObject,
  summaryText: string,
  modelLabel: string,
): string {
  const { retrievalId, warnings } = collectReadStructure(payload);
  const sources = collectSourcesForSummary(payload);
  const lines: string[] = [];
  if (retrievalId) lines.push(`retrieval: ${retrievalId} (summary via ${modelLabel})`);
  if (warnings.length > 0) lines.push(`warnings: ${warnings.join("; ")}`);
  lines.push("", summaryText.trim());
  if (sources.length > 0) {
    lines.push("", 'Sources (use vault_get or detail="default" for verbatim text):');
    for (const source of sources) {
      const score =
        source.bestRelevance !== undefined
          ? `relevance: ${source.bestRelevance.toFixed(2)}`
          : source.bestPriority !== undefined
            ? `priority: ${source.bestPriority}/3`
            : undefined;
      const suffix = score ? ` (${score})` : "";
      lines.push(`- [${source.nodeId}] ${source.path}${suffix}`);
    }
  }
  return lines.join("\n");
}

function extractAssistantText(message: unknown): string | undefined {
  if (!isObject(message)) return undefined;
  if (message.stopReason === "error") {
    const err = asString(message.errorMessage) ?? "model returned error";
    throw new Error(err);
  }
  if (!Array.isArray(message.content)) return undefined;
  const chunks: string[] = [];
  for (const block of message.content) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      chunks.push(block.text);
    }
  }
  const combined = chunks.join("\n").trim();
  if (combined.length === 0) return undefined;
  if (message.stopReason === "length") {
    return `${combined}\n\n(Note: summary truncated at output token limit; use detail="default" or vault_get for full text.)`;
  }
  return combined;
}

async function summarizeWithSmolModel(
  question: string,
  compactExcerpts: string,
  ctx: RuntimeContext | undefined,
  signal?: AbortSignal,
  preferredModel = "@smol",
): Promise<{ text: string; modelLabel: string } | undefined> {
  const resolver = ctx?.models?.resolve;
  const registry = ctx?.modelRegistry;
  if (!resolver || !registry) return undefined;

  const model = resolver(preferredModel) ?? resolver("@smol") ?? resolver("@tiny");
  if (!model) return undefined;

  const modelLabel =
    model.provider && model.id ? `${model.provider}/${model.id}` : model.id ?? preferredModel;
  const promptContext = {
    systemPrompt: VAULT_SUMMARY_SYSTEM_PROMPT,
    messages: [
      {
        role: "user" as const,
        content: `Question:\n${question}\n\nRetrieved Vault excerpts:\n${compactExcerpts}`,
        timestamp: Date.now(),
      },
    ],
  };

  if (typeof registry.complete === "function") {
    const response = await registry.complete(model, promptContext, {
      maxTokens: SUMMARY_MAX_TOKENS,
      toolChoice: "none",
      signal,
    });
    const text = extractAssistantText(response);
    return text ? { text, modelLabel } : undefined;
  }

  let completeSimple:
    | ((
        model: RuntimeModel,
        context: typeof promptContext,
        options?: Record<string, unknown>,
      ) => Promise<unknown>)
    | undefined;
  try {
    // Literal specifier is required so OMP's extension loader rewrites it to the host runtime copy;
    // dynamic import keeps standalone Pi / Node test runs working where @oh-my-pi/pi-ai is absent.
    // @ts-expect-error -- provided at runtime by host OMP, not installed as an npm dependency.
    const piAi = (await import("@oh-my-pi/pi-ai")) as {
      completeSimple?: typeof completeSimple;
    };
    completeSimple = piAi.completeSimple;
  } catch {
    return undefined;
  }
  if (typeof completeSimple !== "function") return undefined;

  const apiKey = typeof registry.getApiKey === "function" ? await registry.getApiKey(model) : undefined;
  const headers =
    typeof registry.resolveModelHeaders === "function"
      ? await registry.resolveModelHeaders(model, signal)
      : undefined;

  const response = await completeSimple(model, promptContext, {
    apiKey,
    headers,
    maxTokens: SUMMARY_MAX_TOKENS,
    toolChoice: "none",
    signal,
  });
  const text = extractAssistantText(response);
  return text ? { text, modelLabel } : undefined;
}

export function formatGetResult(payload: JsonPayload): string {
  if (!isObject(payload)) {
    return typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  }
  const nodeId = asString(payload.nodeId) ?? "N000";
  const path = asString(payload.path) ?? "unknown";
  const status = asString(payload.status);
  const rev = asString(payload.contentRevision)?.slice(0, 8);
  const tokens = asNumber(payload.tokens);
  const markdown = asString(payload.markdown);
  if (markdown === undefined) {
    return JSON.stringify(payload, null, 2);
  }
  const meta: string[] = [];
  if (status) meta.push(`status: ${status}`);
  if (rev) meta.push(`rev: ${rev}`);
  if (tokens !== undefined) meta.push(`${tokens} tok`);
  const metaSuffix = meta.length > 0 ? ` | ${meta.join(" | ")}` : "";
  return `--- [${nodeId}] ${path}${metaSuffix} ---\n\n${markdown}`;
}

export function formatQueuedJobResult(payload: JsonPayload): string {
  if (!isObject(payload)) {
    return typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  }
  const id = asString(payload.id);
  const state = asString(payload.state);
  if (!id || !state) return JSON.stringify(payload, null, 2);
  const target = asString(payload.target_path);
  const targetSuffix = target ? ` | hint: ${target}` : "";
  return `job: ${id} | state: ${state}${targetSuffix}`;
}

export function formatJobStatusResult(payload: JsonPayload): string {
  if (!isObject(payload)) {
    return typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  }
  const id = asString(payload.id);
  const state = asString(payload.state);
  if (!id || !state) return JSON.stringify(payload, null, 2);
  const kind = asString(payload.kind);
  const attempts = asNumber(payload.attempt_count);
  const parts = [`job: ${id}`];
  if (kind) parts.push(`kind: ${kind}`);
  parts.push(`state: ${state}`);
  if (attempts !== undefined) parts.push(`attempts: ${attempts}`);

  const lines = [parts.join(" | ")];
  const result = isObject(payload.result) ? payload.result : undefined;
  const rev = asString(result?.contentRevision);
  if (rev) lines.push(`rev: ${rev.slice(0, 12)}`);
  if (Array.isArray(result?.changedPaths) && result.changedPaths.length > 0) {
    const changed = result.changedPaths.filter((item): item is string => typeof item === "string");
    if (changed.length > 0) lines.push(`changed: ${changed.join(", ")}`);
  }
  const target = asString(payload.target_path);
  if (target) lines.push(`hint: ${target}`);
  const error = asString(payload.error);
  if (error) lines.push(`error: ${error}`);
  return lines.join("\n");
}

function summaryMode(): string {
  return process.env.LOCAL_VAULT_SUMMARY_MODEL?.trim() || "server";
}

function plainSources(text: string): string {
  const seen = new Map<string, string>();
  for (const match of text.matchAll(/^\[(N\d+)(?:\.E\d+)?\]\s+"([^"]+)"/gm)) {
    if (!seen.has(match[1])) seen.set(match[1], match[2]);
  }
  return [...seen].map(([id, path]) => `[${id}] ${path}`).join("\n");
}

function formattedToolResult(text: string, payload: JsonPayload) {
  return {
    content: [{ type: "text" as const, text }],
    details: payload,
  };
}

const updateContext = Type.String({
  minLength: 1,
  maxLength: 65_536,
  description:
    "Self-contained facts, evidence, and surrounding context (the Vault curator cannot see your conversation or workspace).",
});
const optionalUpdateTargetPath = Type.Optional(
  Type.String({
    minLength: 1,
    maxLength: 1_024,
    description:
      "Optional non-binding placement hint naming a Vault-relative note or folder path (e.g. a path returned by vault_read).",
  }),
);

// OMP consumes loadMode; standard Pi safely ignores the extra runtime property.
// Spreading it avoids requiring standard Pi's ToolDefinition type to declare it.
const essentialToolPresentation = { loadMode: "essential" as const };

export default function remoteVault(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "vault_read",
    label: "Read Remote Vault",
    ...essentialToolPresentation,
    description:
      "Query the Knowledge Vault for prior project knowledge, decisions, architecture, infrastructure, research, or user context. Check it first whenever a task may depend on prior context.",
    parameters: Type.Object(
      {
        question: Type.String({
          minLength: 1,
          maxLength: 32_768,
          description: "Focused question to answer from the Vault.",
        }),
        detail: Type.Optional(
          Type.Union(
            [
              Type.Literal("summary"),
              Type.Literal("default"),
              Type.Literal("detailed"),
            ],
            {
              description:
                'Response depth (default "default"): "summary" distills default excerpts into a concise <1,000-token answer; "default" returns verbatim excerpts with paths and relevance; "detailed" widens search budget for broader verbatim excerpts.',
            },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      const detail: ReadDetail = args.detail ?? "default";
      const mode = summaryMode();
      const serverSide = mode === "server";
      const wireDetail: ReadDetail = serverSide
        ? detail
        : detail === "detailed"
          ? "detailed"
          : "default";
      const { body: text, headers } = await requestRaw(
        "POST",
        "/v1/read",
        {
          query: args.question,
          searchBudget: detail === "detailed" ? "thorough" : "default",
          detail: wireDetail,
        },
        signal,
        undefined,
        "text/plain",
      );
      const meta: { [key: string]: JsonPayload } = {};
      const retrievalId = headers.get("x-retrieval-id");
      const requestId = headers.get("x-request-id");
      if (retrievalId) meta.retrievalId = retrievalId;
      if (requestId) meta.requestId = requestId;

      const sources = plainSources(text);
      if (serverSide || detail !== "summary" || sources.length === 0) {
        return formattedToolResult(text, meta);
      }

      try {
        const summarized = await summarizeWithSmolModel(
          args.question,
          text,
          ctx as unknown as RuntimeContext | undefined,
          signal,
          mode,
        );
        if (summarized) {
          const header = retrievalId
            ? `Retrieval: ${retrievalId} (summary via ${summarized.modelLabel})\n\n`
            : "";
          return formattedToolResult(
            `${header}${summarized.text}\n\nSources:\n${sources}`,
            meta,
          );
        }
        return formattedToolResult(
          `${text}\n\n(Note: summary model ${mode} was unavailable; returned compact default excerpts.)`,
          meta,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return formattedToolResult(
          `${text}\n\n(Note: summary generation failed: ${reason}; returned compact default excerpts.)`,
          meta,
        );
      }
    },
  });

  pi.registerTool({
    name: "vault_get",
    label: "Fetch Bound Vault Note",
    description:
      "Fetch one full canonical note from a recent vault_read by retrievalId and nodeId when partial excerpts omit essential context.",
    parameters: Type.Object(
      {
        retrievalId: Type.String({ format: "uuid" }),
        nodeId: Type.String({ pattern: "^N\\d{3,}$" }),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, args, signal) {
      const payload = await request("POST", "/v1/get", args, signal);
      return formattedToolResult(formatGetResult(payload), payload);
    },
  });

  pi.registerTool({
    name: "vault_job_status",
    label: "Remote Vault Job Status",
    description:
      "Check the state, changed paths, or error of a queued vault_update or vault_research job by jobId (for maintenance and debugging).",
    parameters: Type.Object(
      { jobId: Type.String({ minLength: 1, maxLength: 256 }) },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, args, signal) {
      const payload = await request(
        "GET",
        `/v1/jobs/${encodeURIComponent(args.jobId)}`,
        undefined,
        signal,
      );
      return formattedToolResult(formatJobStatusResult(payload), payload);
    },
  });

  const canWrite =
    process.env.LOCAL_VAULT_READONLY !== "1" && process.env.WH_SESSION_ROLE?.trim() !== "task";

  const autoExtract = canWrite
    ? createAutoExtractController({
        async readVault(question, signal) {
          const { body: text, headers } = await requestRaw(
            "POST",
            "/v1/read",
            { query: question, searchBudget: "default", detail: "default" },
            signal,
            undefined,
            "text/plain",
          );
          const retrievalId = headers.get("x-retrieval-id") ?? undefined;
          return { text, retrievalId };
        },
        async queueUpdate(body, idempotencyKey, signal) {
          const payload = await request(
            "POST",
            "/v1/updates",
            body,
            signal,
            idempotencyKey,
          );
          if (!isObject(payload)) return {};
          return {
            id: asString(payload.id),
            state: asString(payload.state),
          };
        },
      })
    : undefined;

  if (canWrite) {
    pi.registerTool({
      name: "vault_update",
      label: "Update Durable Vault Knowledge",
      ...essentialToolPresentation,
      description:
        "Save or update durable knowledge in the Knowledge Vault (asynchronous). Use liberally whenever you uncover meaningful insights, clean solutions to tricky problems, architecture or design decisions, research findings, or infrastructure/deployment changes so future sessions stay current. Keep infrastructure details up to date here. Only store durable knowledge; omit transient symptoms, task progress logs, and raw chronology.",
      parameters: Type.Object(
        {
          instruction: Type.String({
            minLength: 1,
            maxLength: 65_536,
            description:
              "What durable knowledge to add, revise, or reconcile, and why it matters.",
          }),
          context: updateContext,
          targetPath: optionalUpdateTargetPath,
        },
        { additionalProperties: false },
      ),
      async execute(_toolCallId, args, signal) {
        const payload = await submitUpdate(args, signal);
        autoExtract?.recordPriorUpdate({
          targetPath: asString(args.targetPath),
          instruction: args.instruction,
        });
        return formattedToolResult(formatQueuedJobResult(payload), payload);
      },
    });

    pi.registerTool({
      name: "vault_research",
      label: "Research Durable Vault Knowledge",
      description:
        "Queue an asynchronous web research job that curates durable, future-useful findings into the Knowledge Vault.",
      parameters: Type.Object(
        {
          topic: Type.String({
            minLength: 1,
            maxLength: 32_768,
            description:
              "A durable research question whose findings will remain useful beyond the current task.",
          }),
          idempotencyKey: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 256,
              pattern: "^[A-Za-z0-9._:-]+$",
              description:
                "Stable caller key for unattended ingestion retries. Omit for ordinary interactive research.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_toolCallId, args, signal) {
        const { idempotencyKey, ...payload } = args;
        const response = await request(
          "POST",
          "/v1/research",
          payload,
          signal,
          idempotencyKey ?? randomUUID(),
        );
        return formattedToolResult(formatQueuedJobResult(response), response);
      },
    });
  }

  if (autoExtract && typeof pi.registerCommand === "function") {
    pi.registerCommand("vault-auto-extract", {
      description: "Toggle automatic durable-knowledge extraction (on|off|dry-run|status|run)",
      async handler(args, ctx) {
        const runtimeCtx = ctx as unknown as AutoExtractContext;
        const cmd = (args ?? "").trim().toLowerCase();
        if (!cmd || cmd === "status") {
          runtimeCtx.ui?.notify?.(await autoExtract.statusText(), "info");
          return;
        }
        if (cmd === "on" || cmd === "off" || cmd === "dry-run") {
          const updated = await autoExtract.setMode(cmd as AutoExtractMode);
          runtimeCtx.ui?.notify?.(
            `Vault auto-extract set to ${updated.mode} (saved to ${updated.settingsFile})`,
            "info",
          );
          return;
        }
        if (cmd === "run") {
          const res = await autoExtract.trigger("manual", undefined, runtimeCtx, { force: true });
          if (!res) {
            runtimeCtx.ui?.notify?.("Vault auto-extract: no new turns to analyze.", "info");
            return;
          }
          const summary =
            `Vault auto-extract (${res.mode}): ${res.chunksEvaluated} chunk(s), ` +
            `${res.chunksPassed} passed, ${res.draftsExtracted} draft(s), ` +
            `${res.queued} queued, ${res.logged} logged, ${res.dropped} dropped` +
            (res.errors.length > 0 ? `, ${res.errors.length} error(s)` : "");
          runtimeCtx.ui?.notify?.(summary, res.errors.length > 0 ? "warning" : "info");
          return;
        }
        runtimeCtx.ui?.notify?.(
          "Usage: /vault-auto-extract [on|off|dry-run|status|run]",
          "warning",
        );
      },
    });
  }

  if (autoExtract && typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => {
      autoExtract.syncSession(ctx as unknown as AutoExtractContext, true);
    });

    // OMP 19.4.10 emits session_switch (absent from Pi's ExtensionAPI event union).
    const onUntyped = pi.on.bind(pi) as (
      event: string,
      handler: (event: unknown, ctx: unknown) => unknown,
    ) => void;
    onUntyped("session_switch", (_event, ctx) => {
      autoExtract.clearIdleTimer();
      autoExtract.syncSession(ctx as unknown as AutoExtractContext, true);
    });

    pi.on("session_before_compact", (event, ctx) => {
      const entries =
        isObject(event) && Array.isArray(event.branchEntries)
          ? event.branchEntries
          : undefined;
      void autoExtract.trigger("compact", entries, ctx as unknown as AutoExtractContext);
    });

    pi.on("session_before_switch", (_event, ctx) => {
      autoExtract.clearIdleTimer();
      void autoExtract.trigger("switch", undefined, ctx as unknown as AutoExtractContext);
    });

    pi.on("agent_start", () => {
      autoExtract.clearIdleTimer();
    });

    pi.on("agent_end", (event, ctx) => {
      // OMP 19.4.10 emits agent_end (no agent_settled) and sets willContinue=true when more turns are queued.
      if (isObject(event) && event.willContinue === true) {
        return;
      }
      void autoExtract.scheduleIdle(ctx as unknown as AutoExtractContext);
    });

    pi.on("session_shutdown", async (_event, ctx) => {
      autoExtract.clearIdleTimer();
      await autoExtract.trigger("shutdown", undefined, ctx as unknown as AutoExtractContext);
    });
  }
}
