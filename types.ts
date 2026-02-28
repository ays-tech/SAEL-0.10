// ─── SAEL-lite types ──────────────────────────────────────────────────────────

export type AgentName = "quant-agent" | "liquidity-agent" | "degen-agent";
export type ActionType = "transfer" | "swap" | "stake" | "none";
export type Network = "devnet" | "mainnet";

// ─── Token registry ───────────────────────────────────────────────────────────

export const DEVNET_TOKENS = {
  SOL:  "So11111111111111111111111111111111111111112",
  USDC: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  USDT: "EJwZgeZrdC8TXTQbQBoL6bfuAnFUUy1PVCMB4DYPzVaS",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
} as const;

export const MAINNET_TOKENS = {
  SOL:  "So11111111111111111111111111111111111111112",
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
} as const;

export type TokenSymbol = keyof typeof DEVNET_TOKENS;

/** Get the right mint addresses for the current network */
export function getTokens(network: Network) {
  return network === "mainnet" ? MAINNET_TOKENS : DEVNET_TOKENS;
}

/** Solana Explorer base URL for the current network */
export function explorerUrl(signature: string, network: Network): string {
  const cluster = network === "mainnet" ? "" : "?cluster=devnet";
  return `https://solscan.io/tx/${signature}${network === "devnet" ? "?cluster=devnet" : ""}`;
}

// ─── Agent-to-agent messaging ─────────────────────────────────────────────────

export type SignalType =
  | "BULLISH" | "BEARISH" | "ALERT" | "NEWS"
  | "PRICE_DATA" | "OPPORTUNITY" | "RISK_WARNING"
  | "STATUS" | "WAKE" | "SLEEP";

export interface AgentMessage {
  id:      string;
  from:    AgentName;
  to:      AgentName | "broadcast";
  signal:  SignalType;
  data:    Record<string, unknown>;
  sentAt:  string;
  read:    boolean;
}

// ─── LLM decision schema ──────────────────────────────────────────────────────

export interface TransferToolCall {
  action:  "transfer";
  amount:  number;
  target:  string;
  reason:  string;
}

export interface SwapToolCall {
  action:      "swap";
  inputToken:  TokenSymbol;
  outputToken: TokenSymbol;
  amount:      number;
  slippageBps: number;
  reason:      string;
}

export interface StakeToolCall {
  action: "stake";
  amount: number;
  reason: string;
}

export interface NoActionCall {
  action: "none";
  reason: string;
}

export type TradeAction = TransferToolCall | SwapToolCall | StakeToolCall | NoActionCall;

export interface OutboundMessage {
  to:     AgentName | "broadcast";
  signal: SignalType;
  data:   Record<string, unknown>;
}

export interface AgentDecision {
  action:       TradeAction;
  sleepMinutes: number;
  messages:     OutboundMessage[];
  reasoning:    string;
}

// ─── Intel context ────────────────────────────────────────────────────────────

export interface PriceSnapshot {
  token:     TokenSymbol;
  usd:       number;
  change24h?: number;
  fetchedAt: string;
}

export interface NewsItem {
  title:       string;
  summary:     string;
  url:         string;
  publishedAt: string;
  sentiment:   "positive" | "negative" | "neutral";
}

export interface IntelContext {
  prices:        PriceSnapshot[];
  news:          NewsItem[];
  ownBalance:    number;
  inboxMessages: AgentMessage[];
}

// ─── Policy ───────────────────────────────────────────────────────────────────

export interface PolicyProfile {
  maxCapitalExposurePct:  number;
  maxSOLPerTransaction:   number;
  dailyTransactionLimit:  number;
  minBalanceReserve:      number;
  allowedAddresses?:      string[];
  maxSlippageBps:         number;
  allowedSwapTokens:      string[];
}

// ─── Agent config & memory ────────────────────────────────────────────────────

export interface AgentConfig {
  name:                AgentName;
  model:               string;
  password:            string;
  policy:              PolicyProfile;
  defaultSleepMinutes: number;
  network:             Network;
  canEvolve:           boolean;   // whether this agent can self-modify code
}

export interface AgentMemory {
  agentName:          AgentName;
  walletAddress:      string;
  lastBalance:        number;
  dailyTxCount:       number;
  dailyTxResetAt:     string;
  pastActions:        PastAction[];
  strategyState:      Record<string, unknown>;
  riskState:          Record<string, unknown>;
  lastSleepMinutes:   number;
}

export interface PastAction {
  timestamp:    string;
  action:       ActionType;
  amount:       number;
  target?:      string;
  inputToken?:  string;
  outputToken?: string;
  outputAmount?: number;
  slippageBps?: number;
  reason:       string;
  status:       "approved" | "rejected" | "failed" | "skipped";
  txHash?:      string;
  explorerUrl?: string;
  policyCheck:  "passed" | "failed" | "skipped";
  policyReason?: string;
}

// ─── Execution result ─────────────────────────────────────────────────────────

export interface ExecutionResult {
  success:       boolean;
  txHash?:       string;
  explorerUrl?:  string;
  error?:        string;
  policyCheck:   "passed" | "failed" | "skipped";
  policyReason?: string;
  sleepMinutes:  number;
}

// ─── Logging ──────────────────────────────────────────────────────────────────

export interface LogEntry {
  timestamp:    string;
  agent:        AgentName;
  event:        ActionType | "wake" | "sleep" | "message_sent" | "message_received" | "error" | "policy_reject";
  amount?:      number;
  inputToken?:  string;
  outputToken?: string;
  outputAmount?: number;
  status:       "approved" | "rejected" | "failed" | "skipped" | "sent" | "received";
  txHash?:      string;
  explorerUrl?: string;
  policyCheck?: "passed" | "failed" | "skipped";
  reason?:      string;
  sleepMinutes?: number;
  error?:       string;
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export type AgentStatus = "idle" | "running" | "sleeping" | "error" | "stopped";

export interface AgentRecord {
  name:       AgentName;
  status:     AgentStatus;
  spawnedAt:  string;
  lastRunAt:  string | null;
  nextRunAt:  string | null;
  lastResult: ExecutionResult | null;
  runCount:   number;
  errorCount: number;
}

// ─── Goal System ──────────────────────────────────────────────────────────────

export type GoalStatus = "active" | "achieved" | "failed" | "paused";

export interface AgentGoal {
  id:               string;
  agentName:        AgentName;
  objective:        string;
  targetBalanceSOL?: number;
  targetAllocation?: Record<string, number>;
  maxDrawdownPct:   number;
  deadlineISO?:     string;
  status:           GoalStatus;
  createdAt:        string;
  achievedAt?:      string;
  progress:         GoalProgress;
}

export interface GoalProgress {
  startingBalanceSOL: number;
  peakBalanceSOL:     number;
  currentBalanceSOL:  number;
  pctGain:            number;
  drawdownFromPeak:   number;
  cyclesRun:          number;
  lastEvaluatedAt:    string;
}

export interface GoalEvaluation {
  goalMet:              boolean;
  shouldAbort:          boolean;
  progressSummary:      string;
  suggestedAdjustment?: string;
}

// ─── Debate System ────────────────────────────────────────────────────────────

export interface DebatePosition {
  agent:          AgentName;
  stance:         "BUY" | "SELL" | "HOLD" | "SWAP";
  proposedAction: TradeAction;
  argument:       string;
  confidence:     number;
}

export interface DebateRound {
  round:      number;
  positions:  DebatePosition[];
  rebuttals?: Record<AgentName, string>;
}

export interface DebateResult {
  id:                  string;
  startedAt:           string;
  completedAt:         string;
  rounds:              DebateRound[];
  consensus:           TradeAction;
  dissent:             AgentName[];
  moderatorReasoning:  string;
  winningSide:         AgentName | "split";
}

// ─── Dashboard state ──────────────────────────────────────────────────────────

export interface DashboardState {
  agents:            DashboardAgentState[];
  prices:            PriceSnapshot[];
  recentDebates:     DebateResult[];
  recentEvolutions:  EvolutionRecord[];
  recentLogs:        LogEntry[];
  network:           Network;
  lastUpdated:       string;
}

export interface DashboardAgentState {
  name:          AgentName;
  status:        AgentStatus;
  balance:       number;
  lastDecision:  string;
  lastReasoning: string;
  sleepingUntil: string | null;
  goal:          AgentGoal | null;
  inboxCount:    number;
  runCount:      number;
  lastTx:        string | null;
  lastExplorerUrl: string | null;
}

// ─── Code Evolution System ────────────────────────────────────────────────────

export type DiagnosticTrigger =
  | "repeated_route_error"      // Jupiter NoRoute 3+ times
  | "repeated_policy_reject"    // Policy blocks same action 3+ times
  | "news_source_failing"       // RSS/API returning nothing consistently
  | "low_signal_quality"        // LLM keeps choosing none despite volatility
  | "repeated_llm_correction"   // LLM output failing validation 2+ times
  | "agent_requested"           // Agent explicitly asked to evolve in reasoning
  | "manual";                   // Human triggered via CLI

export type EvolutionTarget =
  | "strategy_hints"            // agents/<name>.ts — personality/hints
  | "news_sources"              // engine/IntelGatherer.ts — RSS URLs
  | "policy_profile"            // policy/profiles.ts — risk numbers
  | "system_prompt";            // llm/schema.ts — LLM instructions

export interface EvolutionProposal {
  id:            string;
  agentName:     AgentName;
  trigger:       DiagnosticTrigger;
  target:        EvolutionTarget;
  targetFile:    string;          // relative path from project root
  problem:       string;          // what went wrong
  proposedDiff:  string;          // unified diff format
  reasoning:     string;          // LLM explanation
  proposedAt:    string;
  status:        "pending" | "applied" | "rejected" | "failed";
}

export interface EvolutionRecord {
  id:          string;
  agentName:   AgentName;
  trigger:     DiagnosticTrigger;
  target:      EvolutionTarget;
  problem:     string;
  reasoning:   string;
  appliedAt:   string;
  backupPath:  string;           // path to backed-up original
  success:     boolean;
  error?:      string;
}

export interface DiagnosticState {
  routeErrors:       number;
  policyRejects:     Record<string, number>; // action type → count
  newsFailures:      number;
  llmCorrections:    number;
  noActionStreak:    number;       // consecutive cycles with action: none
  lastDiagnosticAt:  string;
}
