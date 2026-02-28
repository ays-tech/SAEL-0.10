/**
 * Groq Cloud — Free Model Catalogue
 * Updated: 2025
 * Get your free API key: https://console.groq.com
 *
 * All models below:
 *   ✓ Free tier available
 *   ✓ Support response_format: json_object (reliable JSON output)
 *   ✓ OpenAI-compatible API at https://api.groq.com/openai/v1
 */

export interface GroqModel {
  id: string;
  name: string;
  contextWindow: number;
  tokensPerSecond: number; // approximate
  rateLimit: {
    requestsPerMinute: number;
    tokensPerMinute: number;
    tokensPerDay: number;
  };
  recommended: string; // best use case for SAEL
}

export const GROQ_MODEL_CATALOGUE: GroqModel[] = [
  {
    id: "llama-3.1-8b-instant",
    name: "LLaMA 3.1 8B Instant",
    contextWindow: 131072,
    tokensPerSecond: 750,
    rateLimit: {
      requestsPerMinute: 30,
      tokensPerMinute: 131072,
      tokensPerDay: 1000000,
    },
    recommended: "Default for all agents — fast, reliable JSON, good reasoning",
  },
  {
    id: "llama-3.3-70b-versatile",
    name: "LLaMA 3.3 70B Versatile",
    contextWindow: 131072,
    tokensPerSecond: 280,
    rateLimit: {
      requestsPerMinute: 30,
      tokensPerMinute: 6000,
      tokensPerDay: 100000,
    },
    recommended: "Best quality decisions — use for quant-agent strategy reasoning",
  },
  {
    id: "llama-3.2-3b-preview",
    name: "LLaMA 3.2 3B Preview",
    contextWindow: 8192,
    tokensPerSecond: 1200,
    rateLimit: {
      requestsPerMinute: 30,
      tokensPerMinute: 7000,
      tokensPerDay: 500000,
    },
    recommended: "Ultra-fast for simple decisions — good for degen-agent",
  },
  {
    id: "gemma2-9b-it",
    name: "Gemma 2 9B Instruct",
    contextWindow: 8192,
    tokensPerSecond: 500,
    rateLimit: {
      requestsPerMinute: 30,
      tokensPerMinute: 14400,
      tokensPerDay: 500000,
    },
    recommended: "Reliable JSON adherence — good fallback model",
  },
  {
    id: "mixtral-8x7b-32768",
    name: "Mixtral 8x7B",
    contextWindow: 32768,
    tokensPerSecond: 400,
    rateLimit: {
      requestsPerMinute: 30,
      tokensPerMinute: 5000,
      tokensPerDay: 500000,
    },
    recommended: "Strong multi-step reasoning — good for liquidity-agent",
  },
];

/**
 * Recommended model assignments per agent:
 *
 *   quant-agent      → llama-3.3-70b-versatile   (smarter decisions)
 *   liquidity-agent  → mixtral-8x7b-32768          (good reasoning, large ctx)
 *   degen-agent      → llama-3.1-8b-instant        (fast, good enough for yolo)
 */
export const RECOMMENDED_AGENT_MODELS = {
  "quant-agent":      "llama-3.3-70b-versatile",
  "liquidity-agent":  "mixtral-8x7b-32768",
  "degen-agent":      "llama-3.1-8b-instant",
} as const;
