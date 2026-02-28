# SAEL-lite — Solana Agent Execution Layer

Autonomous multi-agent trading framework on Solana.  
Three independent agents with encrypted wallets, live market intel, policy enforcement, agent-to-agent messaging, debate consensus, goal tracking, and **self-modifying code**.

## Quickstart

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env          # Mac/Linux
copy .env.example .env        # Windows (Command Prompt)
# → Set GROQ_API_KEY (free at https://console.groq.com)
# → Set vault passwords (QUANT_AGENT_PASSWORD etc.)

# 3. Launch the control room
npm run dashboard
# → Opens http://localhost:4242
```

**That's it.** Everything else happens in the browser UI:

> **Windows users:** Requires [Node.js 18+](https://nodejs.org) (LTS). Run commands in **PowerShell** or **Command Prompt** — no WSL or bash needed. `npm run dashboard` works natively.

| Action | How |
|---|---|
| Create agent wallets | Click **SPAWN ALL** |
| Fund wallets (devnet) | Click **AIRDROP ALL** |
| Start autonomous loops | Click **START ALL** |
| Stop agents | Click **STOP ALL** or per-agent STOP |
| Inject a market signal | Use the "Inject Message" panel (right sidebar) |
| Trigger code evolution | Use the "🧬 Trigger Evolution" panel |
| Watch live decisions | TERMINAL tab (center) |
| See confirmed txs | Agent cards show 🔗 Solscan links |
| Debug policy rejections | LOGS tab |
| Monitor self-evolution | EVOLUTIONS tab |

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Browser UI  (http://localhost:4242)                            │
│  ├── Agent cards: status, balance, P&L, last reasoning          │
│  ├── Terminal: live stdout from all 3 agents                    │
│  ├── Logs tab: every trade event with status                    │
│  ├── Debates tab: multi-agent consensus rounds                  │
│  └── Evolutions tab: self-modification history                  │
└──────────────┬──────────────────────────────────────────────────┘
               │ SSE (live state) + REST API (actions)
┌──────────────▼──────────────────────────────────────────────────┐
│  dashboard/server.ts  (Node HTTP server, port 4242)             │
│  ├── AgentRegistry singleton (agents run IN this process)       │
│  ├── Console capture → streamed to browser terminal             │
│  ├── POST /api/spawn | airdrop | start | stop | message | evolve│
│  └── GET  /stream  (SSE: state + terminal lines every 2s)       │
└──────────────┬──────────────────────────────────────────────────┘
               │
┌──────────────▼──────────────────────────────────────────────────┐
│  Agent Loop (AutonomousAgent.ts)                                 │
│  wake → gather intel → eval goal → LLM decision                 │
│       → debate? → policy check → sign tx → sleep → repeat       │
└─────┬──────────────┬────────────────┬───────────────────────────┘
      │              │                │
  AgentWallet    PolicyEngine    SelfDiagnostic
  (AES-256-GCM)  (5 checks)     (failure counters)
  JupiterClient                 CodeEvolutionEngine
  (v6 swaps)                    (reads/patches own source)
```

---

## Security model

- Private keys encrypted with **AES-256-GCM + scrypt** — never in plaintext
- Key decrypted into memory only inside `try/finally` signing blocks
- `keypair.secretKey.fill(0)` zeroes bytes on every exit path
- Every transaction **simulated** before broadcast — no wasted fees
- Policy engine enforces per-agent limits on every decision

## Self-evolution safety

Agents can rewrite their own code when they detect failure patterns.  
These files are **permanently locked** and can never be modified:

```
wallet/VaultManager.ts       ← key encryption
wallet/AgentWallet.ts        ← signing logic  
policy/PolicyEngine.ts       ← enforcement code
engine/AutonomousAgent.ts    ← the loop itself
engine/CodeEvolutionEngine.ts← this system
```

All patches are validated with `tsc --noEmit` before being applied.  
Hard policy floors enforced post-patch:
- `minBalanceReserve ≥ 0.01 SOL`
- `maxSOLPerTransaction ≤ 2.0 SOL`  
- `dailyTransactionLimit ≤ 20`

Set `AGENT_EVOLUTION=false` in `.env` to disable entirely.

---

## Environment variables

```bash
NETWORK=devnet              # devnet | mainnet
RPC_URL=                    # custom RPC (optional)
GROQ_API_KEY=               # required — free at console.groq.com
DASHBOARD_PORT=4242         # UI port

QUANT_AGENT_PASSWORD=       # vault encryption password
LIQUIDITY_AGENT_PASSWORD=
DEGEN_AGENT_PASSWORD=

QUANT_SLEEP_MIN=5           # minutes between cycles
LIQUIDITY_SLEEP_MIN=5
DEGEN_SLEEP_MIN=3

AGENT_EVOLUTION=true        # set false to disable self-modification
```

## CLI reference

All of these are also available from the UI, but the CLI still works:

```bash
npx tsx cli/index.ts dashboard          # launch control room (main command)
npx tsx cli/index.ts spawn [agent]      # create encrypted vault
npx tsx cli/index.ts airdrop [agent]    # request devnet SOL
npx tsx cli/index.ts start [agent]      # start agent loop
npx tsx cli/index.ts stop [agent]       # stop agent loop
npx tsx cli/index.ts status             # show all agent states
npx tsx cli/index.ts intel              # show live prices + news
npx tsx cli/index.ts evolve <agent> <target> --problem "..."
npx tsx cli/index.ts evolutions         # show evolution history
```
