import { classifyInvocationError } from "./errors.js";
import { ModelInvocationError, type ModelInvocationOptions, type ModelInvocationRequest, type ModelInvocationResult, type ModelRuntime, type ModelRuntimeCapabilities } from "./types.js";

interface AnthropicMessage {
  model: string;
  content: Array<{ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown }>;
  stop_reason: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    /** Input served from the provider's prompt cache. Reported apart from `input_tokens`, which excludes it. */
    cache_read_input_tokens?: number | null;
    /** Input written to the provider's prompt cache. Also excluded from `input_tokens`. */
    cache_creation_input_tokens?: number | null;
  };
}

const tokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export interface AnthropicMessagesClient {
  create(params: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<AnthropicMessage>;
}

export interface AnthropicRuntimeOptions {
  client?: AnthropicMessagesClient;
  apiKey?: string;
  baseUrl?: string;
  model: string;
  provider?: string;
  defaultMaxOutputTokens?: number;
  /**
   * SDK retries per invocation. Defaults to 0 so one `invoke()` is one provider
   * request and retrying stays with the caller. Ignored when `client` is supplied.
   */
  maxRetries?: number;
  /**
   * Per-request timeout in milliseconds, passed to the SDK. Unset keeps the
   * SDK's own default. Ignored when `client` is supplied.
   */
  timeoutMs?: number;
  now?: () => number;
}

// The slice of the SDK module Relay uses. Kept local so the public declarations
// never reference SDK types and type-checking does not track SDK releases.
interface AnthropicSdkModule {
  default: new (input: { apiKey: string; baseURL?: string; maxRetries: number; timeout?: number; openTelemetry: { traces: false; propagation: false } }) => { messages: AnthropicMessagesClient };
}

async function clientFor(options: AnthropicRuntimeOptions): Promise<AnthropicMessagesClient> {
  if (options.client) return options.client;
  const apiKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"];
  if (!apiKey) throw new ModelInvocationError("AUTHENTICATION_FAILED", "No Anthropic-compatible API key supplied", false);
  // A lazy import with a string-literal specifier: the optional peer is loaded
  // only here, and bundlers and deployment file tracers can still see it. The
  // attached handler marks a missing SDK as a runtime failure rather than a
  // build error for bundlers that honor it (esbuild), so hosts that only inject
  // clients or use CLI profiles can bundle without the optional peer.
  const loaded = await import("@anthropic-ai/sdk").catch((error: unknown) => { throw error; }) as unknown as AnthropicSdkModule;
  return new loaded.default({
    apiKey,
    // Do not let the host SDK telemetry capture or propagate invocation data.
    openTelemetry: { traces: false, propagation: false },
    ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
    // The SDK retries twice by default, invisibly to the result and to callers' budgets.
    maxRetries: options.maxRetries ?? 0,
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
  }).messages;
}

function anthropicMessages(request: ModelInvocationRequest): Array<Record<string, unknown>> {
  return request.messages.filter(({ role }) => role !== "system").map((message) => {
    if (typeof message.content === "string") return { role: message.role === "tool" ? "user" : message.role, content: message.content };
    const content = message.content.map((part) => {
      if (part.type === "text") return { type: "text", text: part.text };
      if (part.type === "tool-call") return { type: "tool_use", id: part.id, name: part.name, input: part.input };
      return { type: "tool_result", tool_use_id: part.id, content: typeof part.output === "string" ? part.output : JSON.stringify(part.output), ...(part.isError ? { is_error: true } : {}) };
    });
    return { role: message.role === "tool" ? "user" : message.role, content };
  });
}

function systemText(request: ModelInvocationRequest): string | undefined {
  const content = request.messages.filter(({ role }) => role === "system").flatMap((message) => typeof message.content === "string"
    ? [message.content]
    : message.content.filter((part) => part.type === "text").map((part) => part.text));
  return content.length ? content.join("\n\n") : undefined;
}

export function createAnthropicRuntime(options: AnthropicRuntimeOptions): ModelRuntime {
  const provider = options.provider ?? "anthropic-compatible";
  const now = options.now ?? (() => performance.now());
  return {
    id: `${provider}:${options.model}`,
    capabilities: (): ModelRuntimeCapabilities => ({ structuredTools: true, structuredToolsFidelity: "native", outputTokenLimitFidelity: "native", streaming: false, abort: true, usage: true }),
    async invoke(request: ModelInvocationRequest, invocationOptions?: ModelInvocationOptions): Promise<ModelInvocationResult> {
      if (invocationOptions?.signal?.aborted) throw new ModelInvocationError("ABORTED", "Invocation aborted", false);
      const started = now();
      try {
        const client = await clientFor(options);
        const tools = request.tools?.map((tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: tool.inputSchema }));
        const toolChoice = request.toolChoice?.type === "tool"
          ? { type: "tool", name: request.toolChoice.name }
          : request.toolChoice?.type === "required" ? { type: "any" } : request.toolChoice ? { type: "auto" } : undefined;
        const system = systemText(request);
        const response = await client.create({
          model: options.model,
          max_tokens: request.maxOutputTokens ?? options.defaultMaxOutputTokens ?? 2048,
          messages: anthropicMessages(request),
          ...(system === undefined ? {} : { system }),
          ...(tools?.length ? { tools } : {}),
          ...(toolChoice ? { tool_choice: toolChoice } : {}),
        }, invocationOptions?.signal ? { signal: invocationOptions.signal } : undefined);
        const outputText = response.content.filter((block): block is { type: "text"; text: string } => block.type === "text").map(({ text }) => text).join("\n");
        const toolCalls = response.content.filter((block): block is { type: "tool_use"; id: string; name: string; input: unknown } => block.type === "tool_use")
          .map(({ id, name, input }) => ({ id, name, input }));
        const cacheReadTokens = tokenCount(response.usage.cache_read_input_tokens);
        const cacheWriteTokens = tokenCount(response.usage.cache_creation_input_tokens);
        return Object.freeze({
          provider,
          ...(typeof response.model === "string" && response.model
            ? { model: response.model, modelSource: "provider-reported" as const }
            : { model: options.model, modelSource: "configured" as const }),
          outputText,
          toolCalls: Object.freeze(toolCalls),
          usage: Object.freeze({
            inputTokens: response.usage.input_tokens,
            outputTokens: response.usage.output_tokens,
            totalTokens: response.usage.input_tokens + response.usage.output_tokens,
            ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
            ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
          }),
          latencyMs: Math.max(0, now() - started),
          ...(response.stop_reason ? { stopReason: response.stop_reason } : {}),
        });
      } catch (error) {
        if (invocationOptions?.signal?.aborted) throw new ModelInvocationError("ABORTED", "Invocation aborted", false, { cause: error });
        throw classifyInvocationError(error, "Model invocation failed");
      }
    },
  };
}
