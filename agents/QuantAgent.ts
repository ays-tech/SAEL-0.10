import { AutonomousAgent } from "../engine/AutonomousAgent";
import { POLICY_PROFILES } from "../policy/profiles";
import { AgentConfig } from "../types";
import * as dotenv from "dotenv"; dotenv.config();

export function createQuantAgent(): AutonomousAgent {
  const config: AgentConfig = {
    name: "quant-agent",
    model: process.env.QUANT_MODEL || "llama-3.3-70b-versatile",
    password: process.env.QUANT_AGENT_PASSWORD || "change-me-quant",
    policy: POLICY_PROFILES["quant-agent"],
    defaultSleepMinutes: 15,
    network: (process.env.NETWORK as any) === "mainnet" ? "mainnet" : "devnet",
    canEvolve: true,
  };
  return new AutonomousAgent(config);
}
