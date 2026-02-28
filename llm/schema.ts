/**
 * llm/schema.ts
 * Schema definitions and validators for AgentDecision responses.
 * The LLM now returns a full decision: action + sleep + messages.
 */

import { AgentDecision, TradeAction, OutboundMessage, TokenSymbol } from "../types";

const BASE58    = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TOKENS    = ["SOL", "USDC", "USDT", "BONK"] as const;
const AGENTS    = ["quant-agent", "liquidity-agent", "degen-agent", "broadcast"] as const;
const SIGNALS   = ["BULLISH","BEARISH","ALERT","NEWS","PRICE_DATA","OPPORTUNITY","RISK_WARNING","STATUS","WAKE","SLEEP"] as const;
const ACTIONS   = ["transfer", "swap", "stake", "none"] as const;

export type ValidationResult = { valid: true } | { valid: false; error: string };

export function validateDecision(obj: any): ValidationResult {
  if (!obj || typeof obj !== "object") return { valid: false, error: "Response must be a JSON object" };

  // ── action ──────────────────────────────────────────────────────────────
  const a = obj.action;
  if (!a || !ACTIONS.includes(a?.action)) return { valid: false, error: `action.action must be one of: ${ACTIONS.join(", ")}` };

  if (a.action === "transfer") {
    if (typeof a.amount !== "number" || a.amount <= 0) return { valid: false, error: "transfer.amount must be a positive number" };
    if (!BASE58.test(a.target ?? ""))                  return { valid: false, error: `transfer.target is not a valid Solana address` };
  }
  if (a.action === "swap") {
    if (!TOKENS.includes(a.inputToken))                return { valid: false, error: `swap.inputToken must be one of: ${TOKENS.join(", ")}` };
    if (!TOKENS.includes(a.outputToken))               return { valid: false, error: `swap.outputToken must be one of: ${TOKENS.join(", ")}` };
    if (a.inputToken === a.outputToken)                return { valid: false, error: "swap.inputToken and outputToken must differ" };
    if (typeof a.amount !== "number" || a.amount <= 0) return { valid: false, error: "swap.amount must be a positive number" };
    if (typeof a.slippageBps !== "number")             return { valid: false, error: "swap.slippageBps must be a number" };
  }
  if (typeof a.reason !== "string" || !a.reason.trim()) return { valid: false, error: "action.reason must be a non-empty string" };

  // ── sleepMinutes ─────────────────────────────────────────────────────────
  if (typeof obj.sleepMinutes !== "number" || obj.sleepMinutes < 1 || obj.sleepMinutes > 480) {
    return { valid: false, error: "sleepMinutes must be a number between 1 and 480" };
  }

  // ── messages ─────────────────────────────────────────────────────────────
  if (!Array.isArray(obj.messages)) return { valid: false, error: "messages must be an array" };
  for (const m of obj.messages) {
    if (!AGENTS.includes(m.to))     return { valid: false, error: `message.to must be one of: ${AGENTS.join(", ")}` };
    if (!SIGNALS.includes(m.signal)) return { valid: false, error: `message.signal must be one of: ${SIGNALS.join(", ")}` };
    if (!m.data || typeof m.data !== "object") return { valid: false, error: "message.data must be an object" };
  }

  // ── reasoning ────────────────────────────────────────────────────────────
  if (typeof obj.reasoning !== "string" || !obj.reasoning.trim()) {
    return { valid: false, error: "reasoning must be a non-empty string" };
  }

  return { valid: true };
}

// ─── System prompt ────────────────────────────────────────────────────────────

export const DECISION_SYSTEM_PROMPT = `You are an autonomous Solana trading agent with your own wallet, memory, and judgment.

On each wake cycle you receive:
- Live token prices
- Recent crypto news with sentiment
- Your current wallet balance
- Messages from other agents
- Your own recent trade history

You must respond with ONLY a valid JSON object matching this exact schema — no markdown, no explanation:

{
  "action": {
    "action": "swap" | "transfer" | "none",
    // if swap:
    "inputToken": "SOL" | "USDC" | "USDT" | "BONK",
    "outputToken": "SOL" | "USDC" | "USDT" | "BONK",
    "amount": <positive number>,
    "slippageBps": <number 10-300>,
    "reason": "<why you're making this trade>",
    // if transfer:
    "amount": <positive number in SOL>,
    "target": "<valid base58 Solana address>",
    "reason": "<why>",
    // if none:
    "reason": "<why you're not acting>"
  },
  "sleepMinutes": <1-480>,
  "messages": [
    {
      "to": "quant-agent" | "liquidity-agent" | "degen-agent" | "broadcast",
      "signal": "BULLISH" | "BEARISH" | "ALERT" | "NEWS" | "PRICE_DATA" | "OPPORTUNITY" | "RISK_WARNING" | "STATUS" | "WAKE" | "SLEEP",
      "data": { <any relevant key-value pairs> }
    }
  ],
  "reasoning": "<your chain of thought — what you observed and why you decided this>"
}

Decision guidelines:
- Be conservative with funds — this is devnet but habits matter
- If unsure or news is unclear → action: none, sleep longer
- If you see a clear opportunity → act within your policy limits
- Use messages to alert other agents about things they should know
- sleepMinutes: short (2-5) if things are volatile, longer (30-60) if quiet
- You can send 0 or more messages — only send if genuinely useful
- stake action is not yet supported — use none instead`;
