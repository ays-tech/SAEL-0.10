import fetch from "node-fetch";
import { AgentDecision, AgentName } from "../types";
import { validateDecision, DECISION_SYSTEM_PROMPT } from "./schema";

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";

export const GROQ_MODELS = {
  LLAMA_3_8B:   "llama-3.1-8b-instant",
  LLAMA_3_70B:  "llama-3.3-70b-versatile",
  GEMMA2_9B:    "gemma2-9b-it",
  MIXTRAL_8X7B: "mixtral-8x7b-32768",
} as const;

const CORRECTION_PROMPT = (raw: string, error: string) =>
  `Your response failed validation.\nError: ${error}\nYour response: ${raw}\n\nFix it. Return ONLY the corrected JSON object.`;

export class LiteLLMRouter {
  private apiKey: string;
  private model: string;
  private agentName: AgentName;

  constructor(agentName: AgentName, model: string, _baseUrl: string, apiKey: string) {
    this.agentName = agentName;
    this.model     = model;
    this.apiKey    = apiKey;
  }

  async getDecision(userPrompt: string): Promise<AgentDecision> {
    const messages: Array<{ role: string; content: string }> = [
      { role: "system", content: DECISION_SYSTEM_PROMPT },
      { role: "user",   content: userPrompt },
    ];

    let lastRaw   = "";
    let lastError = "";

    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        messages.push({ role: "assistant", content: lastRaw });
        messages.push({ role: "user",      content: CORRECTION_PROMPT(lastRaw, lastError) });
        console.log(`  [${this.agentName}] LLM correction ${attempt}/2: ${lastError}`);
      }

      const raw = await this._callGroq(messages);
      lastRaw   = raw;

      const parsed = this._parse(raw);
      if (!parsed) { lastError = "JSON parse failed"; continue; }

      const validation = validateDecision(parsed);
      if (validation.valid) return parsed as AgentDecision;
      lastError = (validation as any).error;
    }

    throw new Error(`[${this.agentName}] LLM failed after 3 attempts. Last: ${lastError}`);
  }

  private async _callGroq(messages: Array<{ role: string; content: string }>): Promise<string> {
    const res = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model:           this.model,
        messages,
        temperature:     0.4,
        max_tokens:      600,
        response_format: { type: "json_object" },
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      if (res.status === 429) throw new Error(`Groq rate limit — try again shortly. ${text}`);
      throw new Error(`Groq API ${res.status}: ${text}`);
    }

    const data = await res.json() as any;
    if (data.usage) {
      process.stdout.write(`  [${this.agentName}] tokens: ${data.usage.prompt_tokens}p + ${data.usage.completion_tokens}c\n`);
    }
    return data.choices?.[0]?.message?.content?.trim() ?? "";
  }

  private _parse(raw: string): object | null {
    try {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      return JSON.parse(cleaned);
    } catch { return null; }
  }
}
