import { PolicyProfile, AgentName } from "../types";

export const POLICY_PROFILES: Record<AgentName, PolicyProfile> = {
  "quant-agent": {
    // Conservative — small sizes, tight slippage
    maxCapitalExposurePct: 10,
    maxSOLPerTransaction:  0.2,
    dailyTransactionLimit: 5,
    minBalanceReserve:     0.1,
    maxSlippageBps:        50,          // 0.5% max slippage
    allowedSwapTokens:     ["SOL", "USDC", "USDT"],
  },

  "liquidity-agent": {
    // Medium — larger sizes, moderate slippage for liquidity ops
    maxCapitalExposurePct: 20,
    maxSOLPerTransaction:  0.4,
    dailyTransactionLimit: 10,
    minBalanceReserve:     0.05,
    maxSlippageBps:        100,         // 1% max slippage
    allowedSwapTokens:     ["SOL", "USDC", "USDT"],
  },

  "degen-agent": {
    // High risk — bigger swings, higher slippage, includes BONK
    maxCapitalExposurePct: 50,
    maxSOLPerTransaction:  0.7,
    dailyTransactionLimit: 3,
    minBalanceReserve:     0.05,
    maxSlippageBps:        300,         // 3% max slippage — it's degen
    allowedSwapTokens:     ["SOL", "USDC", "USDT", "BONK"],
  },
};
