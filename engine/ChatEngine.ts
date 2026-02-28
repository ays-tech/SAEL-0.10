/**
 * engine/ChatEngine.ts
 *
 * Natural language control interface — talks like a person, not a robot.
 * The LLM has full context: live agent state, recent logs, heal history,
 * prices, debates. It figures out what the user wants and does it.
 *
 * Design goal: feel like talking to a knowledgeable colleague who has
 * been watching the agents all day. Short answers, plain English, acts
 * on requests without asking for confirmation on obvious things.
 */

import fetch from "node-fetch";
import * as fs   from "fs";
import * as path from "path";
import { AgentName } from "../types";
import { AgentHealer, HealRecord } from "./AgentHealer";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_KEY = () => process.env.GROQ_API_KEY || "";
const ROOT     = path.resolve(__dirname, "..");
const MEM_DIR  = path.resolve(ROOT, "memory");
const LOGS_DIR = path.resolve(ROOT, "logs");

function rj<T>(p: string, fb: T): T {
  try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : fb; }
  catch { return fb; }
}

// ─── Action types ─────────────────────────────────────────────────────────────
export type ChatAction =
  | { action: "spawn";   agent: AgentName | "all" }
  | { action: "airdrop"; agent: AgentName | "all" }
  | { action: "start";   agent: AgentName | "all" }
  | { action: "stop";    agent: AgentName | "all" }
  | { action: "evolve";  agent: AgentName; target: string; problem: string }
  | { action: "heal";    agent: AgentName; error: string }
  | { action: "message"; agent: AgentName | "all"; signal: string; data?: any };

export interface ChatResponse {
  text:    string;
  actions: ChatAction[];
}

export interface ChatMessage {
  role:    "user" | "assistant";
  content: string;
}

// ─── Chat engine ──────────────────────────────────────────────────────────────
export class ChatEngine {
  private history: ChatMessage[] = [];

  async respond(userMessage: string, liveState?: any): Promise<ChatResponse> {
    const context = this._buildContext(liveState);

    // System prompt: conversational, not robotic
    const system = `You are the control interface for SAEL-lite — an autonomous Solana trading agent system.
The person you're talking to built or is running this system. They talk to you naturally like a colleague.

YOUR ROLE:
- Answer questions about what's happening with the agents
- Take actions when asked (start/stop agents, trigger fixes, adjust settings)
- Explain errors in plain English — no log-speak, no jargon
- If something is broken, say what's being done to fix it or what the user needs to do

CURRENT SYSTEM STATE:
${context}

RESPOND IN JSON — this format, nothing else:
{
  "text": "your reply — conversational, to the point, like a smart colleague texting",
  "actions": []
}

AVAILABLE ACTIONS (put in the actions array when you need to do something):
  { "action": "spawn",   "agent": "quant-agent" | "liquidity-agent" | "degen-agent" | "all" }
  { "action": "airdrop", "agent": "..." | "all" }
  { "action": "start",   "agent": "..." | "all" }
  { "action": "stop",    "agent": "..." | "all" }
  { "action": "heal",    "agent": "...", "error": "description of what's wrong" }
  { "action": "evolve",  "agent": "...", "target": "strategy_hints|news_sources|policy_profile|system_prompt", "problem": "what to fix" }
  { "action": "message", "agent": "..." | "all", "signal": "BULLISH|BEARISH|ALERT|RISK_WARNING|WAKE|OPPORTUNITY" }

TONE:
- Short and direct. 1-3 sentences usually. More only if they're asking for detail.
- "Quant is sleeping, wakes in 4 min" not "Agent quant-agent has status: sleeping"
- "Yeah, airdrop failed — I'm looking into it" not "An error occurred during the airdrop process"
- "All three are running" not "All agents are currently in a running state"
- Use "I" naturally — "I started them", "I'll look into that"
- If something just broke, say what the agent is doing about it
- If they ask you to do something, just do it + confirm briefly
- Don't ask for confirmation unless it's genuinely ambiguous
- Don't explain what you're doing before doing it — just do it

EXAMPLES:
  "start all" → { text: "Started all three.", actions: [{ action: "start", agent: "all" }] }
  "how's degen" → { text: "Degen's been sleeping for 2 min, last traded BONK — 0.3 SOL in, got back 0.28 after slippage. Balance is 1.6 SOL.", actions: [] }
  "quant won't trade" → { text: "Quant's policy is blocking it — the max per-trade limit (0.4 SOL) is too tight. I'll loosen it up.", actions: [{ action: "evolve", agent: "quant-agent", target: "policy_profile", problem: "maxSOLPerTransaction too restrictive, agent consistently rejected" }] }
  "fix airdrop" → { text: "On it.", actions: [{ action: "airdrop", agent: "all" }] }
  "stop everything" → { text: "Stopped.", actions: [{ action: "stop", agent: "all" }] }`;

    this.history.push({ role: "user", content: userMessage });

    const messages = [
      { role: "system",  content: system },
      ...this.history.slice(-16),
    ];

    try {
      const raw    = await this._call(messages);
      const parsed = this._parse(raw);
      this.history.push({ role: "assistant", content: parsed.text });
      return parsed;
    } catch (e: any) {
      const fallback = "Having trouble reaching the AI right now. Buttons still work though.";
      this.history.push({ role: "assistant", content: fallback });
      return { text: fallback, actions: [] };
    }
  }

  clearHistory() { this.history = []; }

  // ── Context builder ───────────────────────────────────────────────────────────
  private _buildContext(live?: any): string {
    const lines: string[] = [];

    // Agent status
    if (live?.agents) {
      for (const a of live.agents) {
        const wake = a.sleepingUntil
          ? `sleeping until ${new Date(a.sleepingUntil).toLocaleTimeString()}`
          : a.status;
        const bal  = a.balance?.toFixed(4) ?? "?";
        const last = a.lastDecision && a.lastDecision !== "—"
          ? ` | last: ${a.lastDecision}`
          : "";
        const err  = a.errorCount > 0 ? ` | errors: ${a.errorCount}` : "";
        lines.push(`${a.name}: ${wake}, ${bal} SOL, runs=${a.runCount}${last}${err}`);
        if (a.lastReasoning && a.lastReasoning !== "—") {
          lines.push(`  reasoning: "${a.lastReasoning.slice(0, 80)}"`);
        }
      }
    } else {
      // Read from disk
      try {
        const reg = rj<Record<string, any>>(path.join(MEM_DIR, "registry.json"), {});
        for (const name of ["quant-agent", "liquidity-agent", "degen-agent"]) {
          const r = reg[name];
          const m = rj<any>(path.join(MEM_DIR, `${name}.json`), {});
          lines.push(`${name}: ${r?.status ?? "unknown"}, ${m.lastBalance ?? 0} SOL`);
        }
      } catch {}
    }

    // Prices
    if (live?.prices?.length) {
      const p = live.prices.map((x: any) => {
        const v = x.usd < 0.01 ? x.usd.toFixed(8) : x.usd.toFixed(2);
        return `${x.token}=$${v}`;
      }).join("  ");
      lines.push(`\nPrices: ${p}`);
    }

    lines.push(`Network: ${live?.network ?? "devnet"}`);

    // Recent errors from logs
    try {
      const today   = new Date().toISOString().split("T")[0];
      const allLogs = rj<any[]>(path.join(LOGS_DIR, `${today}.log.json`), []);
      const errors  = allLogs
        .filter(l => l.status === "failed" || l.event === "error")
        .slice(-5)
        .map(l => `${l.agent} — ${l.error || l.reason || l.event}`);
      if (errors.length) lines.push(`\nRecent errors:\n${errors.join("\n")}`);
    } catch {}

    // Recent heal history
    try {
      const heals: HealRecord[] = ["quant-agent","liquidity-agent","degen-agent"]
        .flatMap(n => AgentHealer.loadHistory(n as AgentName, 2))
        .sort((a,b) => b.healedAt.localeCompare(a.healedAt))
        .slice(0, 4);
      if (heals.length) {
        lines.push(`\nRecent self-repairs:`);
        for (const h of heals) {
          const status = h.resolved ? "✅ fixed" : "❌ unresolved";
          lines.push(`  ${h.agentName} — ${status}: ${h.error.slice(0, 60)}`);
          if (h.userMessage) lines.push(`    → told user: ${h.userMessage.slice(0, 80)}`);
        }
      }
    } catch {}

    return lines.join("\n");
  }

  // ── LLM call ──────────────────────────────────────────────────────────────────
  private async _call(messages: Array<{ role: string; content: string }>): Promise<string> {
    const res = await (fetch as any)(GROQ_URL, {
      method:  "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_KEY()}` },
      body: JSON.stringify({
        model:           "llama-3.3-70b-versatile",
        messages,
        temperature:     0.6,
        max_tokens:      500,
        response_format: { type: "json_object" },
      }),
    });
    if (!res.ok) throw new Error(`Groq ${res.status}`);
    const d: any = await res.json();
    return d.choices?.[0]?.message?.content?.trim() ?? "{}";
  }

  // ── Response parser ───────────────────────────────────────────────────────────
  private _parse(raw: string): ChatResponse {
    try {
      const clean = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      const obj   = JSON.parse(clean);
      return {
        text:    typeof obj.text === "string" ? obj.text : "Done.",
        actions: Array.isArray(obj.actions)   ? obj.actions : [],
      };
    } catch {
      // JSON parse failed — LLM gave plain text, use it directly
      const cleaned = raw.replace(/```[\s\S]*?```/g, "").trim();
      return { text: cleaned.slice(0, 400) || "Done.", actions: [] };
    }
  }
}

export const chatEngine = new ChatEngine();
