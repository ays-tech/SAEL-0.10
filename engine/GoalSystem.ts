/**
 * engine/GoalSystem.ts
 *
 * Each agent has a persistent mission (AgentGoal).
 * On every wake cycle, the agent evaluates its goal before deciding.
 * The goal context is injected into the LLM prompt so decisions
 * are always made in service of the mission.
 *
 * Default goals:
 *   quant-agent     : Grow wallet to 2 SOL via disciplined swaps. Max 15% drawdown.
 *   liquidity-agent : Maintain 60% SOL / 40% USDC allocation. Max 20% drawdown.
 *   degen-agent     : 10x the wallet (high risk accepted). Max 50% drawdown.
 *
 * Goals are stored in memory/goals/<agent>.goal.json
 * and updated after every execution cycle.
 */

import * as fs from "fs";
import * as path from "path";
import { v4 as uuidv4 } from "uuid";
import { AgentName, AgentGoal, GoalProgress, GoalEvaluation, GoalStatus } from "../types";

const GOALS_DIR = path.resolve(__dirname, "../memory/goals");

// ─── Default missions per agent ───────────────────────────────────────────────
const DEFAULT_GOALS: Record<AgentName, Omit<AgentGoal, "id" | "createdAt" | "status" | "progress">> = {
  "quant-agent": {
    agentName:         "quant-agent",
    objective:         "Grow the wallet from starting balance to 2 SOL through disciplined, data-driven swaps. Prioritise capital preservation. Use technical signals and news sentiment to time entries.",
    targetBalanceSOL:  2.0,
    maxDrawdownPct:    15,
  },
  "liquidity-agent": {
    agentName:          "liquidity-agent",
    objective:          "Maintain a balanced portfolio: 60% SOL, 40% USDC. Rebalance when allocation drifts more than 10%. Protect against downside by rotating to USDC in bearish conditions.",
    targetAllocation:   { SOL: 60, USDC: 40 },
    maxDrawdownPct:     20,
  },
  "degen-agent": {
    agentName:        "degen-agent",
    objective:        "Maximise returns aggressively. Target 3x the starting balance. High risk is acceptable. Act on momentum, FOMO opportunities, and signals from other agents. Move fast.",
    maxDrawdownPct:   50,
  },
};

export class GoalSystem {
  private goalsPath(agent: AgentName): string {
    if (!fs.existsSync(GOALS_DIR)) fs.mkdirSync(GOALS_DIR, { recursive: true });
    return path.join(GOALS_DIR, `${agent}.goal.json`);
  }

  // ── Load or create goal ───────────────────────────────────────────────────

  loadGoal(agent: AgentName, currentBalance: number): AgentGoal {
    const filePath = this.goalsPath(agent);

    if (fs.existsSync(filePath)) {
      try {
        return JSON.parse(fs.readFileSync(filePath, "utf8")) as AgentGoal;
      } catch { /* re-create */ }
    }

    const defaults = DEFAULT_GOALS[agent];
    const goal: AgentGoal = {
      ...defaults,
      id:        uuidv4(),
      status:    "active",
      createdAt: new Date().toISOString(),
      progress: {
        startingBalanceSOL: currentBalance,
        peakBalanceSOL:     currentBalance,
        currentBalanceSOL:  currentBalance,
        pctGain:            0,
        drawdownFromPeak:   0,
        cyclesRun:          0,
        lastEvaluatedAt:    new Date().toISOString(),
      },
    };

    this.saveGoal(goal);
    return goal;
  }

  saveGoal(goal: AgentGoal): void {
    fs.writeFileSync(this.goalsPath(goal.agentName), JSON.stringify(goal, null, 2), "utf8");
  }

  // ── Evaluate progress ─────────────────────────────────────────────────────

  evaluate(goal: AgentGoal, currentBalance: number): GoalEvaluation {
    const p = goal.progress;

    // Update progress metrics
    p.currentBalanceSOL = currentBalance;
    p.peakBalanceSOL    = Math.max(p.peakBalanceSOL, currentBalance);
    p.pctGain           = ((currentBalance - p.startingBalanceSOL) / p.startingBalanceSOL) * 100;
    p.drawdownFromPeak  = ((p.peakBalanceSOL - currentBalance) / p.peakBalanceSOL) * 100;
    p.cyclesRun        += 1;
    p.lastEvaluatedAt   = new Date().toISOString();

    // Check goal completion
    let goalMet    = false;
    let shouldAbort = false;
    let progressSummary = "";
    let suggestedAdjustment: string | undefined;

    // Drawdown check
    if (p.drawdownFromPeak >= goal.maxDrawdownPct) {
      shouldAbort = true;
      progressSummary = `⚠ DRAWDOWN LIMIT HIT: ${p.drawdownFromPeak.toFixed(1)}% from peak (limit: ${goal.maxDrawdownPct}%). Consider moving to stablecoins.`;
      suggestedAdjustment = "Rotate majority of holdings to USDC to stop the bleeding. Re-evaluate strategy.";
    }

    // Target balance check
    if (goal.targetBalanceSOL && currentBalance >= goal.targetBalanceSOL) {
      goalMet = true;
      progressSummary = `🎯 TARGET REACHED: ${currentBalance.toFixed(4)} SOL ≥ ${goal.targetBalanceSOL} SOL. Mission accomplished!`;
    }

    // Deadline check
    if (goal.deadlineISO && new Date() > new Date(goal.deadlineISO)) {
      progressSummary += ` ⏰ DEADLINE PASSED.`;
    }

    // Normal progress summary
    if (!goalMet && !shouldAbort) {
      const gainStr     = p.pctGain >= 0 ? `+${p.pctGain.toFixed(1)}%` : `${p.pctGain.toFixed(1)}%`;
      const targetStr   = goal.targetBalanceSOL ? ` | Target: ${goal.targetBalanceSOL} SOL` : "";
      const drawdownStr = p.drawdownFromPeak > 5 ? ` | Drawdown: ${p.drawdownFromPeak.toFixed(1)}% from peak` : "";
      progressSummary   = `Balance: ${currentBalance.toFixed(4)} SOL (${gainStr} from start${targetStr})${drawdownStr}. Cycles: ${p.cyclesRun}.`;

      if (p.pctGain < -10) suggestedAdjustment = "Portfolio down significantly — consider de-risking.";
      else if (p.pctGain > 20) suggestedAdjustment = "Strong gains — consider taking some profit into USDC.";
    }

    // Update goal status
    if (goalMet)       goal.status = "achieved";
    else if (shouldAbort) goal.status = "active"; // still active but needs action
    this.saveGoal(goal);

    return { goalMet, shouldAbort, progressSummary, suggestedAdjustment };
  }

  // ── Format for LLM prompt ─────────────────────────────────────────────────

  formatForPrompt(goal: AgentGoal, evaluation: GoalEvaluation): string {
    return `
=== YOUR MISSION ===
Objective : ${goal.objective}
Progress  : ${evaluation.progressSummary}
${evaluation.suggestedAdjustment ? `Hint      : ${evaluation.suggestedAdjustment}` : ""}
${evaluation.shouldAbort ? "⚠️  DRAWDOWN LIMIT EXCEEDED — prioritise capital preservation now." : ""}
${evaluation.goalMet     ? "🎯 MISSION COMPLETE — maintain and protect gains." : ""}
`.trim();
  }

  // ── Update goal with new balance (call after each cycle) ─────────────────

  updateAfterCycle(agent: AgentName, newBalance: number): AgentGoal {
    const goal = this.loadGoal(agent, newBalance);
    this.evaluate(goal, newBalance);
    return goal;
  }
}

export const goalSystem = new GoalSystem();
