/**
 * engine/AutonomousAgent.ts
 *
 * Self-driving agent. Each cycle:
 *   wake → intel → goal eval → LLM → debate? → policy → sign → sleep
 *
 * Registry callbacks keep dashboard state accurate in real time.
 * Explorer links printed for every confirmed transaction.
 * Error retry: transient failures sleep 2min then retry, not crash.
 */

import chalk from "chalk";
import { AgentWallet } from "../wallet/AgentWallet";
import { PolicyEngine } from "../policy/PolicyEngine";
import { LiteLLMRouter } from "../llm/LiteLLMRouter";
import { MemoryManager } from "../memory/MemoryManager";
import { IntelGatherer } from "./IntelGatherer";
import { messageBus } from "./MessageBus";
import { GoalSystem } from "./GoalSystem";
import { DebateModerator } from "./DebateModerator";
import { logger } from "../logs/Logger";
import { AgentHealer } from "./AgentHealer";
import {
  AgentConfig, AgentDecision, ExecutionResult,
  PastAction, TradeAction, TransferToolCall, SwapToolCall,
  IntelContext, AgentGoal, Network,
} from "../types";

const GROQ_API_KEY = process.env.GROQ_API_KEY || "";

// Shared pool for debate system
export const agentPool: Map<string, AutonomousAgent> = new Map();

// Registry state callback — set by AgentRegistry so agents can push live state
export type RegistryCallback = (
  name: string,
  patch: {
    status?:    string;
    nextRunAt?: string | null;
    runCount?:  number;
    errorCount?: number;
    lastResult?: ExecutionResult;
  }
) => void;
export let registryCallback: RegistryCallback | null = null;
export function setRegistryCallback(cb: RegistryCallback) { registryCallback = cb; }

export class AutonomousAgent {
  private wallet:  AgentWallet;
  private policy:  PolicyEngine;
  private llm:     LiteLLMRouter;
  private memory:  MemoryManager;
  private intel:   IntelGatherer;
  private goals:   GoalSystem;
  private debates: DebateModerator;
  private healer: AgentHealer;
  public  config:  AgentConfig;

  private running    = false;
  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private runCount   = 0;
  private errorCount = 0;

  // Live state for dashboard
  public lastDecision   = "";
  public lastReasoning  = "";
  public sleepingUntil: string | null = null;
  public currentGoal:   AgentGoal | null = null;

  constructor(config: AgentConfig) {
    if (!GROQ_API_KEY) throw new Error("GROQ_API_KEY not set — get a free key at https://console.groq.com");
    this.config  = config;
    this.wallet  = new AgentWallet(config.name, config.password, this._rpcUrl(), config.network);
    this.policy  = new PolicyEngine(config.policy);
    this.llm     = new LiteLLMRouter(config.name, config.model, "", GROQ_API_KEY);
    this.memory  = new MemoryManager(config.name);
    this.intel   = new IntelGatherer(this._rpcUrl());
    this.goals   = new GoalSystem();
    this.debates    = new DebateModerator();
    this.healer = new AgentHealer(config.name);
  }

  private _rpcUrl(): string {
    return process.env.RPC_URL ||
      (this.config.network === "mainnet"
        ? "https://api.mainnet-beta.solana.com"
        : "https://api.devnet.solana.com");
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    agentPool.set(this.config.name, this);
    console.log(chalk.green(`\n[${this.config.name}] 🟢 Started on ${this.config.network}`));
    this._loop();
  }

  stop(): void {
    this.running = false;
    this.sleepingUntil = null;
    agentPool.delete(this.config.name);
    if (this.sleepTimer) { clearTimeout(this.sleepTimer); this.sleepTimer = null; }
    registryCallback?.(this.config.name, { status: "stopped", nextRunAt: null });
    console.log(chalk.gray(`[${this.config.name}] 🔴 Stopped`));
  }

  isRunning(): boolean { return this.running; }

  // ── Main loop ─────────────────────────────────────────────────────────────

  private async _loop(): Promise<void> {
    if (!this.running) return;

    const tag = chalk.cyan(`[${this.config.name}]`);
    this.sleepingUntil = null;
    this.runCount++;
    registryCallback?.(this.config.name, { status: "running", runCount: this.runCount, nextRunAt: null });

    console.log(`\n${tag} ⚡ ${chalk.bold(`Cycle ${this.runCount}`)} — ${new Date().toLocaleTimeString()}`);
    logger.info({ agent: this.config.name, event: "wake", status: "approved" });

    let sleepMinutes = this.config.defaultSleepMinutes;
    let lastResult:   ExecutionResult = { success: true, policyCheck: "skipped", sleepMinutes };

    try {
      // 1. Wallet + memory
      const address = await this.wallet.load();
      const mem     = this.memory.load(address);
      const balance = await this.wallet.getBalance();

      // 1b. Auto-airdrop on devnet when balance is critically low
      if (balance < 0.05 && this.config.network === "devnet") {
        console.log(`${tag} 🚰 Balance critically low (${balance.toFixed(4)} SOL) — requesting auto-airdrop...`);
        try {
          await this.wallet.requestAirdrop(2);
          console.log(`${tag} ✅ Auto-airdrop complete`);
        } catch (e) {
          console.log(`${tag} ⚠ Auto-airdrop failed: ${e} — will retry next cycle`);
        }
      }

      // 2. Goal evaluation
      const goal       = this.goals.loadGoal(this.config.name, balance);
      const evaluation = this.goals.evaluate(goal, balance);
      this.currentGoal = goal;
      console.log(`${tag} 🎯 ${evaluation.progressSummary.slice(0, 90)}`);

      // 3. Intel + inbox
      const inbox = messageBus.readInbox(this.config.name);
      messageBus.clearInbox(this.config.name);
      const intel = await this.intel.gather(address, inbox);
      this._printIntel(intel, tag);

      // Self-heal: if news is consistently empty, try to fix the source
      if (intel.news.length === 0) {
        this.healer.heal(
          "News sources returned no results",
          "IntelGatherer.gather() returned 0 news items — RSS/API feeds may be broken"
        ).catch(() => {});
      }

      // 4. LLM decision
      const goalCtx = this.goals.formatForPrompt(goal, evaluation);
      const prompt  = this._buildPrompt(intel, mem, address, goalCtx);
      console.log(`${tag} 🤔 Thinking... (${this.config.model})`);
      const decision    = await this.llm.getDecision(prompt);
      sleepMinutes      = decision.sleepMinutes;
      this.lastDecision = decision.action.action;
      this.lastReasoning= decision.reasoning;
      this._printDecision(decision, tag);

      // Self-heal: if agent expresses a capability gap in reasoning, try to fix it
      const lower = decision.reasoning.toLowerCase();
      const capGap = ["i need", "i wish i could", "if i had", "i don't have access", "missing tool", "need more data"].some(p => lower.includes(p));
      if (capGap) {
        this.healer.heal(
          "Agent expressed a capability gap",
          `Agent reasoning: "${decision.reasoning.slice(0, 200)}"`
        ).catch(() => {});
      }

      // 5. Debate check
      const finalAction = await this._maybeDebate(decision, intel, goal, tag);

      // 6. Outbound messages
      if (decision.messages.length > 0) {
        messageBus.sendMany(this.config.name, decision.messages);
        console.log(`${tag} 📨 Sent ${decision.messages.length} msg(s): ${decision.messages.map(m => `${m.signal}→${m.to}`).join(", ")}`);
      }

      // 7. Execute
      lastResult = await this._executeAction(finalAction, mem, balance, tag);

      // 8. Update memory + goal
      const newBalance = await this.wallet.getBalance();
      this.goals.updateAfterCycle(this.config.name, newBalance);

      const pastAction: PastAction = {
        timestamp:    new Date().toISOString(),
        action:       finalAction.action as any,
        amount:       (finalAction as any).amount ?? 0,
        target:       (finalAction as any).target,
        inputToken:   (finalAction as any).inputToken,
        outputToken:  (finalAction as any).outputToken,
        reason:       finalAction.reason,
        status:       lastResult.success ? "approved" : finalAction.action === "none" ? "skipped" : "failed",
        txHash:       lastResult.txHash,
        explorerUrl:  lastResult.explorerUrl,
        policyCheck:  lastResult.policyCheck,
        policyReason: lastResult.policyReason,
      };
      const updated = this.memory.recordAction(mem, pastAction, newBalance);
      updated.lastSleepMinutes = sleepMinutes;
      this.memory.save(updated);

    } catch (err) {
      const error = (err as Error).message;
      console.error(`${tag} ${chalk.red("⚠ Error:")} ${error}`);
      logger.info({ agent: this.config.name, event: "error", status: "failed", error });
      this.errorCount++;
      registryCallback?.(this.config.name, { errorCount: this.errorCount });

      // Self-heal: try to understand and fix the error
      this.healer.heal(error, `Agent cycle failed during normal operation`).catch(() => {});
      sleepMinutes = 2;
      lastResult = { success: false, error, policyCheck: "skipped", sleepMinutes };
    }

    // Sleep
    if (!this.running) return;

    registryCallback?.(this.config.name, { lastResult });

    const sleepMs      = sleepMinutes * 60 * 1000;
    const wakeAt       = new Date(Date.now() + sleepMs);
    this.sleepingUntil = wakeAt.toISOString();
    registryCallback?.(this.config.name, { status: "sleeping", nextRunAt: wakeAt.toISOString() });

    console.log(`${tag} 💤 Sleeping ${chalk.bold(sleepMinutes + "min")} → wake at ${chalk.gray(wakeAt.toLocaleTimeString())}`);
    logger.info({ agent: this.config.name, event: "sleep", status: "skipped", sleepMinutes });

    this.sleepTimer = setTimeout(() => { if (this.running) this._loop(); }, sleepMs);
  }

  // ── Debate ────────────────────────────────────────────────────────────────

  private async _maybeDebate(
    decision: AgentDecision, intel: IntelContext, goal: AgentGoal, tag: string
  ): Promise<TradeAction> {
    const hasRisk      = intel.inboxMessages.some(m => m.signal === "RISK_WARNING");
    const hasConflict  = intel.inboxMessages.some(m => m.signal === "BULLISH" || m.signal === "BEARISH");
    const bigTrade     = decision.action.action !== "none" &&
                         (decision.action as any).amount >= this.config.policy.maxSOLPerTransaction * 0.3;
    const shouldDebate = (hasRisk || (hasConflict && bigTrade)) && agentPool.size >= 2;

    if (!shouldDebate) return decision.action;

    console.log(`${tag} ${chalk.magenta("⚖  Triggering debate...")}`);
    const proposals = new Map<string, TradeAction>([[this.config.name, decision.action]]);
    const goals     = new Map<string, AgentGoal>([[this.config.name, goal]]);

    for (const [name, agent] of agentPool) {
      if (name === this.config.name) continue;
      proposals.set(name, { action: "none", reason: `${name} defers to debate` });
      goals.set(name, this.goals.loadGoal(name as any, 0));
    }

    try {
      const result = await this.debates.runDebate(
        proposals as Map<any, TradeAction>,
        intel,
        goals as Map<any, AgentGoal>
      );
      return result.consensus;
    } catch (err) {
      console.error(`${tag} Debate failed: ${(err as Error).message} — using own decision`);
      return decision.action;
    }
  }

  // ── Execute ───────────────────────────────────────────────────────────────

  private async _executeAction(
    action: TradeAction, mem: any, balance: number, tag: string
  ): Promise<ExecutionResult> {
    if (action.action === "none") {
      console.log(`${tag} ⏸  ${chalk.gray("No trade.")} ${chalk.italic(action.reason)}`);
      return { success: true, policyCheck: "skipped", sleepMinutes: 0 };
    }

    const check = this.policy.validate(action, balance, mem);
    const label = check.approved ? chalk.green("PASSED") : chalk.red("REJECTED");
    console.log(`${tag} 🛡  Policy: ${label} — ${check.reason}`);
    if (!check.approved) {
      logger.info({ agent: this.config.name, event: "policy_reject", status: "rejected", policyCheck: "failed", reason: check.reason, amount: (action as any).amount });
      // Self-heal: repeated rejections → healer adjusts policy profile
      this.healer.heal(
        `Policy rejected action "${action.action}" — ${check.reason}`,
        `Agent proposed ${JSON.stringify(action)} but policy blocked it: ${check.reason}`
      ).catch(() => {});
      return { success: false, policyCheck: "failed", policyReason: check.reason, sleepMinutes: 0 };
    }

    if (action.action === "transfer") return this._doTransfer(action as TransferToolCall, tag);
    if (action.action === "swap")     return this._doSwap(action as SwapToolCall, tag);
    return { success: false, error: `Unsupported: ${action.action}`, policyCheck: "passed", sleepMinutes: 0 };
  }

  private async _doTransfer(tc: TransferToolCall, tag: string): Promise<ExecutionResult> {
    try {
      const { txHash, explorerUrl } = await this.wallet.transfer(tc.target, tc.amount);
      console.log(`${tag} ✅ ${chalk.green("Transfer")} ${tc.amount} SOL`);
      console.log(`${tag}    ${chalk.underline(explorerUrl)}`);
      logger.info({ agent: this.config.name, event: "transfer", amount: tc.amount, status: "approved", txHash, explorerUrl, policyCheck: "passed", reason: tc.reason });
      return { success: true, txHash, explorerUrl, policyCheck: "passed", sleepMinutes: 0 };
    } catch (err) {
      const error = (err as Error).message;
      console.error(`${tag} ❌ ${chalk.red("Transfer failed:")} ${error}`);
      logger.info({ agent: this.config.name, event: "transfer", amount: tc.amount, status: "failed", policyCheck: "passed", error });
      return { success: false, error, policyCheck: "passed", sleepMinutes: 0 };
    }
  }

  private async _doSwap(sc: SwapToolCall, tag: string): Promise<ExecutionResult> {
    try {
      const preview = await this.wallet.previewSwap(sc.inputToken, sc.outputToken, sc.amount, sc.slippageBps);
      console.log(`${tag} 💱 Quote: ${sc.amount} ${sc.inputToken} → ~${preview.outAmountHuman.toFixed(4)} ${sc.outputToken}`);
      const result = await this.wallet.swap(sc.inputToken, sc.outputToken, sc.amount, sc.slippageBps);
      console.log(`${tag} ✅ ${chalk.green("Swap")} ${sc.amount} ${sc.inputToken} → ${result.outputAmount.toFixed(4)} ${sc.outputToken}`);
      console.log(`${tag}    ${chalk.underline(result.explorerUrl)}`);
      logger.info({ agent: this.config.name, event: "swap", amount: sc.amount, inputToken: sc.inputToken, outputToken: sc.outputToken, outputAmount: result.outputAmount, status: "approved", txHash: result.txHash, explorerUrl: result.explorerUrl, policyCheck: "passed", reason: sc.reason });
      return { success: true, txHash: result.txHash, explorerUrl: result.explorerUrl, policyCheck: "passed", sleepMinutes: 0 };
    } catch (err) {
      const error = (err as Error).message;
      console.error(`${tag} ❌ ${chalk.red("Swap failed:")} ${error}`);
      logger.info({ agent: this.config.name, event: "swap", amount: sc.amount, status: "failed", policyCheck: "passed", error });
      // Self-heal: no route found → healer looks for alternative token pairs
      if (error.includes("No Jupiter route") || error.includes("COULD_NOT_FIND_ANY_ROUTE")) {
        this.healer.heal(
          `Jupiter: no route for ${sc.inputToken}→${sc.outputToken}`,
          `Tried to swap ${sc.amount} ${sc.inputToken}→${sc.outputToken} on ${this.config.network} but Jupiter found no route`
        ).catch(() => {});
      }
      return { success: false, error, policyCheck: "passed", sleepMinutes: 0 };
    }
  }



  // ── Prompt ────────────────────────────────────────────────────────────────

  private _buildPrompt(intel: IntelContext, mem: any, address: string, goalCtx: string): string {
    const network = this.config.network;
    const prices  = intel.prices.map(p =>
      `  ${p.token}: $${p.usd.toFixed(p.usd < 0.01 ? 8 : 4)}${p.change24h != null ? ` (${p.change24h >= 0 ? "+" : ""}${p.change24h?.toFixed(1)}% 24h)` : ""}`
    ).join("\n");
    const news    = intel.news.slice(0, 6).map(n => `  [${n.sentiment.toUpperCase()}] ${n.title}`).join("\n");
    const inbox   = intel.inboxMessages.length > 0
      ? intel.inboxMessages.map(m => `  FROM ${m.from}: [${m.signal}] ${JSON.stringify(m.data)}`).join("\n")
      : "  (none)";
    const trades  = mem.pastActions?.slice(0, 5)
      .map((a: any) => `  ${a.timestamp.split("T")[0]} ${a.action} ${a.amount ?? ""} → ${a.status}${a.explorerUrl ? ` ${a.explorerUrl}` : ""}`)
      .join("\n") || "  (none yet)";

    return `You are ${this.config.name}, an autonomous trading agent on Solana ${network.toUpperCase()}.
This is a LIVE system — your decisions cause REAL transactions on the Solana blockchain.
Act decisively. If market conditions warrant action, take it within your policy limits.

${goalCtx}

=== WALLET ===
Address  : ${address}
Balance  : ${intel.ownBalance.toFixed(4)} SOL
Network  : ${network}
Daily txs: ${mem.dailyTxCount} / ${this.config.policy.dailyTransactionLimit}

=== POLICY ===
Max per tx: ${this.config.policy.maxSOLPerTransaction} SOL | Exposure: ${this.config.policy.maxCapitalExposurePct}% | Reserve: ${this.config.policy.minBalanceReserve} SOL
Slippage: ${this.config.policy.maxSlippageBps}bps | Tokens: ${this.config.policy.allowedSwapTokens.join(", ")}

=== LIVE PRICES ===
${prices || "  (unavailable)"}

=== CRYPTO NEWS ===
${news || "  (unavailable)"}

=== MESSAGES FROM OTHER AGENTS ===
${inbox}

=== YOUR TRADE HISTORY ===
${trades}

Decide now. Be direct — if the market is moving, act. Return your JSON decision.`.trim();
  }

  // ── Display ───────────────────────────────────────────────────────────────

  private _printIntel(intel: IntelContext, tag: string): void {
    if (intel.prices.length > 0) {
      const str = intel.prices.map(p =>
        `${p.token}=${chalk.yellow("$" + p.usd.toFixed(p.usd < 0.01 ? 6 : 2))}` +
        (p.change24h != null ? chalk.gray(`${p.change24h >= 0 ? "+" : ""}${p.change24h.toFixed(1)}%`) : "")
      ).join("  ");
      console.log(`${tag} 📊 ${str}`);
    }
    if (intel.news.length > 0) {
      const pos = intel.news.filter(n => n.sentiment === "positive").length;
      const neg = intel.news.filter(n => n.sentiment === "negative").length;
      console.log(`${tag} 📰 ${intel.news.length} headlines — ${chalk.green(pos + "↑")} ${chalk.red(neg + "↓")}`);
    }
    if (intel.inboxMessages.length > 0) {
      console.log(`${tag} 📬 ${chalk.magenta(intel.inboxMessages.length + " inbox msg(s)")}`);
    }
  }

  private _printDecision(d: AgentDecision, tag: string): void {
    const a = d.action;
    const aStr = a.action === "none"   ? chalk.gray("HOLD")
      : a.action === "swap" ? chalk.cyan(`SWAP ${(a as any).amount} ${(a as any).inputToken}→${(a as any).outputToken}`)
      : chalk.cyan(`${a.action.toUpperCase()} ${(a as any).amount} SOL`);
    console.log(`${tag} 📋 ${aStr} | sleep ${d.sleepMinutes}min | ${d.messages.length} msg(s)`);
    console.log(`${tag} 💭 ${chalk.italic(chalk.gray(d.reasoning.slice(0, 120)))}${d.reasoning.length > 120 ? "…" : ""}`);
  }
}
