export interface LlmGenerateInput {
    systemPrompt: string;
    userPrompt: string;
    maxTokens?: number;
    temperature?: number;
}

export interface LlmGenerateResult {
    text: string;
    model: string;
    provider: string;
    promptTokens: number;
    completionTokens: number;
    costUsd: number;
}

export interface LlmProvider {
    readonly provider: string;
    readonly model: string;
    generate(input: LlmGenerateInput): Promise<LlmGenerateResult>;
}

function estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
}

function estimateCostUsd(promptTokens: number, completionTokens: number, inputPer1M: number, outputPer1M: number): number {
    const raw = (promptTokens / 1_000_000) * inputPer1M + (completionTokens / 1_000_000) * outputPer1M;
    return Math.round(raw * 1_000_000) / 1_000_000;
}

/** Zero-dependency Google Gemini REST adapter (`generateContent`). */
export function createGeminiProvider(options: {
    apiKey: string;
    model?: string;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
}): LlmProvider {
    const model = options.model ?? "gemini-2.5-flash";
    const baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

    return {
        provider: "gemini",
        model,
        async generate(input) {
            const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(options.apiKey)}`;
            const res = await fetchImpl(url, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({
                    systemInstruction: {parts: [{text: input.systemPrompt}]},
                    contents: [{role: "user", parts: [{text: input.userPrompt}]}],
                    generationConfig: {
                        maxOutputTokens: input.maxTokens ?? 1024,
                        temperature: input.temperature ?? 0.3,
                    },
                }),
            });
            if (!res.ok) {
                throw new Error(`Gemini API failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
            }
            const data = (await res.json()) as {
                candidates?: Array<{content?: {parts?: Array<{text?: string}>}}>;
                usageMetadata?: {promptTokenCount?: number; candidatesTokenCount?: number};
            };
            const text = (data.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? "").join("").trim();
            const promptTokens = data.usageMetadata?.promptTokenCount ?? estimateTokens(input.systemPrompt + input.userPrompt);
            const completionTokens = data.usageMetadata?.candidatesTokenCount ?? estimateTokens(text);
            return {
                text,
                model,
                provider: "gemini",
                promptTokens,
                completionTokens,
                costUsd: estimateCostUsd(promptTokens, completionTokens, 0.3, 2.5),
            };
        },
    };
}

/** Zero-dependency OpenAI-compatible Chat Completions adapter (OpenAI, OpenRouter, Ollama, vLLM). */
export function createOpenAiProvider(options: {
    apiKey: string;
    model?: string;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
}): LlmProvider {
    const model = options.model ?? "gpt-4o-mini";
    const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

    return {
        provider: "openai",
        model,
        async generate(input) {
            const res = await fetchImpl(`${baseUrl}/chat/completions`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${options.apiKey}`,
                },
                body: JSON.stringify({
                    model,
                    max_tokens: input.maxTokens ?? 1024,
                    temperature: input.temperature ?? 0.3,
                    messages: [
                        {role: "system", content: input.systemPrompt},
                        {role: "user", content: input.userPrompt},
                    ],
                }),
            });
            if (!res.ok) {
                throw new Error(`OpenAI API failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
            }
            const data = (await res.json()) as {
                choices?: Array<{message?: {content?: string}}>;
                usage?: {prompt_tokens?: number; completion_tokens?: number};
            };
            const text = (data.choices?.[0]?.message?.content ?? "").trim();
            const promptTokens = data.usage?.prompt_tokens ?? estimateTokens(input.systemPrompt + input.userPrompt);
            const completionTokens = data.usage?.completion_tokens ?? estimateTokens(text);
            return {
                text,
                model,
                provider: "openai",
                promptTokens,
                completionTokens,
                costUsd: estimateCostUsd(promptTokens, completionTokens, 0.15, 0.6),
            };
        },
    };
}

/** Zero-dependency Anthropic Messages API adapter. */
export function createAnthropicProvider(options: {
    apiKey: string;
    model?: string;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
}): LlmProvider {
    const model = options.model ?? "claude-sonnet-4-20250514";
    const baseUrl = (options.baseUrl ?? "https://api.anthropic.com/v1").replace(/\/+$/, "");
    const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

    return {
        provider: "anthropic",
        model,
        async generate(input) {
            const res = await fetchImpl(`${baseUrl}/messages`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-api-key": options.apiKey,
                    "anthropic-version": "2023-06-01",
                },
                body: JSON.stringify({
                    model,
                    max_tokens: input.maxTokens ?? 1024,
                    temperature: input.temperature ?? 0.3,
                    system: input.systemPrompt,
                    messages: [{role: "user", content: input.userPrompt}],
                }),
            });
            if (!res.ok) {
                throw new Error(`Anthropic API failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
            }
            const data = (await res.json()) as {
                content?: Array<{type?: string; text?: string}>;
                usage?: {input_tokens?: number; output_tokens?: number};
            };
            const text = (data.content ?? []).filter(c => c.type === "text").map(c => c.text ?? "").join("").trim();
            const promptTokens = data.usage?.input_tokens ?? estimateTokens(input.systemPrompt + input.userPrompt);
            const completionTokens = data.usage?.output_tokens ?? estimateTokens(text);
            return {
                text,
                model,
                provider: "anthropic",
                promptTokens,
                completionTokens,
                costUsd: estimateCostUsd(promptTokens, completionTokens, 3.0, 15.0),
            };
        },
    };
}

/** Deterministic zero-network local copilot fallback when no external LLM API key is configured. */
export function createLocalFallbackProvider(model = "docsync-local-copilot"): LlmProvider {
    return {
        provider: "local",
        model,
        async generate(input) {
            const prompt = input.userPrompt.trim();
            const summaryLine = prompt.split("\n")[0].slice(0, 120);
            const text = `[AI Suggestion] Refined draft for: ${summaryLine}`;
            const promptTokens = estimateTokens(input.systemPrompt + input.userPrompt);
            const completionTokens = estimateTokens(text);
            return {
                text,
                model,
                provider: "local",
                promptTokens,
                completionTokens,
                costUsd: estimateCostUsd(promptTokens, completionTokens, 0.1, 0.4),
            };
        },
    };
}

/** Auto-select an LLM provider from environment variables (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`). */
export function createLlmProviderFromEnv(
    env: Readonly<Record<string, string | undefined>>,
    fetchImpl?: typeof fetch,
): LlmProvider {
    const model = env.DOC_SYNC_LLM_MODEL?.trim() || undefined;
    if (env.GEMINI_API_KEY?.trim()) {
        return createGeminiProvider({apiKey: env.GEMINI_API_KEY.trim(), model, fetchImpl});
    }
    if (env.OPENAI_API_KEY?.trim()) {
        return createOpenAiProvider({
            apiKey: env.OPENAI_API_KEY.trim(),
            model,
            baseUrl: env.OPENAI_BASE_URL?.trim() || undefined,
            fetchImpl,
        });
    }
    if (env.ANTHROPIC_API_KEY?.trim()) {
        return createAnthropicProvider({apiKey: env.ANTHROPIC_API_KEY.trim(), model, fetchImpl});
    }
    return createLocalFallbackProvider(model);
}
