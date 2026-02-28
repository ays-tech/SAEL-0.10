/**
 * engine/DebateModerator.ts
 *
 * Runs a structured multi-agent debate before any significant action.
 * Process:
 *   Round 1 — Each agent submits its position + argument independently
 *   Round 2 — Each agent sees others' positions and may rebut
 *   Round 3 — Moderator LLM weighs all arguments and produces consensus
 *
 * The consensus action is what actually gets executed.
 * Dissenting agents are noted and their concerns logged.
 *
 * Debates are triggered when:
 *   - Any agent proposes a trade > 30% of policy max exposure
 *   - Agents send conflicting signals (BULLISH vs BEARISH)
 *   - A RISK_WARNING message is in any inbox
 *
 * Debate transcripts are written to memory/debates/ for dashboard display.
 */

import * as fs from "fs";
import * as path from "path";
import { v4 as uuidv4 } from "uuid";
import chalk from "chalk";
import fetch from "node-fetch";
import {
  AgentName,
  TradeAction,
  DebatePosition,
  DebateRound,
  DebateResult,
  IntelContext,
  AgentGoal,
} from "../types";

const DEBATES_DIR   = path.resolve(__dirname, "../memory/debates");
const GROQ_API_URL  = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_API_KEY  = () => process.env.GROQ_API_KEY || "";

// Moderator uses the smartest available model
const MODERATOR_MODEL = "llama-3.3-70b-versatile";

export class DebateModerator {
  constructor() {
    if (!fs.existsSync(DEBATES_DIR)) fs.mkdirSync(DEBATES_DIR, { recursive: true });
  }

  // ── Main entry point ──────────────────────────────────────────────────────

  async runDebate(
    proposals: Map<AgentName, TradeAction>,
    intel: IntelContext,
    goals: Map<AgentName, AgentGoal>
  ): Promise<DebateResult> {
    const debateId = uuidv4();
    const startedAt = new Date().toISOString();

    console.log(chalk.magenta.bold(`\n[Debate] ⚖️  Starting multi-agent debate (id: ${debateId.slice(0, 8)})`));

    // ── Round 1: Initial positions ─────────────────────────────────────────
    console.log(chalk.magenta(`[Debate] Round 1: Gathering positions...`));
    const round1Positions = await this._gatherPositions(proposals, intel, goals);
    const round1: DebateRound = { round: 1, positions: round1Positions };

    this._printRound(round1);

    // ── Round 2: Rebuttals ─────────────────────────────────────────────────
    console.log(chalk.magenta(`[Debate] Round 2: Rebuttals...`));
    const rebuttals = await this._gatherRebuttals(round1Positions, intel);
    const round2: DebateRound = { round: 2, positions: round1Positions, rebuttals };

    this._printRebuttals(rebuttals);

    // ── Round 3: Moderator verdict ─────────────────────────────────────────
    console.log(chalk.magenta(`[Debate] Round 3: Moderator deliberating...`));
    const verdict = await this._moderatorVerdict(round1Positions, rebuttals, intel);

    const dissent = round1Positions
      .filter(p => p.stance !== this._actionToStance(verdict.consensus))
      .map(p => p.agent);

    const result: DebateResult = {
      id:                  debateId,
      startedAt,
      completedAt:         new Date().toISOString(),
      rounds:              [round1, round2],
      consensus:           verdict.consensus,
      dissent,
      moderatorReasoning:  verdict.reasoning,
      winningSide:         dissent.length === 0 ? "split" :
                           round1Positions.find(p => p.stance === this._actionToStance(verdict.consensus))?.agent ?? "split",
    };

    this._saveDebate(result);
    this._printVerdict(result);
    return result;
  }

  // ── Round 1: Each agent argues for its proposal ───────────────────────────

  private async _gatherPositions(
    proposals: Map<AgentName, TradeAction>,
    intel: IntelContext,
    goals: Map<AgentName, AgentGoal>
  ): Promise<DebatePosition[]> {
    const positions: DebatePosition[] = [];

    for (const [agent, action] of proposals) {
      const goal = goals.get(agent);
      const priceStr = intel.prices.map(p => `${p.token}=$${p.usd.toFixed(4)}`).join(", ");
      const newsStr  = intel.news.slice(0, 3).map(n => `[${n.sentiment.toUpperCase()}] ${n.title}`).join("; ");

      const prompt = `You are ${agent} in a multi-agent debate about what action to take.

Current market: ${priceStr}
News: ${newsStr}
Your proposed action: ${JSON.stringify(action)}
Your mission: ${goal?.objective ?? "grow the wallet"}
Your goal progress: ${goal?.progress ? `${goal.progress.pctGain.toFixed(1)}% gain, ${goal.progress.drawdownFromPeak.toFixed(1)}% drawdown` : "unknown"}

Make your case for your proposed action in 2-3 sentences. Be specific — cite prices, news, or goal alignment. End with a confidence score 0-100.

Respond with ONLY this JSON:
{
  "stance": "BUY" | "SELL" | "HOLD" | "SWAP",
  "argument": "<your 2-3 sentence argument>",
  "confidence": <0-100>
}`;

      try {
        const response = await this._callLLM(agent, prompt, 200);
        const parsed   = JSON.parse(response);
        positions.push({
          agent,
          stance:          parsed.stance ?? "HOLD",
          proposedAction:  action,
          argument:        parsed.argument ?? "No argument provided.",
          confidence:      typeof parsed.confidence === "number" ? parsed.confidence : 50,
        });
      } catch {
        // Fallback position if LLM fails
        positions.push({
          agent,
          stance:         this._actionToStance(action),
          proposedAction: action,
          argument:       `I propose: ${action.action}. Reason: ${action.reason}`,
          confidence:     50,
        });
      }
    }

    return positions;
  }

  // ── Round 2: Each agent reads others' arguments and rebuts ────────────────

  private async _gatherRebuttals(
    positions: DebatePosition[],
    intel: IntelContext
  ): Promise<Record<AgentName, string>> {
    const rebuttals: Record<AgentName, string> = {} as any;

    for (const pos of positions) {
      const others = positions.filter(p => p.agent !== pos.agent);
      const othersStr = others.map(p =>
        `${p.agent} (${p.stance}, confidence ${p.confidence}): "${p.argument}"`
      ).join("\n");

      const prompt = `You are ${pos.agent}. You just heard the other agents' arguments:

${othersStr}

Your own position: ${pos.stance} (confidence: ${pos.confidence})
Your argument was: "${pos.argument}"

Write a 1-2 sentence rebuttal. Do you stand firm or change your position? Be direct.
Respond with ONLY a plain string — your rebuttal text, no JSON.`;

      try {
        const rebuttal = await this._callLLM(pos.agent, prompt, 150);
        rebuttals[pos.agent] = rebuttal.replace(/^["']|["']$/g, "").trim();
      } catch {
        rebuttals[pos.agent] = `I stand by my ${pos.stance} position.`;
      }
    }

    return rebuttals;
  }

  // ── Round 3: Moderator weighs all arguments and picks consensus ───────────

  private async _moderatorVerdict(
    positions: DebatePosition[],
    rebuttals: Record<AgentName, string>,
    intel: IntelContext
  ): Promise<{ consensus: TradeAction; reasoning: string }> {
    const priceStr  = intel.prices.map(p => `${p.token}=$${p.usd.toFixed(4)}`).join(", ");
    const posStr    = positions.map(p =>
      `${p.agent}: ${p.stance} (confidence ${p.confidence})\n  Argument: ${p.argument}\n  Rebuttal: ${rebuttals[p.agent] ?? "—"}`
    ).join("\n\n");

    const allProposals = positions.map(p => p.proposedAction);

    const prompt = `You are the neutral moderator of a multi-agent trading debate on Solana devnet.

Market context: ${priceStr}
News: ${intel.news.slice(0, 2).map(n => n.title).join("; ")}

Agent positions and rebuttals:
${posStr}

All proposed actions:
${JSON.stringify(allProposals, null, 2)}

Your job: weigh all arguments, consider market context, and pick the single best action.
Choose the most defensible action — not necessarily the majority view.
If all propose "none", consensus is "none".

Respond with ONLY this JSON:
{
  "consensus": { <the chosen TradeAction object — must match one of the proposals exactly> },
  "reasoning": "<2-3 sentence explanation of why you chose this>"
}`;

    try {
      const response = await this._callLLM("quant-agent", prompt, 400, MODERATOR_MODEL);
      const parsed   = JSON.parse(response);
      return {
        consensus: parsed.consensus,
        reasoning: parsed.reasoning ?? "Moderator selected consensus action.",
      };
    } catch {
      // Fallback: pick the highest-confidence position
      const top = [...positions].sort((a, b) => b.confidence - a.confidence)[0];
      return {
        consensus: top.proposedAction,
        reasoning: `Defaulted to highest-confidence proposal from ${top.agent}.`,
      };
    }
  }

  // ── LLM helper ────────────────────────────────────────────────────────────

  private async _callLLM(
    agent: AgentName,
    prompt: string,
    maxTokens: number,
    model: string = "llama-3.1-8b-instant"
  ): Promise<string> {
    const res = await fetch(GROQ_API_URL, {
      method:  "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_API_KEY()}` },
      body: JSON.stringify({
        model,
        messages:        [{ role: "user", content: prompt }],
        temperature:     0.5,
        max_tokens:      maxTokens,
        response_format: prompt.includes("ONLY this JSON") ? { type: "json_object" } : undefined,
      }),
    });

    if (!res.ok) throw new Error(`Groq ${res.status}`);
    const data = await res.json() as any;
    return data.choices?.[0]?.message?.content?.trim() ?? "";
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private _actionToStance(action: TradeAction): "BUY" | "SELL" | "HOLD" | "SWAP" {
    if (action.action === "none") return "HOLD";
    if (action.action === "swap") return "SWAP";
    if (action.action === "transfer") return "SELL";
    return "HOLD";
  }

  private _saveDebate(result: DebateResult): void {
    const date = new Date().toISOString().split("T")[0];
    const file = path.join(DEBATES_DIR, `${date}.debates.json`);
    let existing: DebateResult[] = [];
    if (fs.existsSync(file)) {
      try { existing = JSON.parse(fs.readFileSync(file, "utf8")); } catch { existing = []; }
    }
    existing.push(result);
    fs.writeFileSync(file, JSON.stringify(existing.slice(-20), null, 2), "utf8");
  }

  private _printRound(round: DebateRound): void {
    for (const p of round.positions) {
      console.log(chalk.magenta(`  ${p.agent}: ${chalk.bold(p.stance)} (${p.confidence}%) — "${p.argument.slice(0, 80)}..."`));
    }
  }

  private _printRebuttals(rebuttals: Record<AgentName, string>): void {
    for (const [agent, rebuttal] of Object.entries(rebuttals)) {
      console.log(chalk.magenta(`  ${agent}: "${rebuttal.slice(0, 80)}..."`));
    }
  }

  private _printVerdict(result: DebateResult): void {
    const action = result.consensus.action;
    const color  = action === "none" ? chalk.gray : chalk.green;
    console.log(chalk.magenta.bold(`[Debate] ✅ Consensus: ${color(action.toUpperCase())}`));
    console.log(chalk.magenta(`[Debate] Reasoning: ${result.moderatorReasoning.slice(0, 120)}`));
    if (result.dissent.length > 0) {
      console.log(chalk.magenta(`[Debate] Dissent: ${result.dissent.join(", ")}`));
    }
  }

  // ── Read recent debates (for dashboard) ──────────────────────────────────

  static loadRecentDebates(limit = 5): DebateResult[] {
    if (!fs.existsSync(DEBATES_DIR)) return [];
    const date = new Date().toISOString().split("T")[0];
    const file = path.join(DEBATES_DIR, `${date}.debates.json`);
    if (!fs.existsSync(file)) return [];
    try {
      const all: DebateResult[] = JSON.parse(fs.readFileSync(file, "utf8"));
      return all.slice(-limit).reverse();
    } catch { return []; }
  }
}

export const debateModerator = new DebateModerator();
