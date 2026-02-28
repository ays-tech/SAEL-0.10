/**
 * engine/MessageBus.ts
 *
 * Persistent agent-to-agent messaging.
 * Each agent has an inbox stored to disk.
 * Agents read their inbox on wake, act on messages, then clear them.
 *
 * The LLM decides which messages to send — not hardcoded rules.
 * Signals: BULLISH, BEARISH, ALERT, NEWS, PRICE_DATA, OPPORTUNITY,
 *          RISK_WARNING, STATUS, WAKE, SLEEP
 */

import * as fs from "fs";
import * as path from "path";
import { v4 as uuidv4 } from "uuid";
import chalk from "chalk";
import { AgentName, AgentMessage, OutboundMessage, SignalType } from "../types";
import { logger } from "../logs/Logger";

const INBOX_DIR = path.resolve(__dirname, "../memory/inboxes");

export class MessageBus {
  constructor() {
    if (!fs.existsSync(INBOX_DIR)) fs.mkdirSync(INBOX_DIR, { recursive: true });
  }

  // ── Send ──────────────────────────────────────────────────────────────────

  send(from: AgentName, outbound: OutboundMessage): void {
    const message: AgentMessage = {
      id:      uuidv4(),
      from,
      to:      outbound.to,
      signal:  outbound.signal,
      data:    outbound.data,
      sentAt:  new Date().toISOString(),
      read:    false,
    };

    if (outbound.to === "broadcast") {
      const ALL: AgentName[] = ["quant-agent", "liquidity-agent", "degen-agent"];
      for (const recipient of ALL) {
        if (recipient === from) continue; // don't send to self
        this._writeToInbox(recipient, message);
      }
      console.log(chalk.gray(`  [MessageBus] ${from} → broadcast: ${outbound.signal}`));
    } else {
      this._writeToInbox(outbound.to, message);
      console.log(chalk.gray(`  [MessageBus] ${from} → ${outbound.to}: ${outbound.signal}`));
    }

    logger.info({
      agent:  from,
      event:  "message_sent",
      status: "sent",
      reason: `${outbound.signal} → ${outbound.to}`,
    });
  }

  sendMany(from: AgentName, outbounds: OutboundMessage[]): void {
    for (const msg of outbounds) this.send(from, msg);
  }

  // ── Read inbox ────────────────────────────────────────────────────────────

  readInbox(agent: AgentName): AgentMessage[] {
    const inboxPath = this._inboxPath(agent);
    if (!fs.existsSync(inboxPath)) return [];

    try {
      const messages: AgentMessage[] = JSON.parse(fs.readFileSync(inboxPath, "utf8"));
      const unread = messages.filter((m) => !m.read);

      if (unread.length > 0) {
        console.log(chalk.gray(`  [MessageBus] ${agent} inbox: ${unread.length} unread message(s)`));
        for (const m of unread) {
          console.log(chalk.gray(`    ← ${m.from}: ${m.signal} — ${JSON.stringify(m.data).slice(0, 80)}`));
          logger.info({ agent, event: "message_received", status: "received", reason: `${m.signal} from ${m.from}` });
        }
      }

      return unread;
    } catch {
      return [];
    }
  }

  /** Mark all messages in inbox as read and clear */
  clearInbox(agent: AgentName): void {
    const inboxPath = this._inboxPath(agent);
    if (fs.existsSync(inboxPath)) {
      fs.writeFileSync(inboxPath, "[]", "utf8");
    }
  }

  /** Peek at inbox count without marking read */
  inboxCount(agent: AgentName): number {
    const inboxPath = this._inboxPath(agent);
    if (!fs.existsSync(inboxPath)) return 0;
    try {
      const messages: AgentMessage[] = JSON.parse(fs.readFileSync(inboxPath, "utf8"));
      return messages.filter((m) => !m.read).length;
    } catch {
      return 0;
    }
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  private _writeToInbox(recipient: AgentName, message: AgentMessage): void {
    const inboxPath = this._inboxPath(recipient);
    let existing: AgentMessage[] = [];

    if (fs.existsSync(inboxPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(inboxPath, "utf8"));
      } catch { existing = []; }
    }

    // Keep last 20 messages per inbox — prevents unbounded growth
    existing.push(message);
    const trimmed = existing.slice(-20);
    fs.writeFileSync(inboxPath, JSON.stringify(trimmed, null, 2), "utf8");
  }

  private _inboxPath(agent: AgentName): string {
    return path.join(INBOX_DIR, `${agent}.inbox.json`);
  }
}

// Singleton — shared across the process
export const messageBus = new MessageBus();
