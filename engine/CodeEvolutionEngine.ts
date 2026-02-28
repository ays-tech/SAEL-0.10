/**
 * engine/CodeEvolutionEngine.ts
 *
 * Thin apply-and-record layer.
 * The actual intelligence is in AgentHealer — it figures out what to change.
 * This module just stores the record of what changed and provides history.
 */

import * as fs   from "fs";
import * as path from "path";
import { AgentName } from "../types";
import { HealRecord, AgentHealer } from "./AgentHealer";

export { HealRecord as EvolutionRecord } from "./AgentHealer";

const HEALS_DIR = path.resolve(__dirname, "../memory/heals");

export class CodeEvolutionEngine {
  static loadHistory(agent: AgentName, limit = 10): HealRecord[] {
    return AgentHealer.loadHistory(agent, limit);
  }

  static async triggerManual(
    agent:   AgentName,
    target:  string,
    problem: string
  ): Promise<HealRecord> {
    const healer  = new AgentHealer(agent);
    const context = `Manual trigger via UI. Target: ${target}. Problem: ${problem}`;
    return healer.heal(problem, context);
  }
}
