/**
 * engine/AgentRegistry.ts
 *
 * Lifecycle manager for all AutonomousAgent instances.
 * Receives live state callbacks from agents and persists to disk
 * so the dashboard always shows accurate data.
 */

import * as fs from "fs";
import * as path from "path";
import chalk from "chalk";
import { AutonomousAgent, agentPool, setRegistryCallback } from "./AutonomousAgent";
import { AgentWallet } from "../wallet/AgentWallet";
import { AgentName, AgentRecord, AgentConfig, ExecutionResult, Network } from "../types";
import { POLICY_PROFILES } from "../policy/profiles";

const REGISTRY_PATH = path.resolve(__dirname, "../memory/registry.json");

function getNetwork(): Network {
  return (process.env.NETWORK as Network) === "mainnet" ? "mainnet" : "devnet";
}

function getRpcUrl(): string {
  return process.env.RPC_URL ||
    (getNetwork() === "mainnet" ? "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com");
}

function getPassword(name: AgentName): string {
  return ({
    "quant-agent":     process.env.QUANT_AGENT_PASSWORD     || "change-me-quant",
    "liquidity-agent": process.env.LIQUIDITY_AGENT_PASSWORD || "change-me-liquidity",
    "degen-agent":     process.env.DEGEN_AGENT_PASSWORD     || "change-me-degen",
  } as Record<AgentName, string>)[name];
}

function getModel(name: AgentName): string {
  return ({
    "quant-agent":     process.env.QUANT_MODEL     || "llama-3.3-70b-versatile",
    "liquidity-agent": process.env.LIQUIDITY_MODEL || "mixtral-8x7b-32768",
    "degen-agent":     process.env.DEGEN_MODEL     || "llama-3.1-8b-instant",
  } as Record<AgentName, string>)[name];
}

function getDefaultSleep(name: AgentName): number {
  // For live demos, default is shorter — LLM adjusts dynamically
  return ({
    "quant-agent":     parseInt(process.env.QUANT_SLEEP_MIN     || "5"),
    "liquidity-agent": parseInt(process.env.LIQUIDITY_SLEEP_MIN || "5"),
    "degen-agent":     parseInt(process.env.DEGEN_SLEEP_MIN     || "3"),
  } as Record<AgentName, number>)[name];
}

export class AgentRegistry {
  private agents:  Map<AgentName, AutonomousAgent> = new Map();
  private records: Map<AgentName, AgentRecord>     = new Map();

  constructor() {
    this._loadFromDisk();
    // Register ourselves as the state callback receiver
    setRegistryCallback((name, patch) => {
      const record = this.records.get(name as AgentName);
      if (!record) return;
      if (patch.status)     record.status     = patch.status as any;
      if (patch.nextRunAt !== undefined) record.nextRunAt = patch.nextRunAt ?? null;
      if (patch.runCount  !== undefined) record.runCount  = patch.runCount;
      if (patch.errorCount !== undefined) record.errorCount = patch.errorCount;
      if (patch.lastResult) {
        record.lastResult = patch.lastResult;
        record.lastRunAt  = new Date().toISOString();
      }
      this._saveToDisk();
    });
  }

  // ── Register ──────────────────────────────────────────────────────────────

  register(name: AgentName): void {
    if (this.agents.has(name)) return;

    const config: AgentConfig = {
      name,
      model:               getModel(name),
      password:            getPassword(name),
      policy:              POLICY_PROFILES[name],
      defaultSleepMinutes: getDefaultSleep(name),
      network:             getNetwork(),
      canEvolve:           process.env.AGENT_EVOLUTION !== "false",
    };

    const agent = new AutonomousAgent(config);
    this.agents.set(name, agent);

    if (!this.records.has(name)) {
      this.records.set(name, {
        name,
        status:     "idle",
        spawnedAt:  new Date().toISOString(),
        lastRunAt:  null,
        nextRunAt:  null,
        lastResult: null,
        runCount:   0,
        errorCount: 0,
      });
    }

    const networkLabel = getNetwork() === "mainnet" ? chalk.red("MAINNET") : chalk.cyan("devnet");
    console.log(chalk.green(`  [Registry] ${chalk.bold(name)} — ${getModel(name)} | ${networkLabel} | sleep ${getDefaultSleep(name)}min`));
    this._saveToDisk();
  }

  startAgent(name: AgentName): void {
    const agent  = this.agents.get(name);
    const record = this.records.get(name);
    if (!agent || !record) throw new Error(`${name} not registered`);
    record.status = "running";
    this._saveToDisk();
    agent.start();
  }

  stopAgent(name: AgentName): void {
    this.agents.get(name)?.stop();
    const record = this.records.get(name);
    if (record) { record.status = "stopped"; this._saveToDisk(); }
  }

  startAll(): void { for (const name of this.agents.keys()) this.startAgent(name); }
  stopAll():  void { for (const name of this.agents.keys()) this.stopAgent(name);  }

  // ── Queries ───────────────────────────────────────────────────────────────

  getRecord(name: AgentName):  AgentRecord | undefined { return this.records.get(name); }
  getAllRecords(): AgentRecord[]                        { return Array.from(this.records.values()); }
  isRunning(name: AgentName):  boolean                 { return this.agents.get(name)?.isRunning() ?? false; }
  hasAgent(name: AgentName):   boolean                 { return this.agents.has(name); }

  async getBalance(name: AgentName): Promise<number | null> {
    try {
      const wallet = new AgentWallet(name, getPassword(name), getRpcUrl(), getNetwork());
      if (!wallet.vaultExists()) return null;
      await wallet.load();
      return await wallet.getBalance();
    } catch { return null; }
  }

  // ── Persistence ───────────────────────────────────────────────────────────

  private _saveToDisk(): void {
    try {
      const dir = path.dirname(REGISTRY_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(REGISTRY_PATH, JSON.stringify(Object.fromEntries(this.records), null, 2), "utf8");
    } catch { /* non-fatal */ }
  }

  private _loadFromDisk(): void {
    try {
      if (!fs.existsSync(REGISTRY_PATH)) return;
      const data = JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
      for (const [name, record] of Object.entries(data)) {
        const r = record as AgentRecord;
        if (r.status === "running") r.status = "idle"; // reset crashed states
        this.records.set(name as AgentName, r);
      }
    } catch { /* fresh start */ }
  }
}
