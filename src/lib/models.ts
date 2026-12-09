import type { PiModel, ThinkingLevel } from "@/lib/types";

export const THINKING_LEVELS: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const THINKING_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export function thinkingLabel(level: ThinkingLevel): string {
  return THINKING_LABELS[level] ?? level;
}

/** Pi omits `reasoning` on some models; only an explicit `false` rules thinking out. */
export function supportsThinking(model: PiModel | undefined): boolean {
  return model?.reasoning !== false;
}

export interface ModelDetails {
  contextWindow: number | null;
  maxTokens: number | null;
  input: string[];
  costInput: number | null;
  costOutput: number | null;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function price(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Reads the optional fields Pi attaches to a model. Anything missing or malformed is dropped. */
export function modelDetails(model: PiModel): ModelDetails {
  const cost =
    model.cost && typeof model.cost === "object" ? (model.cost as Record<string, unknown>) : {};
  const input = Array.isArray(model.input)
    ? model.input.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  return {
    contextWindow: positive(model.contextWindow),
    maxTokens: positive(model.maxTokens),
    input: input.slice(0, 6),
    costInput: price(cost.input),
    costOutput: price(cost.output),
  };
}

/** 200000 → "200k", 1048576 → "1M", 1500000 → "1.5M". */
export function compactTokens(value: number): string {
  if (value >= 1_000_000) {
    const millions = Math.round(value / 100_000) / 10;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(value);
}

/** Price per million tokens in dollars, trimmed: 3 → "$3", 0.25 → "$0.25", 0 → "Free". */
export function formatCost(value: number): string {
  if (value === 0) return "Free";
  return `$${Number(value.toFixed(value < 1 ? 3 : 2))}`;
}

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  "azure-openai-responses": "Azure OpenAI",
  google: "Google",
  "google-vertex": "Google Vertex",
  "google-gemini-cli": "Gemini CLI",
  "google-antigravity": "Antigravity",
  "github-copilot": "GitHub Copilot",
  "amazon-bedrock": "Amazon Bedrock",
  xai: "xAI",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  groq: "Groq",
  cerebras: "Cerebras",
  nvidia: "NVIDIA",
  huggingface: "Hugging Face",
  fireworks: "Fireworks",
  together: "Together AI",
  zai: "ZAI",
  minimax: "MiniMax",
  opencode: "OpenCode",
  "vercel-ai-gateway": "Vercel AI Gateway",
};

/** A readable provider name; unknown ids are shown as Pi reported them. */
export function providerName(provider: string): string {
  return PROVIDER_NAMES[provider.toLowerCase()] ?? provider;
}
