/**
 * dashboard/server.ts
 *
 * The SAEL-lite control room. One command starts everything:
 *   npx tsx cli/index.ts dashboard
 *
 * - Runs the AgentRegistry IN this process (agents execute here)
 * - Streams all console output to the browser terminal via SSE
 * - Serves the interactive UI at http://localhost:4242
 * - Action API: spawn / airdrop / start / stop / message / evolve
 */

import * as http from "http";
import * as fs   from "fs";
import * as path from "path";
import fetch from "node-fetch";
import { AgentRegistry }       from "../engine/AgentRegistry";
import { chatEngine, ChatAction } from "../engine/ChatEngine";
import { AgentHealer, setHealerBroadcast } from "../engine/AgentHealer";
import { AgentWallet, AirdropRateLimitError } from "../wallet/AgentWallet";
import { CodeEvolutionEngine } from "../engine/CodeEvolutionEngine";

import { messageBus }          from "../engine/MessageBus";
import {
  AgentName, AgentRecord, AgentMemory, AgentGoal,
  DebateResult, LogEntry, PriceSnapshot,
  EvolutionTarget, SignalType, Network,
} from "../types";

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT       = parseInt(process.env.DASHBOARD_PORT || "4242");
const MEMORY_DIR = path.resolve(__dirname, "../memory");
const LOGS_DIR   = path.resolve(__dirname, "../logs");
const VALID: AgentName[] = ["quant-agent", "liquidity-agent", "degen-agent"];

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
function vaultExists(name: AgentName): boolean {
  return fs.existsSync(path.resolve(__dirname, "..", "vaults", `${name}.vault`));
}

// ─── Singleton registry ───────────────────────────────────────────────────────
let _registry: AgentRegistry | null = null;
function getRegistry(): AgentRegistry {
  if (!_registry) _registry = new AgentRegistry();
  return _registry;
}

// ─── Terminal log capture + auto-heal watcher ─────────────────────────────────
const termBuf: string[] = [];
const sseClients: http.ServerResponse[] = [];

const _origLog   = console.log.bind(console);
const _origError = console.error.bind(console);

// Debounce map: don't fire healer for the same agent+error within 60s
const _healDebounce = new Map<string, number>();

// Error patterns that should immediately trigger the healer
const ERROR_PATTERNS: Array<{ pattern: RegExp; agentHint?: string; context: string }> = [
  { pattern: /\[(quant-agent)\].*?(?:⚠|Error|error|failed|FAILED).*?(.{0,120})/,        context: "agent cycle error" },
  { pattern: /\[(liquidity-agent)\].*?(?:⚠|Error|error|failed|FAILED).*?(.{0,120})/,   context: "agent cycle error" },
  { pattern: /\[(degen-agent)\].*?(?:⚠|Error|error|failed|FAILED).*?(.{0,120})/,       context: "agent cycle error" },
  { pattern: /airdrop.*(?:failed|error|rate.limit|429)/i,                                context: "airdrop failure" },
  { pattern: /jupiter.*(?:no.route|failed|error)/i,                                      context: "Jupiter swap routing failure" },
  { pattern: /rpc.*(?:failed|timeout|error)/i,                                           context: "RPC connection error" },
  { pattern: /news.*(?:empty|failed|error)/i,                                            context: "news feed failure" },
];

function watchForErrors(line: string) {
  for (const { pattern, context } of ERROR_PATTERNS) {
    const m = line.match(pattern);
    if (!m) continue;

    // Figure out which agent this error belongs to
    let agentName: AgentName | null = null;
    const agentMatch = line.match(/\[(quant-agent|liquidity-agent|degen-agent)\]/);
    if (agentMatch) agentName = agentMatch[1] as AgentName;
    else if (!vaultExists("quant-agent")) agentName = null; // no agents spawned yet

    if (!agentName) return;

    const errorText = line.replace(/\x1B\[[0-9;]*m/g, "").trim(); // strip ANSI
    const debounceKey = `${agentName}:${errorText.slice(0, 40)}`;
    const lastFired = _healDebounce.get(debounceKey) ?? 0;

    if (Date.now() - lastFired < 60_000) return; // already handling this
    _healDebounce.set(debounceKey, Date.now());

    // Fire healer async — don't block the log
    setTimeout(() => {
      const healer = new AgentHealer(agentName!);
      healer.heal(errorText, context).catch(e => {
        _origError(`[Healer] Failed to heal ${agentName}: ${e.message}`);
      });
    }, 0);

    break; // only fire once per line
  }
}

function pushLine(line: string) {
  termBuf.push(line);
  if (termBuf.length > 600) termBuf.shift();
  const msg = `event: terminal\ndata: ${JSON.stringify(line)}\n\n`;
  for (const c of sseClients) { try { c.write(msg); } catch {} }
  // Watch for errors and auto-heal
  watchForErrors(line);
}

// Chat messages from agents (healer output, capability requests, etc)
function pushChat(agentName: string, message: string, isError = false) {
  const payload = JSON.stringify({ from: agentName, text: message, isError, ts: new Date().toISOString() });
  const msg = `event: chat\ndata: ${payload}\n\n`;
  for (const c of sseClients) { try { c.write(msg); } catch {} }
}

// Wire healer so its messages reach the browser chat
setHealerBroadcast(pushChat);

console.log   = (...a) => { const s = a.map(x => String(x)).join(" "); _origLog(s);   pushLine(s); };
console.error = (...a) => { const s = a.map(x => String(x)).join(" "); _origError(s); pushLine(s); };

// ─── Price cache ──────────────────────────────────────────────────────────────
let priceCache: PriceSnapshot[] = [];
let priceCachedAt = 0;

async function refreshPrices() {
  if (Date.now() - priceCachedAt < 30_000 && priceCache.length) return;
  try {
    const r = await (fetch as any)(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana,usd-coin,tether,bonk&vs_currencies=usd&include_24hr_change=true"
    );
    if (!r.ok) return;
    const d: any = await r.json();
    priceCache = [
      { token: "SOL",  usd: d.solana?.usd ?? 0,     change24h: d.solana?.usd_24h_change,    fetchedAt: new Date().toISOString() },
      { token: "USDC", usd: d["usd-coin"]?.usd ?? 0, change24h: d["usd-coin"]?.usd_24h_change, fetchedAt: new Date().toISOString() },
      { token: "USDT", usd: d.tether?.usd ?? 0,      change24h: d.tether?.usd_24h_change,    fetchedAt: new Date().toISOString() },
      { token: "BONK", usd: d.bonk?.usd ?? 0,         change24h: d.bonk?.usd_24h_change,      fetchedAt: new Date().toISOString() },
    ];
    priceCachedAt = Date.now();
  } catch {}
}

// ─── State ────────────────────────────────────────────────────────────────────
function rj<T>(p: string, fb: T): T {
  try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : fb; }
  catch { return fb; }
}

async function buildState() {
  await refreshPrices();
  const reg = rj<Record<string, AgentRecord>>(path.join(MEMORY_DIR, "registry.json"), {});
  const agents = VALID.map(name => {
    const record = reg[name];
    const mem    = rj<Partial<AgentMemory>>(path.join(MEMORY_DIR, `${name}.json`), {});
    const goal   = rj<AgentGoal | null>(path.join(MEMORY_DIR, "goals", `${name}.goal.json`), null);
    const inbox  = rj<any[]>(path.join(MEMORY_DIR, "inboxes", `${name}.inbox.json`), []);
    const last   = mem.pastActions?.[0];
    const diag   = {};  // healer diagnostics read from heal records
    return {
      name, spawned: vaultExists(name),
      status:        record?.status ?? "idle",
      balance:       mem.lastBalance ?? 0,
      lastDecision:  last?.action ?? "—",
      lastReasoning: last?.reason ?? "—",
      sleepingUntil: record?.nextRunAt ?? null,
      goal, inboxCount: inbox.filter((m: any) => !m.read).length,
      runCount: record?.runCount ?? 0, errorCount: record?.errorCount ?? 0,
      lastTx: last?.txHash ?? null, lastExplorerUrl: last?.explorerUrl ?? null,
      diagnostic: diag,
    };
  });
  const today = new Date().toISOString().split("T")[0];
  const allLogs = rj<LogEntry[]>(path.join(LOGS_DIR, `${today}.log.json`), []);
  const recentDebates = rj<DebateResult[]>(path.join(MEMORY_DIR, "debates", `${today}.debates.json`), []).slice(-6).reverse();
  const recentEvolutions = VALID.flatMap(n => CodeEvolutionEngine.loadHistory(n as AgentName, 3))
    .sort((a, b) => b.healedAt.localeCompare(a.healedAt)).slice(0, 8);
  return { agents, prices: priceCache, network: getNetwork(), recentDebates, recentEvolutions,
    recentLogs: allLogs.slice(-60).reverse(), lastUpdated: new Date().toISOString() };
}

// SSE push every 2s
setInterval(async () => {
  if (!sseClients.length) return;
  const s = await buildState();
  const d = `event: state\ndata: ${JSON.stringify(s)}\n\n`;
  for (const c of sseClients) { try { c.write(d); } catch {} }
}, 2000);

// ─── Action handlers ──────────────────────────────────────────────────────────

// Helper: fire healer in background and let it stream progress to chat
function healInBackground(agent: AgentName, error: string, context: string) {
  const healer = new AgentHealer(agent);
  healer.heal(error, context).catch(e => {
    pushChat(agent, `Repair attempt failed: ${(e as Error).message}`, true);
  });
}

async function doSpawn(name: AgentName): Promise<{ ok: boolean; msg: string }> {
  if (vaultExists(name)) return { ok: false, msg: `${name} already spawned` };
  try {
    const w = new AgentWallet(name, getPassword(name), getRpcUrl(), getNetwork());
    const addr = await w.initialize();
    console.log(`[UI] ✅ Spawned ${name} → ${addr}`);
    return { ok: true, msg: `${name} spawned → ${addr.slice(0, 20)}...` };
  } catch (e: any) {
    const errMsg = String(e);
    healInBackground(name, errMsg, `Spawning wallet for ${name} failed`);
    return { ok: false, msg: `Spawn failed — self-repair started` };
  }
}

async function doAirdrop(name: AgentName): Promise<{ ok: boolean; msg: string }> {
  if (getNetwork() === "mainnet") return { ok: false, msg: "No airdrop on mainnet — fund wallet manually" };
  if (!vaultExists(name)) return { ok: false, msg: `${name} not spawned yet — spawn it first` };
  try {
    const w = new AgentWallet(name, getPassword(name), getRpcUrl(), getNetwork());
    await w.load();
    console.log(`[UI] Requesting airdrop for ${name}...`);
    await w.requestAirdrop(2);
    console.log(`[UI] ✅ Airdrop confirmed for ${name}`);
    return { ok: true, msg: `2 SOL airdropped to ${name}` };
  } catch (e: any) {
    const errMsg = String(e);
    // Kick off self-repair — healer will try alternative approaches and report back
    healInBackground(name, errMsg,
      `Airdrop failed for ${name} on devnet. ` +
      `Error: ${errMsg}. ` +
      `Try: (1) retry with different faucet endpoint, (2) add retry loop in AgentWallet.requestAirdrop, ` +
      `(3) if all else fails, tell user the wallet address so they can fund manually.`
    );
    return { ok: false, msg: `Airdrop failed — agent is investigating and will report back` };
  }
}

async function doStart(name: AgentName): Promise<{ ok: boolean; msg: string }> {
  if (!vaultExists(name)) return { ok: false, msg: `${name} not spawned yet` };
  try {
    const reg = getRegistry();
    if (!reg.hasAgent(name)) reg.register(name);
    reg.startAgent(name);
    return { ok: true, msg: `${name} started` };
  } catch (e: any) {
    const errMsg = String(e);
    healInBackground(name, errMsg, `Starting agent ${name} failed`);
    return { ok: false, msg: `Start failed — self-repair started` };
  }
}

async function doStop(name: AgentName): Promise<{ ok: boolean; msg: string }> {
  try { getRegistry().stopAgent(name); return { ok: true, msg: `${name} stopped` }; }
  catch (e) { return { ok: false, msg: String(e) }; }
}

async function doMessage(name: AgentName, signal: SignalType, data: any): Promise<{ ok: boolean; msg: string }> {
  try {
    // UI messages appear to come from quant-agent as the system sender
    const dest = (name as string) === "broadcast" ? "broadcast" : name;
    messageBus.send("quant-agent" as AgentName, { to: dest as any, signal, data: data || {} });
    console.log(`[UI] Message injected → ${name}: ${signal}`);
    return { ok: true, msg: `Sent ${signal} → ${name}` };
  } catch (e) { return { ok: false, msg: String(e) }; }
}

async function doEvolve(name: AgentName, target: EvolutionTarget, problem: string): Promise<{ ok: boolean; msg: string }> {
  try {
    console.log(`[UI] 🧬 Manual evolution: ${name} / ${target}`);
    const r = await CodeEvolutionEngine.triggerManual(name, target, problem);
    if (r.resolved) return { ok: true, msg: `Evolved: ${(r.strategy ?? r.userMessage ?? "done").slice(0, 100)}` };
    return { ok: false, msg: `Failed: ${r.error}` };
  } catch (e) { return { ok: false, msg: String(e) }; }
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c: Buffer | string) => b += c);
    req.on("end", () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(new Error("bad json")); } });
    req.on("error", reject);
  });
}

function cors(res: http.ServerResponse) {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}
function json(res: http.ServerResponse, data: any, status = 200) {
  cors(res); res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data));
}

// ─── Execute chat actions ─────────────────────────────────────────────────────
async function executeChatAction(act: any): Promise<string> {
  switch (act.action) {
    case "spawn": {
      const targets = act.agent === "all" ? VALID : [act.agent as AgentName];
      const results = await Promise.all(targets.map(doSpawn));
      return results.map(r => r.msg).join("; ");
    }
    case "airdrop": {
      const targets = act.agent === "all" ? VALID : [act.agent as AgentName];
      const results = await Promise.all(targets.map(doAirdrop));
      return results.map(r => r.msg).join("; ");
    }
    case "start": {
      const targets = act.agent === "all" ? VALID : [act.agent as AgentName];
      const results = await Promise.all(targets.map(doStart));
      return results.map(r => r.msg).join("; ");
    }
    case "stop": {
      const targets = act.agent === "all" ? VALID : [act.agent as AgentName];
      const results = await Promise.all(targets.map(doStop));
      return results.map(r => r.msg).join("; ");
    }
    case "evolve": {
      const r = await doEvolve(act.agent, act.target, act.problem);
      return r.msg;
    }
    case "heal": {
      const healer = new AgentHealer(act.agent as AgentName);
      healer.heal(act.error, "Triggered via chat interface").catch(() => {});
      return `Healing ${act.agent}...`;
    }
    case "message": {
      const targets = act.agent === "all" ? VALID : [act.agent as AgentName];
      const results = await Promise.all(targets.map(n => doMessage(n, act.signal, act.data)));
      return results.map(r => r.msg).join("; ");
    }
    case "status":
      return "Status read";
    default:
      return "";
  }
}

// ─── HTTP server ──────────────────────────────────────────────────────────────
const server = http.createServer(async (req: http.IncomingMessage, res: http.ServerResponse) => {
  cors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  const url = req.url?.split("?")[0] ?? "/";

  if (url === "/" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(UI);
    return;
  }

  if (url === "/stream" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "Access-Control-Allow-Origin": "*" });
    const s = await buildState();
    res.write(`event: state\ndata: ${JSON.stringify(s)}\n\n`);
    for (const line of termBuf.slice(-120)) res.write(`event: terminal\ndata: ${JSON.stringify(line)}\n\n`);
    sseClients.push(res);
    req.on("close", () => { const i = sseClients.indexOf(res); if (i > -1) sseClients.splice(i, 1); });
    return;
  }

  if (url.startsWith("/api/") && req.method === "POST") {
    let body: any = {};
    try { body = await readBody(req); } catch { json(res, { ok: false, msg: "bad json" }, 400); return; }
    const act = url.slice(5);
    const targets = (name: string) => name === "all" ? VALID : [name as AgentName];

    if (act === "spawn")   { json(res, { results: await Promise.all(targets(body.agent).map(doSpawn)) });   return; }
    if (act === "airdrop") { json(res, { results: await Promise.all(targets(body.agent).map(doAirdrop)) }); return; }
    if (act === "start")   { json(res, { results: await Promise.all(targets(body.agent).map(doStart)) });   return; }
    if (act === "stop")    { json(res, { results: await Promise.all(targets(body.agent).map(doStop)) });    return; }
    if (act === "message") { json(res, await doMessage(body.agent, body.signal, body.data)); return; }
    if (act === "evolve")  { json(res, await doEvolve(body.agent, body.target, body.problem)); return; }

    if (act === "chat") {
      const userMsg = body.message as string;
      if (!userMsg?.trim()) { json(res, { ok: false, text: "Empty message" }); return; }

      // Get live state to pass to chat engine
      const state = await buildState();
      const response = await chatEngine.respond(userMsg, state);

      // Push chat reply to all SSE clients immediately
      pushChat("system", response.text, false);

      // Execute any actions the LLM decided on
      const results: string[] = [];
      for (const act2 of response.actions) {
        try {
          const r = await executeChatAction(act2);
          if (r) results.push(r);
        } catch (e) { results.push(`Error: ${(e as Error).message}`); }
      }

      json(res, { ok: true, text: response.text, actionResults: results });
      return;
    }
  }

  res.writeHead(404); res.end("not found");
});

// ─── The UI ───────────────────────────────────────────────────────────────────
const UI = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SAEL-lite | Control Room</title>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;600;700&family=Orbitron:wght@500;700;900&display=swap" rel="stylesheet">
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
:root{
  --void:#020508;--surf:#060d12;--panel:#091520;--card:#0b1c29;
  --b:#0e2535;--b2:#122d42;
  --cyan:#00e5ff;--green:#00ff88;--orange:#ff7043;--yellow:#ffd740;
  --red:#ff3d57;--mag:#e040fb;--blue:#448aff;
  --muted:#1e4258;--dim:#2d6070;--text:#7ec8e0;--bright:#b8e8f5;
}
html,body{height:100%;background:var(--void);color:var(--text);font-family:'JetBrains Mono',monospace;font-size:12px;overflow:hidden}
body::after{content:'';position:fixed;inset:0;background:repeating-linear-gradient(0deg,transparent,transparent 3px,rgba(0,229,255,.007) 3px,rgba(0,229,255,.007) 4px);pointer-events:none;z-index:9999}
.shell{display:grid;grid-template-rows:46px 1fr;height:100vh}

/* header */
.hdr{display:flex;align-items:center;gap:10px;padding:0 14px;background:var(--surf);border-bottom:1px solid var(--b);flex-shrink:0}
.logo{font-family:'Orbitron',monospace;font-size:13px;font-weight:900;letter-spacing:4px;color:var(--cyan);text-shadow:0 0 18px rgba(0,229,255,.35);white-space:nowrap}
.logo em{color:var(--dim);font-style:normal;font-weight:500}
.hdr-mid{display:flex;gap:6px;flex:1;justify-content:center;flex-wrap:wrap}
.hdr-r{display:flex;align-items:center;gap:6px;flex-shrink:0}
.badge{font-size:9px;font-weight:700;letter-spacing:1.5px;padding:2px 7px;border-radius:2px;white-space:nowrap}
.b-dn{background:rgba(0,229,255,.1);color:var(--cyan);border:1px solid rgba(0,229,255,.25)}
.b-mn{background:rgba(255,61,87,.1);color:var(--red);border:1px solid rgba(255,61,87,.25)}
.b-live{background:rgba(0,255,136,.1);color:var(--green);border:1px solid rgba(0,255,136,.25);display:flex;align-items:center;gap:5px}
.b-info{background:rgba(0,229,255,.06);color:var(--dim);border:1px solid var(--b)}
.pulse{width:6px;height:6px;border-radius:50%;background:var(--green);animation:pu 1.4s ease-in-out infinite}
@keyframes pu{0%,100%{opacity:1}50%{opacity:.15}}

/* body grid */
.body{display:grid;grid-template-columns:290px 1fr 270px;overflow:hidden;height:100%}

/* ── LEFT ── */
.left{display:flex;flex-direction:column;border-right:1px solid var(--b);background:var(--surf);overflow-y:auto}
.left::-webkit-scrollbar{width:3px}.left::-webkit-scrollbar-thumb{background:var(--muted)}
.sec{border-bottom:1px solid var(--b);padding:9px 11px}
.sec-lbl{font-size:8px;letter-spacing:2px;text-transform:uppercase;color:var(--muted);font-weight:700;margin-bottom:7px}
.g-acts{display:flex;gap:4px;padding:8px 11px;background:var(--panel);border-bottom:1px solid var(--b);flex-wrap:wrap}
.btn-g{flex:1;font-family:inherit;font-size:8px;font-weight:700;letter-spacing:1px;padding:5px 4px;border-radius:2px;cursor:pointer;border:1px solid;background:transparent;text-align:center;transition:all .15s;min-width:56px}
.btn-g:disabled{opacity:.25;cursor:not-allowed}
.g-spawn{color:var(--blue);border-color:rgba(68,138,255,.3)}.g-spawn:not(:disabled):hover{background:rgba(68,138,255,.1)}
.g-air{color:var(--yellow);border-color:rgba(255,215,64,.3)}.g-air:not(:disabled):hover{background:rgba(255,215,64,.1)}
.g-start{color:var(--green);border-color:rgba(0,255,136,.3)}.g-start:not(:disabled):hover{background:rgba(0,255,136,.1)}
.g-stop{color:var(--red);border-color:rgba(255,61,87,.3)}.g-stop:not(:disabled):hover{background:rgba(255,61,87,.1)}

/* agent card */
.ac{background:var(--card);border:1px solid var(--b);border-radius:3px;padding:9px;margin-bottom:6px;transition:border-color .2s}
.ac:last-child{margin-bottom:0}
.ac.running{border-color:rgba(0,255,136,.2)}.ac.sleeping{border-color:rgba(0,229,255,.15)}.ac.error{border-color:rgba(255,61,87,.25)}.ac.evolving{border-color:rgba(224,64,251,.35)}
.ah{display:flex;justify-content:space-between;align-items:center;margin-bottom:5px}
.an{font-size:10px;font-weight:700;color:var(--bright)}
.sp{font-size:7px;font-weight:700;letter-spacing:1px;padding:2px 5px;border-radius:1px}
.si{background:rgba(30,66,88,.4);color:var(--muted)}
.sr{background:rgba(0,255,136,.12);color:var(--green)}
.ss{background:rgba(0,229,255,.1);color:var(--cyan)}
.se{background:rgba(255,61,87,.12);color:var(--red)}
.sv{background:rgba(224,64,251,.15);color:var(--mag);animation:mp .7s ease-in-out infinite alternate}
.st{background:rgba(30,66,88,.2);color:var(--dim)}
@keyframes mp{from{box-shadow:0 0 3px rgba(224,64,251,.3)}to{box-shadow:0 0 9px rgba(224,64,251,.7)}}
.ab{font-size:13px;font-weight:700;color:var(--yellow);margin:3px 0}
.asts{display:grid;grid-template-columns:1fr 1fr;gap:3px;font-size:9px;color:var(--dim);margin:4px 0}
.asts span{color:var(--text)}
.gb{margin:4px 0 2px}.gt{height:3px;background:var(--b);border-radius:1px;overflow:hidden}
.gf{height:100%;background:var(--green);transition:width .5s}.gf.w{background:var(--yellow)}.gf.d{background:var(--red)}
.gl{font-size:8px;color:var(--dim);margin-bottom:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lr{font-size:9px;color:var(--muted);margin-top:3px;line-height:1.35;max-height:30px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.txl a{font-size:8px;color:var(--cyan);text-decoration:none;letter-spacing:.5px}
.txl a:hover{color:var(--green)}
.aa{display:flex;gap:3px;margin-top:6px;flex-wrap:wrap}
.btn{font-family:inherit;font-size:8px;font-weight:700;letter-spacing:1px;padding:3px 6px;border-radius:2px;cursor:pointer;border:1px solid;background:transparent;transition:all .15s}
.btn:disabled{opacity:.25;cursor:not-allowed}
.bn-spawn{color:var(--blue);border-color:rgba(68,138,255,.3)}.bn-spawn:not(:disabled):hover{background:rgba(68,138,255,.1)}
.bn-air{color:var(--yellow);border-color:rgba(255,215,64,.3)}.bn-air:not(:disabled):hover{background:rgba(255,215,64,.1)}
.bn-start{color:var(--green);border-color:rgba(0,255,136,.3)}.bn-start:not(:disabled):hover{background:rgba(0,255,136,.1)}
.bn-stop{color:var(--red);border-color:rgba(255,61,87,.3)}.bn-stop:not(:disabled):hover{background:rgba(255,61,87,.1)}

/* prices */
.pg{display:grid;grid-template-columns:1fr 1fr;gap:4px}
.pi{background:var(--card);border:1px solid var(--b);border-radius:2px;padding:5px 7px}
.pt{font-size:8px;letter-spacing:1.5px;color:var(--dim)}
.pv{font-size:12px;font-weight:700;color:var(--bright)}
.pc{font-size:8px}.cp{color:var(--green)}.cn{color:var(--red)}

/* ── CENTER ── */
.ctr{display:flex;flex-direction:column;overflow:hidden;background:var(--void)}
.tbar{display:flex;align-items:center;gap:6px;padding:6px 12px;background:var(--panel);border-bottom:1px solid var(--b);flex-shrink:0}
.dot{width:9px;height:9px;border-radius:50%}.dr{background:#ff5f57}.dy{background:#febc2e}.dg{background:#28c840}
.ttitle{font-size:9px;color:var(--dim);letter-spacing:1px}
.tabs{display:flex;gap:1px;margin-left:10px;flex:1}
.tab{font-size:8px;padding:3px 9px;cursor:pointer;border:1px solid transparent;border-radius:2px;color:var(--muted);letter-spacing:1px;transition:all .15s}
.tab.on{color:var(--cyan);border-color:var(--b);background:rgba(0,229,255,.05)}.tab:hover:not(.on){color:var(--dim)}
#term{flex:1;padding:9px 13px;overflow-y:auto;line-height:1.65;font-size:11px;scroll-behavior:smooth}
#term::-webkit-scrollbar{width:3px}#term::-webkit-scrollbar-thumb{background:var(--muted);border-radius:2px}
.tl{display:block;white-space:pre-wrap;word-break:break-all;animation:tla .08s ease}
@keyframes tla{from{opacity:0}to{opacity:1}}
.tp{display:none;flex:1;overflow-y:auto;padding:9px;flex-direction:column;gap:6px}
.tp.on{display:flex}
.tp::-webkit-scrollbar{width:3px}.tp::-webkit-scrollbar-thumb{background:var(--muted)}
.di{background:var(--card);border:1px solid var(--b);border-left:3px solid var(--blue);border-radius:3px;padding:9px;font-size:10px}
.ei{background:var(--card);border:1px solid var(--b);border-left:3px solid var(--mag);border-radius:3px;padding:9px;font-size:10px}
.ih{display:flex;justify-content:space-between;font-size:8px;color:var(--muted);margin-bottom:4px}
.con{font-size:12px;font-weight:700;letter-spacing:1px;color:var(--green)}
.dis{font-size:8px;color:var(--orange);margin-top:2px}
.ir{font-size:9px;color:var(--dim);margin-top:3px;line-height:1.35}
.es{color:var(--mag);font-size:11px;font-weight:700}.ef{color:var(--red);font-size:11px;font-weight:700}
.le{display:flex;gap:6px;padding:2px 0;border-bottom:1px solid rgba(14,37,53,.4);align-items:baseline}
.lt{color:var(--muted);width:54px;flex-shrink:0;font-size:9px}
.la{width:86px;flex-shrink:0;font-size:9px;color:var(--dim)}
.lev{width:68px;flex-shrink:0;font-size:8px;font-weight:700;letter-spacing:.5px}
.lrr{font-size:9px;color:var(--muted);flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ea{color:var(--green)}.ef2{color:var(--red)}.ej{color:var(--orange)}.ek{color:var(--muted)}

/* ── RIGHT: Chat ── */
.rgt{display:flex;flex-direction:column;border-left:1px solid var(--b);background:var(--surf);overflow:hidden}
.chat-header{padding:10px 12px 8px;border-bottom:1px solid var(--b);flex-shrink:0;display:flex;align-items:center;justify-content:space-between}
.chat-title{font-size:11px;font-weight:700;color:var(--bright)}
.chat-sub{font-size:8px;color:var(--muted);margin-top:1px}
.heal-indicator{display:none;align-items:center;gap:4px;font-size:8px;color:var(--mag);font-weight:700;letter-spacing:1px;padding:2px 7px;border-radius:2px;background:rgba(224,64,251,.1);border:1px solid rgba(224,64,251,.2)}
.heal-indicator.active{display:flex}
.heal-dot{width:5px;height:5px;border-radius:50%;background:var(--mag);animation:pulse 0.8s ease-in-out infinite}
.quick-replies{display:flex;flex-wrap:wrap;gap:4px;padding:7px 12px;border-bottom:1px solid var(--b);flex-shrink:0}
.qr{font-family:inherit;font-size:8px;padding:3px 8px;border-radius:10px;border:1px solid var(--b2);color:var(--dim);background:transparent;cursor:pointer;transition:all .15s;letter-spacing:.3px}
.qr:hover{border-color:var(--cyan);color:var(--cyan);background:rgba(0,229,255,.06)}
#chat-msgs{flex:1;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
#chat-msgs::-webkit-scrollbar{width:3px}
#chat-msgs::-webkit-scrollbar-thumb{background:var(--muted)}
.msg{display:flex;flex-direction:column;gap:2px;animation:msgin .15s ease}
@keyframes msgin{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.msg-user{align-items:flex-end}
.msg-agent{align-items:flex-start}
.msg-bubble{max-width:90%;padding:8px 11px;border-radius:4px;font-size:10px;line-height:1.55;word-break:break-word}
.msg-user .msg-bubble{background:rgba(0,229,255,.1);border:1px solid rgba(0,229,255,.2);color:var(--bright)}
.msg-agent .msg-bubble{background:var(--card);border:1px solid var(--b2);color:var(--text)}
.msg-agent.msg-error .msg-bubble{border-color:rgba(255,61,87,.35);background:rgba(255,61,87,.06);color:#ffb3bc}
.msg-agent.msg-heal .msg-bubble{border-color:rgba(224,64,251,.3);background:rgba(224,64,251,.05)}
.msg-agent.msg-ok .msg-bubble{border-color:rgba(0,255,136,.3);background:rgba(0,255,136,.05)}
.msg-agent.msg-info .msg-bubble{border-color:rgba(0,229,255,.2);background:rgba(0,229,255,.04)}
.msg-meta{font-size:8px;color:var(--muted);padding:0 4px;display:flex;align-items:center;gap:5px}
.msg-from{font-weight:700;letter-spacing:.5px}
.from-system{color:var(--cyan)}
.from-quant{color:var(--cyan)}
.from-liquidity{color:var(--mag)}
.from-degen{color:var(--orange)}
.from-healer{color:var(--mag)}
.typing-wrap{align-items:flex-start}
.typing{display:inline-flex;align-items:center;gap:4px;padding:8px 11px;background:var(--card);border:1px solid var(--b);border-radius:4px}
.typing span{width:4px;height:4px;border-radius:50%;background:var(--dim);animation:ty 1s ease-in-out infinite}
.typing span:nth-child(2){animation-delay:.15s}
.typing span:nth-child(3){animation-delay:.3s}
@keyframes ty{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-5px)}}
.chat-input-wrap{padding:8px 12px;border-top:1px solid var(--b);flex-shrink:0;display:flex;gap:6px;align-items:flex-end}
.chat-in{flex:1;background:var(--card);border:1px solid var(--b);color:var(--bright);font-family:inherit;font-size:10px;padding:7px 9px;border-radius:3px;outline:none;resize:none;line-height:1.5;min-height:36px;max-height:100px}
.chat-in:focus{border-color:var(--cyan)}
.chat-in::placeholder{color:var(--muted)}
.chat-btn{font-family:inherit;font-size:9px;font-weight:700;letter-spacing:1px;padding:7px 12px;border-radius:3px;cursor:pointer;border:1px solid rgba(0,229,255,.3);color:var(--cyan);background:transparent;transition:all .15s;white-space:nowrap;flex-shrink:0;align-self:flex-end}
.chat-btn:hover{background:rgba(0,229,255,.1)}
.chat-btn:disabled{opacity:.3;cursor:not-allowed}

/* toast */
#toast{position:fixed;bottom:18px;right:18px;background:var(--panel);border:1px solid var(--b);border-radius:3px;padding:9px 14px;font-size:10px;color:var(--bright);opacity:0;transition:opacity .25s;z-index:10000;max-width:300px;pointer-events:none}
#toast.on{opacity:1}.tok{border-color:rgba(0,255,136,.4)!important;color:var(--green)!important}.terr{border-color:rgba(255,61,87,.4)!important;color:var(--red)!important}
</style>
</head>
<body>
<div id="toast"></div>
<div class="shell">
  <header class="hdr">
    <div class="logo">SAEL<em>-lite</em></div>
    <div class="hdr-mid">
      <span id="nbadge" class="badge b-dn">DEVNET</span>
      <span class="badge b-info" id="arc">0/3 AGENTS</span>
      <span class="badge b-info" id="txc">0 TXS</span>
      <span class="badge b-info" id="lup">connecting...</span>
    </div>
    <div class="hdr-r"><span class="badge b-live"><span class="pulse"></span>LIVE</span></div>
  </header>
  <div class="body">
    <!-- LEFT -->
    <div class="left">
      <div class="g-acts">
        <button class="btn-g g-spawn" onclick="apiAll('spawn')">SPAWN ALL</button>
        <button class="btn-g g-air"   onclick="apiAll('airdrop')">AIRDROP ALL</button>
        <button class="btn-g g-start" onclick="apiAll('start')">START ALL</button>
        <button class="btn-g g-stop"  onclick="apiAll('stop')">STOP ALL</button>
      </div>
      <div class="sec">
        <div class="sec-lbl">Agents</div>
        <div id="a-quant-agent"></div>
        <div id="a-liquidity-agent"></div>
        <div id="a-degen-agent"></div>
      </div>
      <div class="sec">
        <div class="sec-lbl">Live Prices</div>
        <div class="pg" id="prices"></div>
      </div>
    </div>

    <!-- CENTER -->
    <div class="ctr">
      <div class="tbar">
        <div class="dot dr"></div><div class="dot dy"></div><div class="dot dg"></div>
        <span class="ttitle">agent console</span>
        <div class="tabs">
          <div class="tab on" data-tab="term">TERMINAL</div>
          <div class="tab" data-tab="logs">LOGS</div>
          <div class="tab" data-tab="debates">DEBATES</div>
          <div class="tab" data-tab="evols">🧬 EVOLUTIONS</div>
        </div>
      </div>
      <div id="term"></div>
      <div id="tp-logs"   class="tp"></div>
      <div id="tp-debates" class="tp"></div>
      <div id="tp-evols"  class="tp"></div>
    </div>

    <!-- RIGHT: Chat -->
    <div class="rgt">
      <div class="chat-header">
        <div>
          <span class="chat-title">🤖 Control Chat</span>
          <span class="chat-sub">Talk naturally · agents self-repair · ask anything</span>
        </div>
        <div id="heal-indicator" class="heal-indicator">
          <span class="heal-dot"></span>REPAIRING
        </div>
      </div>
      <div class="quick-replies" id="quick-replies">
        <button class="qr" onclick="qr('how are all agents doing?')">agent status</button>
        <button class="qr" onclick="qr('start all agents')">start all</button>
        <button class="qr" onclick="qr('airdrop all agents')">airdrop all</button>
        <button class="qr" onclick="qr('stop everything')">stop all</button>
        <button class="qr" onclick="qr('what errors happened recently?')">recent errors</button>
        <button class="qr" onclick="qr('make degen more aggressive')">boost degen</button>
        <button class="qr" onclick="qr('why is quant not trading?')">debug quant</button>
        <button class="qr" onclick="qr('show me the last self-repair')">last repair</button>
      </div>
      <div id="chat-msgs"></div>
      <div class="chat-input-wrap">
        <textarea id="chat-in" class="chat-in" placeholder="start all agents
how is degen doing?
fix the airdrop
why did quant stop?" rows="2"></textarea>
        <button id="chat-btn" class="chat-btn" onclick="sendChat()">↑</button>
      </div>
    </div>
  </div>
</div>
<script>
// tab switching
let curTab = 'term';
document.querySelectorAll('.tab').forEach(t => {
  t.addEventListener('click', () => {
    curTab = t.dataset.tab;
    document.querySelectorAll('.tab').forEach(x => x.classList.toggle('on', x===t));
    document.getElementById('term').style.display = curTab==='term' ? 'block' : 'none';
    ['logs','debates','evols'].forEach(n => {
      const el = document.getElementById('tp-'+n);
      if (el) el.classList.toggle('on', curTab===n);
    });
    if (lastState) applyState(lastState);
  });
});

// terminal
const term = document.getElementById('term');
let autoScroll = true;
term.addEventListener('scroll', () => { autoScroll = term.scrollHeight - term.scrollTop - term.clientHeight < 40; });
function tline(raw) {
  const s = document.createElement('span');
  s.className = 'tl'; s.innerHTML = col(raw); term.appendChild(s);
  if (autoScroll) term.scrollTop = term.scrollHeight;
}
function col(t) {
  const e = t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  return e
    .replace(/\\[(quant-agent)\\]/g,'<span style="color:#00e5ff;font-weight:700">[$1]</span>')
    .replace(/\\[(liquidity-agent)\\]/g,'<span style="color:#e040fb;font-weight:700">[$1]</span>')
    .replace(/\\[(degen-agent)\\]/g,'<span style="color:#ff7043;font-weight:700">[$1]</span>')
    .replace(/\\[(Evolution)\\]/g,'<span style="color:#e040fb">[$1]</span>')
    .replace(/\\[(Registry)\\]/g,'<span style="color:#448aff">[$1]</span>')
    .replace(/\\[(UI)\\]/g,'<span style="color:#00ff88">[$1]</span>')
    .replace(/(✅[^\\n]{0,80})/g,'<span style="color:#00ff88">$1</span>')
    .replace(/(❌[^\\n]{0,80})/g,'<span style="color:#ff3d57">$1</span>')
    .replace(/(⚡[^\\n]{0,80})/g,'<span style="color:#ffd740">$1</span>')
    .replace(/(💤[^\\n]{0,80})/g,'<span style="color:#2d6070">$1</span>')
    .replace(/(🧬[^\\n]{0,80})/g,'<span style="color:#e040fb">$1</span>')
    .replace(/(PASSED)/g,'<span style="color:#00ff88;font-weight:700">$1</span>')
    .replace(/(REJECTED)/g,'<span style="color:#ff3d57;font-weight:700">$1</span>')
    .replace(/(SWAP [A-Z]+→[A-Z]+)/g,'<span style="color:#00e5ff;font-weight:700">$1</span>')
    .replace(/(https:\\/\\/solscan\\.io\\/tx\\/[^\\s<]+)/g,'<a href="$1" target="_blank" style="color:#00e5ff;text-decoration:underline">$1</a>');
}

// state
let lastState = null;
let txTotal = 0;
function rA(a) {
  const g = a.goal, gain = g?.progress?.pctGain??0, draw = g?.progress?.drawdownFromPeak??0;
  const bw = Math.min(100,Math.max(0,gain+50));
  const bc = draw>15?'d':draw>8?'w':'';
  const gc = gain>0?'var(--green)':gain<-5?'var(--red)':'var(--yellow)';
  const sw = a.sleepingUntil?'wake '+new Date(a.sleepingUntil).toLocaleTimeString():'—';
  const on = ['running','sleeping'].includes(a.status);
  const sp = a.spawned;
  return \`<div class="ac \${a.status}">
    <div class="ah"><span class="an">\${a.name}</span><span class="sp s\${a.status[0]}">\${a.status.toUpperCase()}</span></div>
    <div class="ab">\${a.balance.toFixed(4)} SOL</div>
    <div class="asts">
      <div>P&amp;L <span style="color:\${gc}">\${gain>=0?'+':''}\${gain.toFixed(1)}%</span></div>
      <div>Runs <span>\${a.runCount}</span></div>
      <div>Inbox <span style="color:\${a.inboxCount>0?'var(--orange)':'inherit'}">\${a.inboxCount}</span></div>
      <div>Next <span style="font-size:8px">\${sw}</span></div>
    </div>
    \${g?\`<div class="gb"><div class="gl">\${(g.objective||'').slice(0,46)}...</div><div class="gt"><div class="gf \${bc}" style="width:\${bw}%"></div></div></div>\`:''}
    \${a.lastExplorerUrl?\`<div class="txl" style="margin:3px 0"><a href="\${a.lastExplorerUrl}" target="_blank">🔗 last tx ↗</a></div>\`:''}
    <div class="lr">\${a.lastReasoning||'Waiting...'}</div>
    <div class="aa">
      <button class="btn bn-spawn"  onclick="api('spawn','\${a.name}')"   \${sp?'disabled':''}>SPAWN</button>
      <button class="btn bn-air"    onclick="api('airdrop','\${a.name}')" \${!sp?'disabled':''}>AIRDROP</button>
      <button class="btn bn-start"  onclick="api('start','\${a.name}')"   \${!sp||on?'disabled':''}>START</button>
      <button class="btn bn-stop"   onclick="api('stop','\${a.name}')"    \${!on?'disabled':''}>STOP</button>
    </div>
  </div>\`;
}
function rP(ps) {
  if(!ps?.length) return '<span style="color:var(--muted);font-size:9px">fetching...</span>';
  return ps.map(p=>{
    const f=p.usd<.01?p.usd.toFixed(8):p.usd<1?p.usd.toFixed(4):p.usd.toFixed(2);
    const c=p.change24h!=null?\`<div class="pc \${p.change24h>=0?'cp':'cn'}">\${p.change24h>=0?'+':''}\${p.change24h?.toFixed(1)}%</div>\`:'';
    return \`<div class="pi"><div class="pt">\${p.token}</div><div class="pv">$\${f}</div>\${c}</div>\`;
  }).join('');
}
function rL(e) {
  const t=new Date(e.timestamp).toLocaleTimeString('en',{hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const ev=(e.event||'').toUpperCase();
  const cls={approved:'ea',failed:'ef2',rejected:'ej'}[e.status]||'ek';
  const n=(e.reason||e.error||'').slice(0,55);
  return \`<div class="le"><span class="lt">\${t}</span><span class="la">\${e.agent}</span><span class="lev \${cls}">\${ev}</span><span class="lrr">\${n}</span></div>\`;
}
function rD(d) {
  const a=d.consensus?.action??'none';
  const det=a==='swap'?\`\${d.consensus.inputToken}→\${d.consensus.outputToken} \${d.consensus.amount}\`:a.toUpperCase();
  const t=new Date(d.completedAt).toLocaleTimeString();
  return \`<div class="di"><div class="ih"><span>DEBATE \${(d.id||'').slice(0,8)}</span><span>\${t}</span></div>
    <div class="con">\${det}</div>\${d.dissent?.length?\`<div class="dis">Dissent: \${d.dissent.join(', ')}</div>\`:''}
    <div class="ir">\${(d.moderatorReasoning||'').slice(0,130)}</div></div>\`;
}
function rE(e) {
  const t=new Date(e.healedAt).toLocaleTimeString();
  const files=(e.filesChanged||[]).join(', ')||'no files changed';
  return \`<div class="ei"><div class="ih"><span>\${e.agentName}</span><span>\${t}</span></div>
    <div class="\${e.resolved?'es':'ef'}">\${e.resolved?'✅':'❌'} \${e.resolved?'SELF-HEALED':'UNRESOLVED'}</div>
    <div class="ir" style="color:var(--dim)">Error: \${(e.error||'').slice(0,80)}</div>
    <div class="ir">Changed: \${files}</div>
    <div class="ir">\${(e.strategy||e.userMessage||'').slice(0,120)}</div></div>\`;
}
function applyState(s) {
  lastState = s;
  const nb = document.getElementById('nbadge');
  if(nb){nb.textContent=(s.network||'devnet').toUpperCase();nb.className='badge '+(s.network==='mainnet'?'b-mn':'b-dn');}
  for(const a of s.agents||[]){const el=document.getElementById('a-'+a.name);if(el)el.innerHTML=rA(a);}
  const running=(s.agents||[]).filter(a=>['running','sleeping'].includes(a.status)).length;
  document.getElementById('arc').textContent=running+'/3 AGENTS';
  const approved=(s.recentLogs||[]).filter(l=>l.status==='approved'&&(l.event==='swap'||l.event==='transfer')).length;
  if(approved>txTotal) txTotal=approved;
  document.getElementById('txc').textContent=txTotal+' TXS';
  document.getElementById('prices').innerHTML=rP(s.prices);
  document.getElementById('lup').textContent='updated '+new Date(s.lastUpdated).toLocaleTimeString();
  if(curTab==='logs'){const el=document.getElementById('tp-logs');if(el)el.innerHTML=(s.recentLogs||[]).slice(0,60).map(rL).join('');}
  if(curTab==='debates'){const el=document.getElementById('tp-debates');if(el)el.innerHTML=s.recentDebates?.length?s.recentDebates.map(rD).join(''):'<div style="color:var(--muted);font-size:10px">No debates yet.</div>';}
  if(curTab==='evols'){const el=document.getElementById('tp-evols');if(el)el.innerHTML=s.recentEvolutions?.length?s.recentEvolutions.map(rE).join(''):'<div style="color:var(--muted);font-size:10px">No evolutions yet.</div>';}
}

// ── SSE ───────────────────────────────────────────────────────────────────────
let es;
function connect(){
  es=new EventSource('/stream');
  es.addEventListener('state',e=>{ applyState(JSON.parse(e.data)); });
  es.addEventListener('terminal',e=>{ tline(JSON.parse(e.data)); });
  es.addEventListener('chat',e=>{
    const msg=JSON.parse(e.data);
    const text = msg.text || '';
    let cls = 'msg-info';
    if (msg.isError) cls = 'msg-error';
    else if (text.includes('✅')||text.includes('Fixed')||text.includes('fixed')||text.includes('resolved')) cls = 'msg-ok';
    else if (text.includes('🧬')||text.includes('📖')||text.includes('✏️')||text.includes('🔍')||text.includes('Repair')||text.includes('repair')||text.includes('Reading')||text.includes('Writing')) cls = 'msg-heal';
    // Show/hide heal indicator
    const hi = document.getElementById('heal-indicator');
    if (hi) {
      if (cls==='msg-heal') { hi.classList.add('active'); clearTimeout(window._ht); window._ht=setTimeout(()=>hi.classList.remove('active'),8000); }
      else if (cls==='msg-ok'||cls==='msg-error') { clearTimeout(window._ht); hi.classList.remove('active'); }
    }
    const a = msg.from||'system';
    const fl = a.includes('quant')?'quant':a.includes('liq')?'liquidity':a.includes('degen')?'degen':'system';
    const fc = a.includes('quant')?'from-quant':a.includes('liq')?'from-liquidity':a.includes('degen')?'from-degen':'from-system';
    addMsg('agent', text, fl, fc, cls);
  });
  es.onerror=()=>{document.getElementById('lup').textContent='reconnecting...';setTimeout(connect,3000);};
}
connect();

// ── API button helpers ────────────────────────────────────────────────────────
async function api(action, agent) {
  try {
    const r=await fetch('/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({agent})});
    const d=await r.json();
    const rs=d.results||[d];
    const ok=rs.every(x=>x.ok);
    const msg=rs.map(x=>x.msg).join(' · ');
    // If failed, healer is already working — show heal-style message not error
    addMsg('agent', msg, 'system', 'from-system', ok?'msg-ok':'msg-heal');
  } catch(e){ addMsg('agent','Error: '+e.message,'system','from-system','msg-error'); }
}
async function apiAll(action){ await api(action,'all'); }
function qr(text){ document.getElementById('chat-in').value=text; sendChat(); }

// ── Chat ──────────────────────────────────────────────────────────────────────
const chatMsgs = document.getElementById('chat-msgs');
const chatIn   = document.getElementById('chat-in');
let chatBusy   = false;

function addMsg(role, text, fromLabel, fromCls, extraCls='') {
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-'+role+' '+extraCls;
  const time = new Date().toLocaleTimeString('en',{hour:'2-digit',minute:'2-digit',hour12:false});
  const safe = text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const linked = safe
    .replace(/(https:\/\/solscan\.io\/[^\s&]+)/g,'<a href="$1" target="_blank" style="color:var(--cyan);text-decoration:underline">view on Solscan ↗</a>')
    .replace(/(✅[^\n]{0,70})/g,'<span style="color:var(--green)">$1</span>')
    .replace(/(❌[^\n]{0,70})/g,'<span style="color:var(--red)">$1</span>')
    .replace(/(🧬[^\n]{0,70})/g,'<span style="color:var(--mag)">$1</span>')
    .replace(/(📖[^\n]{0,50})/g,'<span style="color:var(--dim)">$1</span>')
    .replace(/(✏️[^\n]{0,50})/g,'<span style="color:var(--cyan)">$1</span>')
    .replace(/\n/g,'<br>');
  const meta = role==='user' ? '' : \`<div class="msg-meta"><span class="msg-from \${fromCls}">\${fromLabel}</span><span style="margin-left:4px">\${time}</span></div>\`;
  wrap.innerHTML = meta + \`<div class="msg-bubble">\${linked}</div>\`;
  chatMsgs.appendChild(wrap);
  chatMsgs.scrollTop = chatMsgs.scrollHeight;
}

function showTyping() {
  const el = document.createElement('div');
  el.id = 'typing'; el.className = 'msg msg-agent typing-wrap';
  el.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
  chatMsgs.appendChild(el);
  chatMsgs.scrollTop = chatMsgs.scrollHeight;
}
function hideTyping() { document.getElementById('typing')?.remove(); }

async function sendChat() {
  const text = chatIn.value.trim();
  if (!text || chatBusy) return;
  chatIn.value = '';
  chatIn.style.height = '';
  chatBusy = true;
  document.getElementById('chat-btn').disabled = true;

  addMsg('user', text, '', '', '');
  showTyping();

  try {
    const r = await fetch('/api/chat', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ message: text })
    });
    const d = await r.json();
    hideTyping();
    if (d.text) addMsg('agent', d.text, 'system', 'from-system', d.isError?'msg-error':'msg-ok');
  } catch(e) {
    hideTyping();
    addMsg('agent', 'Could not reach server: '+e.message, 'system', 'from-system', 'msg-error');
  }

  chatBusy = false;
  document.getElementById('chat-btn').disabled = false;
  chatIn.focus();
}

// Auto-resize textarea
chatIn.addEventListener('input', () => {
  chatIn.style.height = 'auto';
  chatIn.style.height = Math.min(chatIn.scrollHeight, 100) + 'px';
});

// Enter to send (Shift+Enter for newline)
chatIn.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
});

// ── Toast ─────────────────────────────────────────────────────────────────────
let tt;
function toast(msg,cls){
  const el=document.getElementById('toast');
  el.textContent=msg;el.className='on '+(cls||'');
  clearTimeout(tt);tt=setTimeout(()=>{el.className='';},4000);
}

// ── Boot ──────────────────────────────────────────────────────────────────────
tline('[SAEL-lite] Control room online — auto-bootstrapping agents...');
tline('[SAEL-lite] Spawning wallets 2192 airdroping SOL 2192 starting agents. Watch the terminal.');
addMsg('agent', "What\'s up. I\'m watching all three agents — if something breaks I\'ll try to fix it, and tell you what happened.\n\nJust talk normally. \"start all\", \"how\'s degen\", \"fix the airdrop\", whatever.", 'system', 'from-system', '');
</script>
</body>
</html>`;

// ─── Export ───────────────────────────────────────────────────────────────────

// ─── Auto-bootstrap: spawn → airdrop → start all agents on server start ──────
// Agents also self-airdrop when balance drops below LOW_BALANCE_THRESHOLD

const LOW_BALANCE_THRESHOLD = 0.15; // SOL — agents top themselves up below this
const airdropCooldown = new Map<AgentName, number>(); // prevent hammering faucet

async function autoBootstrap(): Promise<void> {
  if (getNetwork() === "mainnet") {
    console.log("[bootstrap] Mainnet detected — skipping auto-airdrop. Agents will use existing balances.");
  }

  console.log("[bootstrap] 🚀 Auto-bootstrapping all agents...");

  for (const name of VALID) {
    // 1. Spawn if not already spawned
    if (!vaultExists(name)) {
      const result = await doSpawn(name);
      console.log(`[bootstrap] ${result.ok ? "✅" : "❌"} Spawn ${name}: ${result.msg}`);
      if (!result.ok) continue;
    } else {
      console.log(`[bootstrap] ✅ ${name} already spawned`);
    }

    // 2. Airdrop if on devnet and balance is low
    if (getNetwork() === "devnet") {
      try {
        const w = new AgentWallet(name, getPassword(name), getRpcUrl(), getNetwork());
        const balance = await w.getBalance();
        if (balance < LOW_BALANCE_THRESHOLD) {
          console.log(`[bootstrap] 💧 ${name} balance ${balance.toFixed(3)} SOL — requesting airdrop...`);
          const result = await doAirdrop(name);
          console.log(`[bootstrap] ${result.ok ? "✅" : "⚠"} Airdrop ${name}: ${result.msg}`);
        } else {
          console.log(`[bootstrap] 💰 ${name} has ${balance.toFixed(3)} SOL — skipping airdrop`);
        }
      } catch (e) {
        console.log(`[bootstrap] ⚠ Balance check failed for ${name}: ${e}`);
      }
    }

    // 3. Register + start
    const result = await doStart(name);
    console.log(`[bootstrap] ${result.ok ? "✅" : "❌"} Start ${name}: ${result.msg}`);
  }

  console.log("[bootstrap] ✅ All agents bootstrapped. Watching for low balances...\n");
}

/** Low-balance watcher — runs every 5 minutes, re-airdrops agents that run dry */
async function watchBalances(): Promise<void> {
  if (getNetwork() === "mainnet") return; // no auto-airdrop on mainnet
  for (const name of VALID) {
    if (!vaultExists(name)) continue;
    const lastAttempt = airdropCooldown.get(name) ?? 0;
    if (Date.now() - lastAttempt < 5 * 60 * 1000) continue; // 5-min cooldown per agent
    try {
      const w = new AgentWallet(name, getPassword(name), getRpcUrl(), getNetwork());
      const balance = await w.getBalance();
      if (balance < LOW_BALANCE_THRESHOLD) {
        console.log(`[balance-watch] 💧 ${name} balance ${balance.toFixed(3)} SOL — auto top-up...`);
        airdropCooldown.set(name, Date.now());
        const result = await doAirdrop(name);
        console.log(`[balance-watch] ${result.ok ? "✅" : "⚠"} ${name}: ${result.msg}`);
      }
    } catch {}
  }
}

export function startDashboard(): void {
  server.listen(PORT, async () => {
    _origLog(`\n╔══════════════════════════════════════════════╗`);
    _origLog(`║  SAEL-lite Control Room                      ║`);
    _origLog(`║  Open: http://localhost:${PORT}                   ║`);
    _origLog(`║  Network: ${getNetwork().padEnd(34)}║`);
    _origLog(`║  Mode: FULLY AUTONOMOUS                      ║`);
    _origLog(`╚══════════════════════════════════════════════╝\n`);

    // Auto-bootstrap in background (don't block server startup)
    autoBootstrap().catch(e => console.error("[bootstrap] Error:", e));

    // Watch balances every 5 minutes — agents top up automatically
    setInterval(() => watchBalances().catch(() => {}), 5 * 60 * 1000);
  });
}
