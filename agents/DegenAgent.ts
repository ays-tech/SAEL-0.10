import { AutonomousAgent } from "../engine/AutonomousAgent";
import { POLICY_PROFILES } from "../policy/profiles";
import { AgentConfig } from "../types";
import * as dotenv from "dotenv"; dotenv.config();

export function createDegenAgent(): AutonomousAgent {
  const config: AgentConfig = {
    name: "degen-agent",
    model: process.env.DEGEN_MODEL || "llama-3.1-8b-instant",
    password: process.env.DEGEN_AGENT_PASSWORD || "change-me-degen",
    policy: POLICY_PROFILES["degen-agent"],
    defaultSleepMinutes: 5,
    network: (process.env.NETWORK as any) === "mainnet" ? "mainnet" : "devnet",
    canEvolve: true,
  };
  return new AutonomousAgent(config);
}
