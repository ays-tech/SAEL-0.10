import { Keypair } from "@solana/web3.js";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { AgentName } from "../types";

const VAULT_DIR = path.resolve(__dirname, "../vaults");
const ALGORITHM = "aes-256-gcm";
const KEY_LEN = 32;
const SALT_LEN = 32;
const IV_LEN = 12;

interface VaultFile {
  salt: string;   // hex
  iv: string;     // hex
  tag: string;    // hex
  data: string;   // hex — encrypted secret key bytes
}

export class VaultManager {
  private vaultPath: string;
  private password: string;

  constructor(agentName: AgentName, password: string) {
    if (!fs.existsSync(VAULT_DIR)) fs.mkdirSync(VAULT_DIR, { recursive: true });
    this.vaultPath = path.join(VAULT_DIR, `${agentName}.vault`);
    this.password = password;
  }

  vaultExists(): boolean {
    return fs.existsSync(this.vaultPath);
  }

  async saveKeypair(keypair: Keypair): Promise<void> {
    const salt = crypto.randomBytes(SALT_LEN);
    const iv = crypto.randomBytes(IV_LEN);
    const key = crypto.scryptSync(this.password, salt, KEY_LEN);

    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    const secretBytes = Buffer.from(keypair.secretKey);
    const encrypted = Buffer.concat([
      cipher.update(secretBytes),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();

    const vault: VaultFile = {
      salt: salt.toString("hex"),
      iv: iv.toString("hex"),
      tag: tag.toString("hex"),
      data: encrypted.toString("hex"),
    };

    fs.writeFileSync(this.vaultPath, JSON.stringify(vault, null, 2), "utf8");
  }

  async loadKeypair(): Promise<Keypair> {
    if (!this.vaultExists()) {
      throw new Error(`Vault not found: ${this.vaultPath}. Run 'sael spawn' first.`);
    }

    const vault: VaultFile = JSON.parse(fs.readFileSync(this.vaultPath, "utf8"));

    const salt = Buffer.from(vault.salt, "hex");
    const iv = Buffer.from(vault.iv, "hex");
    const tag = Buffer.from(vault.tag, "hex");
    const encrypted = Buffer.from(vault.data, "hex");

    const key = crypto.scryptSync(this.password, salt, KEY_LEN);

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);

    let decrypted: Buffer;
    try {
      decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    } catch {
      throw new Error(`Failed to decrypt vault for agent. Wrong password?`);
    }

    return Keypair.fromSecretKey(new Uint8Array(decrypted));
  }
}
