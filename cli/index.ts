#!/usr/bin/env node
import * as dotenv from "dotenv";
import * as path from "path";
// Resolve .env from project root regardless of working directory.
// This matters on Windows where npm scripts may set cwd differently.
dotenv.config({ path: path.resolve(__dirname, "../.env") });

import { Command } from "commander";
import chalk from "chalk";

import { AgentWallet, AirdropRateLimitError } from "../wallet/AgentWallet";
import { MemoryManager } from "../memory/MemoryManager";
import { AgentRegistry } from "../engine/AgentRegistry";
import { IntelGatherer } from "../engine/IntelGatherer";
import { messageBus } from "../engine/MessageBus";
import { GoalSystem } from "../engine/GoalSystem";
import { runDemo } from "../engine/DryRun";
import { startDashboard } from "../dashboard/server";
import { CodeEvolutionEngine } from "../engine/CodeEvolutionEngine";
import { SelfDiagnostic } from "../engine/SelfDiagnostic";
import { EvolutionTarget } from "../types";
import { AgentName, SignalType } from "../types";

const goalSystem = new GoalSystem();
const VALID_AGENTS: AgentName[] = ["quant-agent", "liquidity-agent", "degen-agent"];
const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";

function getPassword(name: AgentName): string {
  return ({
    "quant-agent":     process.env.QUANT_AGENT_PASSWORD     || "change-me-quant",
    "liquidity-agent": process.env.LIQUIDITY_AGENT_PASSWORD || "change-me-liquidity",
    "degen-agent":     process.env.DEGEN_AGENT_PASSWORD     || "change-me-degen",
  } as Record<AgentName, string>)[name];
}

const program = new Command();
program.name("sael").description(chalk.cyan("SAEL-lite") + " — Autonomous Solana Agent Framework").version("1.0.0");

// ─── spawn ────────────────────────────────────────────────────────────────────
program
  .command("spawn [agent]")
  .description("Create wallet + vault for an agent")
  .option("--all", "Spawn all agents")
  .action(async (agent: string | undefined, opts: { all?: boolean }) => {
    const targets = opts.all || !agent ? VALID_AGENTS : [agent as AgentName];
    console.log(chalk.bold("\n🚀 SAEL-lite — Spawning Agents\n"));

    for (const name of targets) {
      const wallet = new AgentWallet(name, getPassword(name), RPC_URL);
      if (wallet.vaultExists()) { console.log(chalk.yellow(`⚠  ${name}: vault exists, skipping`)); continue; }
      process.stdout.write(`  ${chalk.cyan(name)}... `);
      const addr = await wallet.initialize();
      console.log(chalk.green("✓") + `  ${addr}`);
    }
    console.log(chalk.bold("\n✅ Done. Run 'sael airdrop --all' to fund on devnet.\n"));
  });

// ─── airdrop ──────────────────────────────────────────────────────────────────
program
  .command("airdrop [agent]")
  .description("Request devnet SOL airdrop")
  .option("--all", "Airdrop all agents")
  .option("--amount <sol>", "SOL amount", "2")
  .action(async (agent: string | undefined, opts: { all?: boolean; amount: string }) => {
    const targets = opts.all || !agent ? VALID_AGENTS : [agent as AgentName];
    const amount  = parseFloat(opts.amount);
    console.log(chalk.bold(`\n💧 Devnet Airdrop (${amount} SOL each)\n`));
    const rateLimited: Array<{ name: AgentName; address: string }> = [];

    for (const name of targets) {
      const wallet = new AgentWallet(name, getPassword(name), RPC_URL);
      if (!wallet.vaultExists()) { console.log(chalk.red(`  ${name}: not spawned`)); continue; }
      const address = await wallet.load();
      process.stdout.write(`  ${chalk.cyan(name)} ${chalk.gray(address.slice(0,8)+"...")}  `);
      try {
        const sig = await wallet.requestAirdrop(amount);
        const bal = await wallet.getBalance();
        console.log(chalk.green("✓") + ` ${bal.toFixed(4)} SOL  ${chalk.gray(sig.slice(0,16)+"...")}`);
      } catch (err: any) {
        if (err?.name === "AirdropRateLimitError") {
          console.log(chalk.yellow("⚠  Rate limited")); rateLimited.push({ name, address });
        } else { console.log(chalk.red("✗  " + (err?.message ?? err))); }
      }
      if (targets.indexOf(name) < targets.length - 1) await new Promise(r => setTimeout(r, 3000));
    }

    if (rateLimited.length > 0) {
      console.log(chalk.bold("\n─── Manual Funding Required ─────────────────────────"));
      for (const { name, address } of rateLimited) console.log(`  ${chalk.cyan(name)}: ${chalk.white.bold(address)}`);
      console.log("\n  Faucets: https://faucet.solana.com  |  https://solfaucet.com");
      console.log("─".repeat(52));
    }
  });

// ─── start ────────────────────────────────────────────────────────────────────
program
  .command("start [agent]")
  .description("Start autonomous agent(s) — they run forever until stopped")
  .option("--all", "Start all agents")
  .action(async (agent: string | undefined, opts: { all?: boolean }) => {
    const targets = opts.all || !agent ? VALID_AGENTS : [agent as AgentName];
    console.log(chalk.bold(`\n🤖 SAEL-lite — Starting Autonomous Agents\n`));

    const registry = new AgentRegistry();
    for (const name of targets) {
      const wallet = new AgentWallet(name, getPassword(name), RPC_URL);
      if (!wallet.vaultExists()) {
        console.log(chalk.red(`  ${name}: not spawned. Run 'sael spawn ${name}' first.`));
        continue;
      }
      registry.register(name);
      registry.startAgent(name);
    }

    console.log(chalk.green(`\n✅ ${targets.length} agent(s) running autonomously.`));
    console.log(chalk.gray("   Each agent gathers intel, decides, acts, and sleeps on its own schedule."));
    console.log(chalk.gray("   Press Ctrl+C to stop all agents.\n"));

    process.on("SIGINT", () => {
      console.log(chalk.yellow("\nStopping all agents..."));
      registry.stopAll();
      process.exit(0);
    });

    // Keep process alive
    await new Promise(() => {});
  });

// ─── stop ─────────────────────────────────────────────────────────────────────
program
  .command("stop [agent]")
  .description("Stop agent(s)")
  .option("--all", "Stop all")
  .action(async (agent: string | undefined, opts: { all?: boolean }) => {
    const targets = opts.all || !agent ? VALID_AGENTS : [agent as AgentName];
    const registry = new AgentRegistry();
    for (const name of targets) {
      registry.register(name);
      registry.stopAgent(name);
      console.log(chalk.gray(`  Stopped ${name}`));
    }
  });

// ─── status ───────────────────────────────────────────────────────────────────
program
  .command("status")
  .description("Show live status for all agents")
  .action(async () => {
    console.log(chalk.bold("\n📊 SAEL-lite — Agent Status\n"));
    const registry = new AgentRegistry();

    for (const name of VALID_AGENTS) {
      const wallet = new AgentWallet(name, getPassword(name), RPC_URL);
      const mem    = new MemoryManager(name);

      if (!wallet.vaultExists()) {
        console.log(`  ${chalk.cyan(name)}: ${chalk.red("not spawned")}\n`); continue;
      }

      const address = await wallet.load();
      const balance = await wallet.getBalance();
      const memory  = mem.load(address);
      const record  = registry.getRecord(name);
      const inbox   = messageBus.inboxCount(name);

      const statusColor = (s?: string) =>
        s === "running" ? chalk.green(s ?? "idle") :
        s === "sleeping" ? chalk.blue(s) :
        s === "error"   ? chalk.red(s) :
        chalk.gray(s ?? "idle");

      console.log(`  ${chalk.cyan.bold(name)}`);
      console.log(`    Address : ${chalk.gray(address)}`);
      console.log(`    Balance : ${chalk.bold(balance.toFixed(4))} SOL`);
      console.log(`    Status  : ${statusColor(record?.status)}`);
      console.log(`    Inbox   : ${inbox > 0 ? chalk.magenta(inbox + " unread") : chalk.gray("empty")}`);
      console.log(`    Runs    : ${record?.runCount ?? 0}  |  Errors: ${record?.errorCount ?? 0}`);
      if (record?.nextRunAt) console.log(`    Next    : ${new Date(record.nextRunAt).toLocaleTimeString()}`);
      if (memory.pastActions.length > 0) {
        const last = memory.pastActions[0];
        const icon = last.status === "approved" ? chalk.green("✓") : last.status === "skipped" ? chalk.gray("–") : chalk.red("✗");
        console.log(`    Last act: ${icon} ${last.action} ${last.amount ?? ""} — ${chalk.italic(last.reason?.slice(0, 60))}`);
      }
      console.log();
    }
  });

// ─── intel ────────────────────────────────────────────────────────────────────
program
  .command("intel")
  .description("Show live prices and latest crypto news (what agents see)")
  .action(async () => {
    console.log(chalk.bold("\n🔭 SAEL-lite — Live Intel\n"));
    const gatherer = new IntelGatherer(RPC_URL);
    const intel    = await gatherer.gather("11111111111111111111111111111111", []);

    console.log(chalk.bold("Prices:"));
    for (const p of intel.prices) {
      console.log(`  ${p.token.padEnd(6)} $${p.usd.toFixed(p.usd < 0.01 ? 8 : 4)}`);
    }

    console.log(chalk.bold("\nNews:"));
    for (const n of intel.news) {
      const icon = n.sentiment === "positive" ? chalk.green("↑") : n.sentiment === "negative" ? chalk.red("↓") : chalk.gray("–");
      console.log(`  ${icon} ${n.title}`);
    }
    console.log();
  });

// ─── message ──────────────────────────────────────────────────────────────────
program
  .command("message <to> <signal>")
  .description("Manually send a message to an agent. E.g: sael message quant-agent ALERT")
  .option("--data <json>", "JSON payload", "{}")
  .action((to: string, signal: string, opts: { data: string }) => {
    let data: Record<string, unknown> = {};
    try { data = JSON.parse(opts.data); } catch { console.error(chalk.red("Invalid --data JSON")); process.exit(1); }

    messageBus.send("quant-agent", {
      to:     to as AgentName | "broadcast",
      signal: signal as SignalType,
      data:   { ...data, source: "cli-manual" },
    });
    console.log(chalk.green(`✓ Message sent → ${to}: ${signal}`));
  });

// ─── demo ─────────────────────────────────────────────────────────────────────
program
  .command("demo")
  .description("Run full simulation — real LLM decisions, no real transactions")
  .option("--cycles <n>",   "Number of cycles per agent", "3")
  .option("--speed <mode>", "Pause: fast (3s) | normal (15s) | slow (30s)", "normal")
  .action(async (opts: { cycles: string; speed: string }) => {
    const cycles  = parseInt(opts.cycles);
    const speedMs = opts.speed === "fast" ? 3000 : opts.speed === "slow" ? 30000 : 15000;
    await runDemo({ cycles, speedMs });
  });

// ─── goals ────────────────────────────────────────────────────────────────────
program
  .command("goals")
  .description("Show goal progress for all agents")
  .action(async () => {
    console.log(chalk.bold("\n🎯 SAEL-lite — Agent Goals\n"));
    for (const name of VALID_AGENTS) {
      const wallet = new AgentWallet(name, getPassword(name), RPC_URL);
      if (!wallet.vaultExists()) { console.log(`  ${chalk.cyan(name)}: ${chalk.red("not spawned")}\n`); continue; }
      const address = await wallet.load();
      const balance = await wallet.getBalance();
      const goal    = goalSystem.loadGoal(name, balance);
      const eval_   = goalSystem.evaluate(goal, balance);
      const p       = goal.progress;
      const gainStr = p.pctGain >= 0 ? chalk.green(`+${p.pctGain.toFixed(1)}%`) : chalk.red(`${p.pctGain.toFixed(1)}%`);

      console.log(`  ${chalk.cyan.bold(name)}`);
      console.log(`    Mission   : ${goal.objective.slice(0, 80)}...`);
      console.log(`    Balance   : ${balance.toFixed(4)} SOL  (${gainStr} from start)`);
      console.log(`    Drawdown  : ${p.drawdownFromPeak.toFixed(1)}% from peak  (limit: ${goal.maxDrawdownPct}%)`);
      console.log(`    Cycles    : ${p.cyclesRun}`);
      console.log(`    Status    : ${eval_.goalMet ? chalk.green("🎯 ACHIEVED") : eval_.shouldAbort ? chalk.red("⚠ ABORT RISK") : chalk.cyan("active")}`);
      if (eval_.suggestedAdjustment) console.log(`    Hint      : ${chalk.yellow(eval_.suggestedAdjustment)}`);
      console.log();
    }
  });

// ─── dashboard ────────────────────────────────────────────────────────────────
program
  .command("dashboard")
  .description("Launch the live control room UI — spawn/start/stop/evolve agents from the browser")
  .option("--port <n>", "Port to serve on (default: 4242)", "4242")
  .addHelpText("after", `
  Opens http://localhost:<port> in your browser.
  Everything — spawning wallets, airdrops, starting agents, injecting messages,
  triggering evolution — is controlled from the UI. No extra CLI flags needed.

  Example:
    npx tsx cli/index.ts dashboard
    npx tsx cli/index.ts dashboard --port 8080
  `)
  .action(async (opts: { port: string }) => {
    process.env.DASHBOARD_PORT = opts.port;
    startDashboard();
    process.on("SIGINT", () => { console.log("\nShutting down..."); process.exit(0); });
    await new Promise(() => {}); // keep process alive
  });

// ─── evolve ───────────────────────────────────────────────────────────────────
program
  .command("evolve <agent> <target>")
  .description("Manually trigger code evolution for an agent")
  .option("--problem <text>", "Describe the problem to solve", "Manual evolution triggered by operator")
  .addHelpText("after", `
  Targets:
    strategy_hints    Agent personality, hints, default sleep
    news_sources      RSS feed URLs in IntelGatherer
    policy_profile    Risk numbers for this agent
    system_prompt     LLM decision instructions

  Examples:
    sael evolve quant-agent strategy_hints --problem "Agent never trades USDC pairs"
    sael evolve degen-agent policy_profile --problem "Slippage too low for volatile tokens"
    sael evolve liquidity-agent news_sources --problem "News feeds returning empty"
  `)
  .action(async (agentArg: string, targetArg: string, opts: { problem: string }) => {
    const agent  = agentArg  as AgentName;
    const target = targetArg as EvolutionTarget;

    if (!VALID_AGENTS.includes(agent)) {
      console.error(chalk.red(`Unknown agent: ${agent}. Valid: ${VALID_AGENTS.join(", ")}`));
      process.exit(1);
    }

    const validTargets: EvolutionTarget[] = ["strategy_hints", "news_sources", "policy_profile", "system_prompt"];
    if (!validTargets.includes(target)) {
      console.error(chalk.red(`Unknown target: ${target}. Valid: ${validTargets.join(", ")}`));
      process.exit(1);
    }

    if (!process.env.GROQ_API_KEY) {
      console.error(chalk.red("GROQ_API_KEY not set"));
      process.exit(1);
    }

    console.log(chalk.magenta(`\n🧬 Triggering manual evolution`));
    console.log(chalk.magenta(`   Agent  : ${agent}`));
    console.log(chalk.magenta(`   Target : ${target}`));
    console.log(chalk.magenta(`   Problem: ${opts.problem}\n`));

    const record = await CodeEvolutionEngine.triggerManual(agent, target, opts.problem);
    if (record.resolved) {
      console.log(chalk.green(`\n✅ Evolution applied successfully!`));
      console.log(chalk.green(`   Summary: ${(record.strategy ?? record.userMessage ?? "done").slice(0, 120)}`));
    } else {
      console.log(chalk.red(`\n❌ Evolution failed: ${record.error}`));
      process.exit(1);
    }
  });

// ─── evolutions ───────────────────────────────────────────────────────────────
program
  .command("evolutions [agent]")
  .description("Show self-modification history for agents")
  .action(async (agentArg?: string) => {
    const agents = agentArg ? [agentArg as AgentName] : VALID_AGENTS;
    console.log(chalk.bold("\n🧬 Evolution History\n"));

    for (const name of agents) {
      const history = CodeEvolutionEngine.loadHistory(name, 5);
      const diag    = new SelfDiagnostic(name);
      const state   = diag.getState();

      console.log(chalk.cyan.bold(`  ${name}`));
      console.log(chalk.gray(`    Diagnostics: routeErrors=${state.routeErrors} | policyRejects=${JSON.stringify(state.policyRejects)} | newsFailures=${state.newsFailures} | noActionStreak=${state.noActionStreak}`));

      if (history.length === 0) {
        console.log(chalk.gray("    No evolutions yet\n"));
        continue;
      }

      for (const r of history) {
        const icon   = r.resolved ? chalk.green("✅") : chalk.red("❌");
        const date   = new Date(r.healedAt).toLocaleString();
        const target = chalk.cyan((r.filesChanged || []).join(", ") || "no files");
        console.log(`    ${icon} [${date}] ${target}`);
        console.log(chalk.gray(`       ${(r.strategy || r.userMessage || r.error || "").slice(0, 100)}`));
      }
      console.log();
    }
  });

program.parse(process.argv);

