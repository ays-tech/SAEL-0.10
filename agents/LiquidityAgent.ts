import { AutonomousAgent } from "../engine/AutonomousAgent";
import { POLICY_PROFILES } from "../policy/profiles";
import { AgentConfig } from "../types";
import * as dotenv from "dotenv"; dotenv.config();

export function createLiquidityAgent(): AutonomousAgent {
  const config: AgentConfig = {
    name: "liquidity-agent",
    model: process.env.LIQUIDITY_MODEL || "mixtral-8x7b-32768",
    password: process.env.LIQUIDITY_AGENT_PASSWORD || "change-me-liquidity",
    policy: POLICY_PROFILES["liquidity-agent"],
    defaultSleepMinutes: 5,
    network: (process.env.NETWORK as any) === "mainnet" ? "mainnet" : "devnet",
    canEvolve: true,
  };
  return new AutonomousAgent(config);
}
