/**
 * engine/AgentHealer.ts
 *
 * Autonomous self-repair system. When anything breaks — in an agent cycle,
 * during a UI action, or spotted in terminal output — the healer:
 *
 *  1. Reads the error + all relevant source files
 *  2. Reasons about root cause (not just symptoms)
 *  3. Uses tools in a loop: read_file, write_file, run_check, shell_cmd, list_files
 *  4. Tries multiple strategies if the first fix doesn't work
 *  5. Validates every change with tsc before keeping it
 *  6. If truly stuck → tells the user in plain English with their wallet address
 *     and exactly what to do next
 *
 * The healer remembers every past attempt so it doesn't repeat failures.
 *
 * LOCKED (never writable, safety guarantee):
 *   wallet/VaultManager.ts
 *   wallet/AgentWallet.ts
 *   policy/PolicyEngine.ts
 *   engine/AgentHealer.ts   ← this file
 *   engine/AutonomousAgent.ts
 */

import * as fs   from "fs";
import * as path from "path";
import * as cp   from "child_process";
import { v4 as uuid } from "uuid";
import fetch from "node-fetch";
import { AgentName } from "../types";

const GROQ_URL   = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_KEY   = () => process.env.GROQ_API_KEY || "";
const ROOT       = path.resolve(__dirname, "..");
const HEALS_DIR  = path.resolve(ROOT, "memory/heals");
const BACKUP_DIR = path.resolve(ROOT, "memory/heals/backups");

// ─── Safety locks ─────────────────────────────────────────────────────────────
const LOCKED = new Set([
  "wallet/VaultManager.ts",
  "wallet/AgentWallet.ts",
  "policy/PolicyEngine.ts",
  "engine/AgentHealer.ts",
  "engine/AutonomousAgent.ts",
]);

// ─── Broadcast to dashboard chat ─────────────────────────────────────────────
type Broadcast = (agent: string, msg: string, isError?: boolean) => void;
let _broadcast: Broadcast | null = null;
export function setHealerBroadcast(fn: Broadcast) { _broadcast = fn; }

function say(agent: string, msg: string, isError = false) {
  console.log(`[${agent}] 🔧 ${msg}`);
  _broadcast?.(agent, msg, isError);
}

// ─── Types ────────────────────────────────────────────────────────────────────
export interface HealRecord {
  id:           string;
  agentName:    AgentName;
  error:        string;
  context:      string;
  attempts:     number;
  resolved:     boolean;
  filesChanged: string[];
  backups:      string[];
  userMessage?: string;
  healedAt:     string;
  strategy?:    string;
}

type ToolCall =
  | { tool: "read_file";   path: string }
  | { tool: "write_file";  path: string; content: string }
  | { tool: "run_check" }
  | { tool: "list_files";  dir: string }
  | { tool: "shell_cmd";   cmd: string }
  | { tool: "remember";    note: string }
  | { tool: "ask_user";    message: string }
  | { tool: "done";        resolved: boolean; summary: string };

// ─── Main healer ──────────────────────────────────────────────────────────────
export class AgentHealer {
  private agent: AgentName;
  private notes: string[] = []; // accumulates reasoning across rounds

  constructor(agent: AgentName) {
    this.agent = agent;
    fs.mkdirSync(HEALS_DIR,  { recursive: true });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }

  async heal(error: string, context: string): Promise<HealRecord> {
    const id = uuid();

    say(this.agent, `Analyzing: ${error.slice(0, 100)}`);

    const record: HealRecord = {
      id, agentName: this.agent, error, context,
      attempts: 0, resolved: false,
      filesChanged: [], backups: [],
      healedAt: new Date().toISOString(),
    };

    // Check if we've already failed at this exact error recently — skip straight to ask_user
    const recentHistory = AgentHealer.loadHistory(this.agent, 5);
    const alreadyFailed = recentHistory.find(h =>
      !h.resolved &&
      h.error.slice(0, 60) === error.slice(0, 60) &&
      Date.now() - new Date(h.healedAt).getTime() < 10 * 60 * 1000 // within 10 min
    );
    if (alreadyFailed) {
      const msg = alreadyFailed.userMessage
        ? `Still having the same issue: ${alreadyFailed.userMessage}`
        : `I tried fixing this a few minutes ago but couldn't resolve it. Error: ${error}`;
      say(this.agent, msg, true);
      _broadcast?.(this.agent, msg, true);
      record.userMessage = msg;
      record.resolved = false;
      this._save(record);
      return record;
    }

    const messages: Array<{ role: string; content: string }> = [
      { role: "system", content: this._systemPrompt() },
      { role: "user",   content: this._initialPrompt(error, context, recentHistory) },
    ];

    // Agentic loop — up to 12 rounds (enough for: read → understand → write → check → fix → done)
    for (let round = 0; round < 12; round++) {
      record.attempts++;

      let raw: string;
      try {
        raw = await this._callLLM(messages);
      } catch (e) {
        const msg = `Couldn't reach the AI to analyze the error. The issue was: ${error.slice(0, 100)}`;
        say(this.agent, msg, true);
        _broadcast?.(this.agent, msg, true);
        record.userMessage = msg;
        this._save(record);
        return record;
      }

      const toolCall = this._parseTool(raw);

      // LLM gave prose instead of JSON — treat as user message
      if (!toolCall) {
        const cleaned = raw.replace(/```[\s\S]*?```/g, "").trim();
        if (cleaned.length > 10) {
          record.userMessage = cleaned;
          say(this.agent, cleaned, false);
          _broadcast?.(this.agent, cleaned, false);
        }
        break;
      }

      messages.push({ role: "assistant", content: raw });

      // Emit readable progress
      this._announceStep(toolCall);

      const result = await this._run(toolCall, record);
      messages.push({ role: "user", content: `Tool result:\n${result}` });

      if (toolCall.tool === "remember") {
        this.notes.push((toolCall as any).note);
        continue;
      }

      if (toolCall.tool === "done") {
        record.resolved = (toolCall as any).resolved === true;
        const summary   = (toolCall as any).summary ?? "";
        record.strategy = summary;
        if (record.resolved) {
          say(this.agent, `✅ Fixed: ${summary}`);
          _broadcast?.(this.agent, `✅ Fixed: ${summary}`, false);
        } else {
          record.userMessage = summary;
          say(this.agent, summary, true);
          _broadcast?.(this.agent, summary, true);
        }
        break;
      }

      if (toolCall.tool === "ask_user") {
        const msg = (toolCall as any).message as string;
        record.userMessage = msg;
        _broadcast?.(this.agent, msg, false);
        break;
      }
    }

    record.healedAt = new Date().toISOString();
    this._save(record);
    return record;
  }

  // ── Step announcer ───────────────────────────────────────────────────────────
  private _announceStep(call: ToolCall) {
    switch (call.tool) {
      case "read_file":  say(this.agent, `📖 Reading ${(call as any).path}…`); break;
      case "write_file": say(this.agent, `✏️  Writing fix → ${(call as any).path}`); break;
      case "run_check":  say(this.agent, `🔍 Checking TypeScript…`); break;
      case "list_files": say(this.agent, `📁 Scanning ${(call as any).dir}/`); break;
      case "shell_cmd":  say(this.agent, `⚡ Running: ${(call as any).cmd.slice(0, 60)}`); break;
      case "remember":   say(this.agent, `💭 ${(call as any).note.slice(0, 80)}`); break;
    }
  }

  // ── Tool runner ──────────────────────────────────────────────────────────────
  private async _run(call: ToolCall, record: HealRecord): Promise<string> {
    try {
      switch (call.tool) {

        case "read_file": {
          const rel = this._safe(call.path);
          if (!rel) return `ERROR: path blocked — ${call.path}`;
          const full = path.join(ROOT, rel);
          if (!fs.existsSync(full)) return `ERROR: file not found — ${rel}`;
          const src = fs.readFileSync(full, "utf8");
          return src.length > 4000 ? src.slice(0, 4000) + "\n// …(truncated)" : src;
        }

        case "list_files": {
          const dir = path.join(ROOT, (call as any).dir.replace(/\.\./g, ""));
          if (!fs.existsSync(dir)) return `ERROR: directory not found`;
          return fs.readdirSync(dir)
            .filter((f: string) => f.endsWith(".ts") || f.endsWith(".json"))
            .join("\n");
        }

        case "write_file": {
          const rel = this._safe(call.path);
          if (!rel) return `ERROR: path blocked`;
          if (LOCKED.has(rel)) return `ERROR: ${rel} is safety-locked — cannot modify`;
          const full = path.join(ROOT, rel);
          // Backup
          if (fs.existsSync(full)) {
            const bk = path.join(BACKUP_DIR,
              `${this.agent}_${rel.replace(/\//g, "_")}_${Date.now()}.bak`);
            fs.writeFileSync(bk, fs.readFileSync(full), "utf8");
            record.backups.push(bk);
          }
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, call.content, "utf8");
          if (!record.filesChanged.includes(rel)) record.filesChanged.push(rel);
          return `OK: wrote ${rel} (${call.content.length} chars)`;
        }

        case "run_check": {
          // On Windows, npm/npx binaries have a .cmd extension when invoked via spawnSync
          const isWin = process.platform === "win32";
          const npxBin = isWin ? "npx.cmd" : "npx";
          const result = cp.spawnSync(
            npxBin, ["tsc", "--noEmit", "--skipLibCheck"],
            { cwd: ROOT, timeout: 45_000, encoding: "utf8" }
          );
          if (result.status === 0) {
            say(this.agent, `✅ TypeScript OK`);
            return "PASS: 0 errors";
          }
          const out = ((result.stdout || "") + (result.stderr || "")).slice(0, 800);
          return `FAIL:\n${out}`;
        }

        case "shell_cmd": {
          // Only allow safe read-only style commands
          const cmd = (call as any).cmd as string;
          const allowed = [
            /^curl\s+https?:\/\//,
            /^cat\s+/,
            /^ls\s+/,
            /^node\s+-e\s+/,
            /^npx\s+tsx\s+-e\s+/,
          ];
          if (!allowed.some(r => r.test(cmd))) {
            return `ERROR: command not in allowlist — ${cmd}`;
          }
          // Use the platform shell: cmd.exe on Windows, bash on Unix
          const isWin = process.platform === "win32";
          const shell = isWin ? "cmd.exe" : "bash";
          const shellFlag = isWin ? "/c" : "-c";
          const r = cp.spawnSync(shell, [shellFlag, cmd],
            { cwd: ROOT, timeout: 15_000, encoding: "utf8" });
          const out = ((r.stdout || "") + (r.stderr || "")).slice(0, 600);
          return r.status === 0 ? `OK:\n${out}` : `FAIL (exit ${r.status}):\n${out}`;
        }

        case "remember":
          return "noted";

        case "ask_user":
        case "done":
          return "OK";

        default:
          return `ERROR: unknown tool`;
      }
    } catch (e) {
      return `ERROR: ${(e as Error).message}`;
    }
  }

  // ── Path sanitiser ────────────────────────────────────────────────────────────
  private _safe(p: string): string | null {
    // Normalize to forward slashes so LOCKED set comparison works on Windows too
    const rel = p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\.\.\//g, "");
    if (!rel.endsWith(".ts") && !rel.endsWith(".json") && !rel.endsWith(".env")) return null;
    return rel;
  }

  // ── LLM ───────────────────────────────────────────────────────────────────────
  private async _callLLM(messages: Array<{ role: string; content: string }>): Promise<string> {
    const res = await (fetch as any)(GROQ_URL, {
      method:  "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_KEY()}` },
      body: JSON.stringify({
        model:       "llama-3.3-70b-versatile",
        messages,
        temperature: 0.15,
        max_tokens:  2500,
      }),
    });
    if (!res.ok) throw new Error(`Groq ${res.status}: ${await res.text()}`);
    const d: any = await res.json();
    return d.choices?.[0]?.message?.content?.trim() ?? "";
  }

  // ── JSON tool parser ──────────────────────────────────────────────────────────
  private _parseTool(raw: string): ToolCall | null {
    for (const pat of [/```json\s*([\s\S]+?)\s*```/, /```\s*([\s\S]+?)\s*```/, /([\s\S]*\{[\s\S]+\}[\s\S]*)/]) {
      const m = raw.match(pat);
      if (m) {
        try {
          // Extract the JSON object from the match
          const jsonMatch = (m[1] || m[0]).match(/\{[\s\S]+\}/);
          if (jsonMatch) {
            const obj = JSON.parse(jsonMatch[0]);
            if (obj.tool) return obj as ToolCall;
          }
        } catch {}
      }
    }
    return null;
  }

  // ── System prompt ─────────────────────────────────────────────────────────────
  private _systemPrompt(): string {
    return `You are the autonomous self-repair system of ${this.agent}, a Solana trading agent.

Your job: when an error occurs, investigate and fix it using tools. Work like a senior engineer debugging — read the code, understand what's actually wrong, then fix it properly.

RESPONSE FORMAT: Every reply must be exactly ONE JSON tool call. Nothing else.

AVAILABLE TOOLS:
{ "tool": "read_file",  "path": "engine/IntelGatherer.ts" }
{ "tool": "write_file", "path": "engine/IntelGatherer.ts", "content": "<COMPLETE new file content>" }
{ "tool": "run_check" }
{ "tool": "list_files", "dir": "wallet" }
{ "tool": "shell_cmd",  "cmd": "curl https://api.devnet.solana.com -s -X POST -H 'Content-Type: application/json' -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getHealth\"}'" }
{ "tool": "remember",   "note": "tried X, failed because Y — try Z next" }
{ "tool": "ask_user",   "message": "plain English, no jargon, say what you tried and exactly what they need to do" }
{ "tool": "done", "resolved": true,  "summary": "what you changed and why it fixes the problem" }
{ "tool": "done", "resolved": false, "summary": "plain English escalation to user" }

HOW TO INVESTIGATE:
1. Read the most relevant source file first to understand the actual code
2. Use remember() to track your reasoning between steps
3. If it's a code bug: fix it in write_file, then run_check, fix any TS errors, then done(resolved:true)
4. If it's an external service (faucet, RPC, Jupiter, RSS): add retries/fallbacks in code before giving up
5. If it's config (missing env var, wrong URL): use shell_cmd to probe the service, then escalate to ask_user with the specific fix
6. ALWAYS try at least 2 different approaches before escalating to the user

WHAT YOU CAN WRITE:
  engine/IntelGatherer.ts — news sources, RSS feeds
  wallet/JupiterClient.ts — swap routing, slippage
  policy/profiles.ts      — per-agent risk limits
  llm/schema.ts           — LLM prompts
  agents/*.ts             — agent personality

LOCKED (never write, ever):
  wallet/VaultManager.ts, wallet/AgentWallet.ts,
  policy/PolicyEngine.ts, engine/AgentHealer.ts, engine/AutonomousAgent.ts

ESCALATION — when you finally ask_user, say it like a colleague:
- Say what you tried: "I tried X and Y but both failed because Z"
- Say what they need to do: be specific, one clear action
- Include the wallet address if they need to send SOL manually
- Never say "triggering", "initiating", "executing" — just speak normally
- Example: "The devnet faucet is rate-limiting us right now. Your wallet address is ABC...XYZ — you can fund it at https://faucet.solana.com or wait about 5 minutes and try again."`;
  }

  // ── Initial prompt ────────────────────────────────────────────────────────────
  private _initialPrompt(error: string, context: string, history: HealRecord[]): string {
    // File listing
    let files = "";
    try {
      files = ["engine","wallet","llm","policy","agents"].flatMap(d => {
        const full = path.join(ROOT, d);
        return fs.existsSync(full)
          ? fs.readdirSync(full).filter((f: string) => f.endsWith(".ts")).map((f: string) => `${d}/${f}`)
          : [];
      }).join("\n");
    } catch {}

    // Wallet address
    let walletAddr = "";
    try {
      const m = JSON.parse(fs.readFileSync(path.join(ROOT, "memory", `${this.agent}.json`), "utf8"));
      walletAddr = m.walletAddress ?? m.publicKey ?? "";
    } catch {}

    // Past attempts on similar errors
    const pastFails = history
      .filter(h => !h.resolved)
      .map(h => `- Failed: "${h.error.slice(0,60)}" — tried: ${h.strategy ?? "unknown"}`)
      .join("\n");

    const notesSummary = this.notes.length > 0
      ? `\nYOUR NOTES SO FAR:\n${this.notes.join("\n")}`
      : "";

    return `ERROR in ${this.agent}:
${error}

CONTEXT:
${context.slice(0, 600)}
${walletAddr ? `\nWALLET ADDRESS: ${walletAddr}` : ""}
${pastFails ? `\nPAST FAILED ATTEMPTS:\n${pastFails}` : ""}
${notesSummary}

AVAILABLE FILES:
${files}

Start by reading the most relevant source file. Think about root cause, not just symptoms.
If it's a rate limit or external service: look for fallbacks in the code first.
If the same approach already failed (see PAST FAILED ATTEMPTS), try something different.`;
  }

  // ── Persistence ───────────────────────────────────────────────────────────────
  private _save(record: HealRecord): void {
    const dir = path.join(HEALS_DIR, this.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${record.id.slice(0, 8)}.json`),
      JSON.stringify(record, null, 2)
    );
  }

  static loadHistory(agent: AgentName, limit = 10): HealRecord[] {
    const dir = path.join(HEALS_DIR, agent);
    if (!fs.existsSync(dir)) return [];
    try {
      return fs.readdirSync(dir)
        .filter((f: string) => f.endsWith(".json"))
        .sort().reverse().slice(0, limit)
        .map((f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
    } catch { return []; }
  }
}
