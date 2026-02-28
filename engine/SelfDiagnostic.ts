import * as fs from "fs";
import * as path from "path";
import {
  AgentName,
  AgentMemory,
  DiagnosticState,
  LogEntry,
  PastAction,
} from "../types";

const ROOT_DIR   = path.resolve(__dirname, "..");
const MEMORY_DIR = path.join(ROOT_DIR, "memory");
const LOG_DIR    = path.join(ROOT_DIR, "logs");
const DIAG_DIR   = path.join(MEMORY_DIR, "diagnostics");

export class SelfDiagnostic {
  private agent: AgentName;
  private state: DiagnosticState;

  constructor(agent: AgentName) {
    this.agent = agent;
    this.state = this.computeState();
  }

  private computeState(): DiagnosticState {
    const base: DiagnosticState = {
      routeErrors:      0,
      policyRejects:    {},
      newsFailures:     0,
      llmCorrections:   0,
      noActionStreak:   0,
      lastDiagnosticAt: new Date().toISOString(),
    };

    this.fromMemory(base);
    this.fromLogs(base);
    this.persist(base);

    return base;
  }

  private fromMemory(state: DiagnosticState): void {
    try {
      const memPath = path.join(MEMORY_DIR, `${this.agent}.json`);
      if (!fs.existsSync(memPath)) return;

      const raw = JSON.parse(fs.readFileSync(memPath, "utf8")) as AgentMemory;

      // Current no-action streak: consecutive "none" actions from most recent backwards
      let streak = 0;
      for (const a of raw.pastActions as PastAction[]) {
        if (a.action === "none") streak++;
        else break;
      }
      state.noActionStreak = streak;

      // Policy rejects per action type
      const rejects: Record<string, number> = {};
      for (const a of raw.pastActions as PastAction[]) {
        if (a.policyCheck === "failed") {
          const key = a.action;
          rejects[key] = (rejects[key] ?? 0) + 1;
        }
      }
      state.policyRejects = rejects;
    } catch {
      // best-effort diagnostics; failures should never crash CLI
    }
  }

  private fromLogs(state: DiagnosticState): void {
    try {
      if (!fs.existsSync(LOG_DIR)) return;
      const files = fs
        .readdirSync(LOG_DIR)
        .filter((f: string) => f.endsWith(".log.json"));

      let routeErrors = 0;

      for (const file of files) {
        const full = path.join(LOG_DIR, file);
        let entries: LogEntry[] = [];
        try {
          entries = JSON.parse(fs.readFileSync(full, "utf8")) as LogEntry[];
        } catch {
          continue;
        }

        for (const e of entries) {
          if (e.agent !== this.agent) continue;

          // Swap route errors (Jupiter "no route" etc.)
          const msg = (e.error || e.reason || "").toLowerCase();
          if (
            e.event === "swap" &&
            e.status === "failed" &&
            (msg.includes("no jupiter route") ||
              msg.includes("could_not_find_any_route") ||
              msg.includes("no route"))
          ) {
            routeErrors++;
          }
        }
      }

      state.routeErrors = routeErrors;
    } catch {
      // ignore — diagnostics are advisory only
    }
  }

  private persist(state: DiagnosticState): void {
    try {
      fs.mkdirSync(DIAG_DIR, { recursive: true });
      const outPath = path.join(DIAG_DIR, `${this.agent}.json`);
      fs.writeFileSync(outPath, JSON.stringify(state, null, 2), "utf8");
    } catch {
      // persistence is best-effort; never crash
    }
  }

  getState(): DiagnosticState {
    return this.state;
  }
}

