/**
 * policy/PolicyEngine.ts
 *
 * Pre-execution guardrails. Every proposed action passes through here
 * before the wallet signs anything. No LLM output touches the chain
 * without explicit policy approval.
 *
 * Validates:
 *   - Daily transaction limit
 *   - Per-transaction SOL cap
 *   - Capital exposure percentage
 *   - Minimum balance reserve
 *   - Address whitelist (transfers)
 *   - Token whitelist + slippage cap (swaps)
 */

import { TradeAction, TransferToolCall, SwapToolCall, PolicyProfile, AgentMemory } from "../types";

export interface PolicyResult {
  approved: boolean;
  reason:   string;
}

export class PolicyEngine {
  constructor(private profile: PolicyProfile) {}

  validate(action: TradeAction, currentBalance: number, memory: AgentMemory): PolicyResult {
    // "none" actions always pass — no chain interaction
    if (action.action === "none")  return { approved: true, reason: "No-op" };
    if (action.action === "stake") return { approved: false, reason: "Stake not yet implemented" };

    const p = this.profile;

    // ── Daily tx limit ────────────────────────────────────────────────────
    const today      = new Date().toISOString().split("T")[0];
    const resetDay   = memory.dailyTxResetAt.split("T")[0];
    const dailyCount = today === resetDay ? memory.dailyTxCount : 0;

    if (dailyCount >= p.dailyTransactionLimit) {
      return { approved: false, reason: `Daily limit of ${p.dailyTransactionLimit} txs reached (used: ${dailyCount})` };
    }

    if (action.action === "transfer") return this._transfer(action as TransferToolCall, currentBalance, p);
    if (action.action === "swap")     return this._swap(action as SwapToolCall, currentBalance, p);

    return { approved: false, reason: `Unknown action: ${(action as any).action}` };
  }

  private _transfer(tc: TransferToolCall, balance: number, p: PolicyProfile): PolicyResult {
    if (tc.amount <= 0)
      return { approved: false, reason: "Amount must be > 0" };

    if (tc.amount > p.maxSOLPerTransaction)
      return { approved: false, reason: `${tc.amount} SOL exceeds max per-tx limit (${p.maxSOLPerTransaction} SOL)` };

    if (balance - tc.amount < p.minBalanceReserve)
      return { approved: false, reason: `Post-tx balance ${(balance - tc.amount).toFixed(4)} SOL < reserve ${p.minBalanceReserve} SOL` };

    const pct = (tc.amount / balance) * 100;
    if (pct > p.maxCapitalExposurePct)
      return { approved: false, reason: `Exposure ${pct.toFixed(1)}% > max ${p.maxCapitalExposurePct}%` };

    if (p.allowedAddresses?.length && !p.allowedAddresses.includes(tc.target))
      return { approved: false, reason: `${tc.target} not in allowedAddresses whitelist` };

    return { approved: true, reason: "Transfer checks passed" };
  }

  private _swap(sc: SwapToolCall, balance: number, p: PolicyProfile): PolicyResult {
    if (sc.amount <= 0)
      return { approved: false, reason: "Swap amount must be > 0" };

    if (!p.allowedSwapTokens.includes(sc.inputToken))
      return { approved: false, reason: `Input token ${sc.inputToken} not in allowedSwapTokens` };

    if (!p.allowedSwapTokens.includes(sc.outputToken))
      return { approved: false, reason: `Output token ${sc.outputToken} not in allowedSwapTokens` };

    if (sc.inputToken === sc.outputToken)
      return { approved: false, reason: "inputToken and outputToken must differ" };

    if (sc.slippageBps > p.maxSlippageBps)
      return { approved: false, reason: `Slippage ${sc.slippageBps}bps > max ${p.maxSlippageBps}bps` };

    if (sc.inputToken === "SOL") {
      if (sc.amount > p.maxSOLPerTransaction)
        return { approved: false, reason: `${sc.amount} SOL exceeds max per-tx (${p.maxSOLPerTransaction} SOL)` };

      if (balance - sc.amount < p.minBalanceReserve)
        return { approved: false, reason: `Post-swap balance ${(balance - sc.amount).toFixed(4)} SOL < reserve ${p.minBalanceReserve} SOL` };

      const pct = (sc.amount / balance) * 100;
      if (pct > p.maxCapitalExposurePct)
        return { approved: false, reason: `Exposure ${pct.toFixed(1)}% > max ${p.maxCapitalExposurePct}%` };
    }

    return { approved: true, reason: "Swap checks passed" };
  }
}
