/**
 * engine/DryRun.ts
 *
 * Simulation mode — runs the full autonomous agent pipeline without
 * touching the Solana network or spending real SOL.
 *
 * What is real:
 *   ✅ LLM decisions (real Groq API calls)
 *   ✅ Goal evaluation
 *   ✅ Policy checks
 *   ✅ Agent-to-agent messaging
 *   ✅ Debate system
 *   ✅ Memory persistence
 *   ✅ News + price intel (real CoinGecko / CryptoPanic)
 *
 * What is simulated:
 *   🔵 Wallet balances (configurable starting amounts)
 *   🔵 Transactions (logged as "simulated", no chain interaction)
 *   🔵 Swap outputs (estimated from real price data)
 *   🔵 No vault required — ephemeral keypairs used
 *
 * Usage:
 *   npx tsx cli/index.ts demo              → runs 3 agents, 3 cycles each
 *   npx tsx cli/index.ts demo --cycles 5   → more cycles
 *   npx tsx cli/index.ts demo --speed fast → 3s between cycles instead of 30s
 */

import chalk from "chalk";
import * as fs from "fs";
import * as path from "path";
import { Keypair } from "@solana/web3.js";
import { LiteLLMRouter } from "../llm/LiteLLMRouter";
import { PolicyEngine } from "../policy/PolicyEngine";
import { MemoryManager } from "../memory/MemoryManager";
import { IntelGatherer } from "./IntelGatherer";
import { GoalSystem } from "./GoalSystem";
import { DebateModerator } from "./DebateModerator";
import { messageBus } from "./MessageBus";
import { logger } from "../logs/Logger";
import {
  AgentName, AgentConfig, TradeAction, PastAction,
  TransferToolCall, SwapToolCall,
} from "../types";
import { POLICY_PROFILES } from "../policy/profiles";

const RPC_URL      = process.env.RPC_URL      || "https://api.devnet.solana.com";
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";

const VALID_AGENTS: AgentName[] = ["quant-agent", "liquidity-agent", "degen-agent"];

const STARTING_BALANCES: Record<AgentName, number> = {
  "quant-agent":     2.5,
  "liquidity-agent": 1.8,
  "degen-agent":     3.2,
};

function getModel(name: AgentName): string {
  return ({
    "quant-agent":     process.env.QUANT_MODEL     || "llama-3.3-70b-versatile",
    "liquidity-agent": process.env.LIQUIDITY_MODEL || "mixtral-8x7b-32768",
    "degen-agent":     process.env.DEGEN_MODEL     || "llama-3.1-8b-instant",
  } as Record<AgentName, string>)[name];
}

interface SimWallet {
  address:  string;
  balance:  number;
}

// ─── Simulated price rates (SOL per token unit) ───────────────────────────────
// Updated from real prices at start of sim
let simPrices: Record<string, number> = { SOL: 1, USDC: 0.0055, USDT: 0.0055, BONK: 0.000001 };

function simulateSwapOutput(inputToken: string, outputToken: string, amount: number): number {
  const inPrice  = simPrices[inputToken]  ?? 1;
  const outPrice = simPrices[outputToken] ?? 1;
  // value in USD / output token price
  return (amount * inPrice) / outPrice * 0.998; // 0.2% simulated fee
}

// ─── Single agent simulation ──────────────────────────────────────────────────

async function runAgentCycle(
  name: AgentName,
  wallet: SimWallet,
  llm: LiteLLMRouter,
  policy: PolicyEngine,
  memory: MemoryManager,
  intel: IntelGatherer,
  goalSys: GoalSystem,
  cycleNum: number,
  totalCycles: number
): Promise<void> {
  const tag = chalk.cyan(`[${name}]`);
  console.log(`\n${tag} ${chalk.bold(`Cycle ${cycleNum}/${totalCycles}`)} ${chalk.gray("(DRY RUN)")}`);

  const mem      = memory.load(wallet.address);
  const goal     = goalSys.loadGoal(name, wallet.balance);
  const eval_    = goalSys.evaluate(goal, wallet.balance);
  const inbox    = messageBus.readInbox(name);
  messageBus.clearInbox(name);
  const intelCtx = await intel.gather(wallet.address, inbox);

  // Update sim prices from real data
  for (const p of intelCtx.prices) simPrices[p.token] = 1 / p.usd; // rough SOL-denominated price

  // Override balance with simulated balance
  intelCtx.ownBalance = wallet.balance;

  console.log(`${tag} Balance: ${chalk.yellow(wallet.balance.toFixed(4))} SOL (simulated)`);
  if (intelCtx.prices.length > 0) {
    console.log(`${tag} Prices : ${intelCtx.prices.map(p => `${p.token}=$${p.usd.toFixed(2)}`).join(" | ")}`);
  }
  console.log(`${tag} Goal   : ${eval_.progressSummary.slice(0, 80)}`);

  const goalCtx = goalSys.formatForPrompt(goal, eval_);
  const prices  = intelCtx.prices.map(p => `  ${p.token}: $${p.usd.toFixed(p.usd < 0.01 ? 8 : 4)}`).join("\n");
  const news    = intelCtx.news.slice(0, 5).map(n => `  [${n.sentiment.toUpperCase()}] ${n.title}`).join("\n");
  const inboxStr = inbox.length > 0 ? inbox.map(m => `  FROM ${m.from}: [${m.signal}]`).join("\n") : "  (none)";

  const prompt = `You are ${name}. You just woke up. This is a SIMULATION — no real money, but make realistic decisions.

${goalCtx}

=== WALLET ===
Balance: ${wallet.balance.toFixed(4)} SOL (simulated)
Daily txs: ${mem.dailyTxCount} / ${POLICY_PROFILES[name].dailyTransactionLimit}

=== POLICY ===
Max per tx: ${POLICY_PROFILES[name].maxSOLPerTransaction} SOL | Max exposure: ${POLICY_PROFILES[name].maxCapitalExposurePct}% | Reserve: ${POLICY_PROFILES[name].minBalanceReserve} SOL

=== PRICES ===
${prices || "  (unavailable)"}

=== NEWS ===
${news || "  (unavailable)"}

=== AGENT INBOX ===
${inboxStr}

=== RECENT HISTORY ===
${mem.pastActions.slice(0, 5).map(a => `  ${a.action} ${a.amount} → ${a.status}`).join("\n") || "  (none)"}

Decide now.`.trim();

  console.log(`${tag} ${chalk.gray("Thinking...")} (${getModel(name)})`);
  let decision;
  try {
    decision = await llm.getDecision(prompt);
  } catch (err) {
    console.log(`${tag} ${chalk.red("LLM error:")} ${(err as Error).message}`);
    return;
  }

  const a = decision.action;
  const actionStr = a.action === "none" ? chalk.gray("HOLD")
    : a.action === "swap" ? chalk.cyan(`SWAP ${(a as any).amount} ${(a as any).inputToken}→${(a as any).outputToken}`)
    : chalk.cyan(`${a.action.toUpperCase()} ${(a as any).amount} SOL`);
  console.log(`${tag} Decision: ${actionStr} | sleep ${decision.sleepMinutes}min`);
  console.log(`${tag} ${chalk.italic(chalk.gray(decision.reasoning.slice(0, 110)))}...`);

  // Send messages
  if (decision.messages.length > 0) {
    messageBus.sendMany(name, decision.messages);
    console.log(`${tag} Sent ${decision.messages.length} message(s): ${decision.messages.map(m => `${m.signal}→${m.to}`).join(", ")}`);
  }

  // Policy check
  const policyResult = policy.validate(a, wallet.balance, mem);
  if (!policyResult.approved) {
    console.log(`${tag} Policy: ${chalk.red("REJECTED")} — ${policyResult.reason}`);
  } else if (a.action !== "none") {
    console.log(`${tag} Policy: ${chalk.green("PASSED")}`);
    // Simulate execution
    let simTxHash = `SIM_${Date.now().toString(36).toUpperCase()}`;

    if (a.action === "swap") {
      const sc     = a as SwapToolCall;
      const output = simulateSwapOutput(sc.inputToken, sc.outputToken, sc.amount);
      if (sc.inputToken === "SOL") wallet.balance -= sc.amount;
      if (sc.outputToken === "SOL") wallet.balance += output;
      console.log(`${tag} ${chalk.green("✓ [SIMULATED] Swap")} ${sc.amount} ${sc.inputToken} → ${output.toFixed(6)} ${sc.outputToken}`);
      console.log(`${tag}   tx: ${chalk.gray(simTxHash)} ${chalk.gray("(simulated — no chain interaction)")}`);
    } else if (a.action === "transfer") {
      const tc = a as TransferToolCall;
      wallet.balance -= tc.amount;
      console.log(`${tag} ${chalk.green("✓ [SIMULATED] Transfer")} ${tc.amount} SOL → ${tc.target.slice(0, 8)}...`);
      console.log(`${tag}   tx: ${chalk.gray(simTxHash)} ${chalk.gray("(simulated)")}`);
    }

    // Record in memory
    const pastAction: PastAction = {
      timestamp:   new Date().toISOString(),
      action:      a.action as any,
      amount:      (a as any).amount ?? 0,
      inputToken:  (a as any).inputToken,
      outputToken: (a as any).outputToken,
      reason:      a.reason,
      status:      "approved",
      txHash:      simTxHash,
      policyCheck: "passed",
    };
    memory.recordAction(mem, pastAction, wallet.balance);
    goalSys.updateAfterCycle(name, wallet.balance);

    logger.info({
      agent:       name,
      event:       a.action as any,
      amount:      (a as any).amount,
      inputToken:  (a as any).inputToken,
      outputToken: (a as any).outputToken,
      status:      "approved",
      txHash:      simTxHash,
      policyCheck: "passed",
      reason:      `[DRY RUN] ${a.reason}`,
    });
  }

  console.log(`${tag} New balance: ${chalk.yellow(wallet.balance.toFixed(4))} SOL`);
}

// ─── Main demo runner ─────────────────────────────────────────────────────────

export async function runDemo(options: { cycles: number; speedMs: number }): Promise<void> {
  console.log(chalk.bold.cyan(`
╔══════════════════════════════════════════════════════╗
║          SAEL-lite  —  DRY RUN DEMO MODE             ║
║  No real transactions. LLM decisions are REAL.       ║
╚══════════════════════════════════════════════════════╝
`));

  if (!GROQ_API_KEY) {
    console.error(chalk.red("GROQ_API_KEY not set. Add it to your .env file."));
    process.exit(1);
  }

  // Initialise per-agent components
  const wallets:   Record<AgentName, SimWallet>   = {} as any;
  const llms:      Record<AgentName, LiteLLMRouter> = {} as any;
  const policies:  Record<AgentName, PolicyEngine>  = {} as any;
  const memories:  Record<AgentName, MemoryManager> = {} as any;
  const goalSys  = new GoalSystem();
  const intel    = new IntelGatherer(RPC_URL);

  for (const name of VALID_AGENTS) {
    // Generate ephemeral address for display (no vault)
    const ephemeral = Keypair.generate();
    wallets[name]  = { address: ephemeral.publicKey.toBase58(), balance: STARTING_BALANCES[name] };
    llms[name]     = new LiteLLMRouter(name, getModel(name), "", GROQ_API_KEY);
    policies[name] = new PolicyEngine(POLICY_PROFILES[name]);
    memories[name] = new MemoryManager(name);

    console.log(`  ${chalk.cyan(name)} → ${chalk.gray(wallets[name].address)} | ${STARTING_BALANCES[name]} SOL (simulated)`);
  }

  console.log(chalk.gray(`\n  Cycles: ${options.cycles} | Pause between: ${options.speedMs / 1000}s\n`));
  console.log(chalk.gray("─".repeat(60)));

  // Run cycles — agents take turns (simulates parallel execution in readable order)
  for (let cycle = 1; cycle <= options.cycles; cycle++) {
    console.log(chalk.bold.white(`\n${"═".repeat(60)}`));
    console.log(chalk.bold.white(`  CYCLE ${cycle} / ${options.cycles}`));
    console.log(chalk.bold.white(`${"═".repeat(60)}`));

    for (const name of VALID_AGENTS) {
      await runAgentCycle(
        name,
        wallets[name],
        llms[name],
        policies[name],
        memories[name],
        intel,
        goalSys,
        cycle,
        options.cycles
      );

      if (options.speedMs > 0) {
        await new Promise(r => setTimeout(r, options.speedMs));
      }
    }

    // Inter-cycle pause
    if (cycle < options.cycles) {
      console.log(chalk.gray(`\n  ⏳ Next cycle in ${options.speedMs / 1000}s...\n`));
      await new Promise(r => setTimeout(r, options.speedMs));
    }
  }

  // Final summary
  console.log(chalk.bold.cyan(`\n${"═".repeat(60)}`));
  console.log(chalk.bold.cyan("  DEMO COMPLETE — Final Balances"));
  console.log(chalk.bold.cyan(`${"═".repeat(60)}`));
  for (const name of VALID_AGENTS) {
    const start  = STARTING_BALANCES[name];
    const end    = wallets[name].balance;
    const delta  = end - start;
    const pct    = ((delta / start) * 100).toFixed(1);
    const color  = delta >= 0 ? chalk.green : chalk.red;
    console.log(`  ${chalk.cyan(name)}: ${end.toFixed(4)} SOL  ${color(`(${delta >= 0 ? "+" : ""}${delta.toFixed(4)} SOL, ${pct}%)`)}`);
  }
  console.log();
}
