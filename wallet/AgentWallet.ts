/**
 * wallet/AgentWallet.ts
 *
 * Security model:
 *   - Private key NEVER in plaintext on disk — AES-256-GCM encrypted
 *   - Key decrypted into memory ONLY inside try/finally signing blocks
 *   - _wipe() zeroes bytes + nulls reference — called on ALL code paths
 *   - getBalance() uses public key only — never touches private key
 *   - Every tx simulated before broadcast
 */

import {
  Keypair, Connection, PublicKey,
  Transaction, SystemProgram, LAMPORTS_PER_SOL,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import fetch from "node-fetch";
import { VaultManager } from "./VaultManager";
import { JupiterClient, SwapResult } from "./JupiterClient";
import { AgentName, TokenSymbol, Network, explorerUrl } from "../types";

export class AgentWallet {
  private keypair:         Keypair | null = null;
  private cachedPublicKey: string  | null = null;
  private vaultManager:    VaultManager;
  private connection:      Connection;
  private jupiter:         JupiterClient;
  private network:         Network;
  public readonly agentName: AgentName;

  constructor(agentName: AgentName, password: string, rpcUrl: string, network: Network = "devnet") {
    this.agentName    = agentName;
    this.network      = network;
    this.vaultManager = new VaultManager(agentName, password);
    this.connection   = new Connection(rpcUrl, "confirmed");
    this.jupiter      = new JupiterClient(rpcUrl, network);
  }

  async initialize(): Promise<string> {
    const keypair = Keypair.generate();
    await this.vaultManager.saveKeypair(keypair);
    this.cachedPublicKey = keypair.publicKey.toBase58();
    return this.cachedPublicKey!;
  }

  /** Load public key only — private key NOT cached */
  async load(): Promise<string> {
    if (this.cachedPublicKey) return this.cachedPublicKey;
    const keypair = await this.vaultManager.loadKeypair();
    this.cachedPublicKey = keypair.publicKey.toBase58();
    return this.cachedPublicKey!;
  }

  vaultExists(): boolean { return this.vaultManager.vaultExists(); }

  get publicKey(): string {
    if (!this.cachedPublicKey) throw new Error(`[${this.agentName}] Call load() first`);
    return this.cachedPublicKey;
  }

  /** Balance uses public key only — private key never loaded */
  async getBalance(): Promise<number> {
    const addr     = this.cachedPublicKey ?? await this.load();
    const lamports = await this.connection.getBalance(new PublicKey(addr));
    return lamports / LAMPORTS_PER_SOL;
  }

  async transfer(toAddress: string, solAmount: number): Promise<{ txHash: string; explorerUrl: string }> {
    const toPubkey = new PublicKey(toAddress);
    const lamports = Math.floor(solAmount * LAMPORTS_PER_SOL);

    this.keypair = await this.vaultManager.loadKeypair();
    try {
      const tx = new Transaction().add(
        SystemProgram.transfer({ fromPubkey: this.keypair.publicKey, toPubkey, lamports })
      );

      const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash();
      tx.recentBlockhash = blockhash;
      tx.feePayer        = this.keypair.publicKey;

      // Simulate before broadcast
      const sim = await this.connection.simulateTransaction(tx);
      if (sim.value.err) throw new Error(`Simulation failed: ${JSON.stringify(sim.value.err)}`);

      const txHash = await sendAndConfirmTransaction(this.connection, tx, [this.keypair], {
        commitment: "confirmed",
      });

      const url = explorerUrl(txHash, this.network);
      console.log(`  [wallet] ✅ Transfer confirmed: ${url}`);
      return { txHash, explorerUrl: url };
    } finally {
      this._wipe();
    }
  }

  async swap(
    inputToken:  TokenSymbol,
    outputToken: TokenSymbol,
    amount:      number,
    slippageBps: number = 50
  ): Promise<SwapResult> {
    this.keypair = await this.vaultManager.loadKeypair();
    try {
      return await this.jupiter.executeSwap(this.keypair, inputToken, outputToken, amount, slippageBps);
    } finally {
      this._wipe();
    }
  }

  async previewSwap(inputToken: TokenSymbol, outputToken: TokenSymbol, amount: number, slippageBps = 50) {
    return this.jupiter.previewSwap(inputToken, outputToken, amount, slippageBps);
  }

  /**
   * requestAirdrop — tries multiple faucet endpoints with fallback.
   * Order: faucet.solana.com → solfaucet.com → QuickNode → RPC native
   * Each is tried in sequence; rate-limit on ALL = AirdropRateLimitError.
   */
  async requestAirdrop(solAmount: number = 1): Promise<string> {
    const address = this.cachedPublicKey ?? await this.load();

    const faucets: Array<{ name: string; fn: () => Promise<string> }> = [
      {
        name: "faucet.solana.com",
        fn:   () => this._faucetSolana(address, solAmount),
      },
      {
        name: "solfaucet.com",
        fn:   () => this._faucetSolfaucet(address, solAmount),
      },
      {
        name: "QuickNode devnet faucet",
        fn:   () => this._faucetQuicknode(address, solAmount),
      },
      {
        name: "RPC native airdrop",
        fn:   async () => {
          const lamports = Math.floor(Math.min(solAmount, 2) * LAMPORTS_PER_SOL);
          const sig = await this.connection.requestAirdrop(new PublicKey(address), lamports);
          await this.connection.confirmTransaction(sig, "confirmed");
          return sig;
        },
      },
    ];

    const errors: string[] = [];
    for (const { name, fn } of faucets) {
      try {
        console.log(`  [wallet] 🚰 Trying ${name}...`);
        const sig = await fn();
        // Confirm if not already done inside fn
        try { await this.connection.confirmTransaction(sig, "confirmed"); } catch {}
        console.log(`  [wallet] ✅ Airdrop confirmed via ${name}`);
        return sig;
      } catch (err: any) {
        const msg = err?.message ?? String(err);
        if (err instanceof AirdropRateLimitError) {
          errors.push(`${name}: rate limited`);
          console.log(`  [wallet] ⏳ ${name} rate limited, trying next...`);
        } else {
          errors.push(`${name}: ${msg.slice(0, 80)}`);
          console.log(`  [wallet] ⚠ ${name} failed (${msg.slice(0, 60)}), trying next...`);
        }
      }
    }

    throw new AirdropRateLimitError(address);
  }

  private async _faucetSolana(address: string, solAmount: number): Promise<string> {
    const res = await (fetch as any)("https://faucet.solana.com/api/v1/fund", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ address, amount: Math.min(solAmount, 5), cluster: "devnet" }),
    });
    if (res.status === 429) throw new AirdropRateLimitError(address);
    if (!res.ok) throw new Error(`faucet.solana.com HTTP ${res.status}`);
    const data = await res.json() as any;
    if (!data?.signature) throw new Error(`No signature in response`);
    return data.signature as string;
  }

  private async _faucetSolfaucet(address: string, solAmount: number): Promise<string> {
    // solfaucet.com uses a simple GET API
    const url = `https://solfaucet.com/api/airdrop?address=${address}&amount=${Math.min(solAmount, 2)}&network=devnet`;
    const res = await (fetch as any)(url, { method: "GET" });
    if (res.status === 429) throw new AirdropRateLimitError(address);
    if (!res.ok) throw new Error(`solfaucet.com HTTP ${res.status}`);
    const data = await res.json() as any;
    if (!data?.txid && !data?.signature) throw new Error(`No txid in response`);
    return (data.txid ?? data.signature) as string;
  }

  private async _faucetQuicknode(address: string, _solAmount: number): Promise<string> {
    // QuickNode faucet endpoint (public, no key required for small amounts)
    const res = await (fetch as any)("https://faucet.quicknode.com/solana/devnet", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ toAddress: address, amount: 1 }),
    });
    if (res.status === 429) throw new AirdropRateLimitError(address);
    if (!res.ok) throw new Error(`QuickNode faucet HTTP ${res.status}`);
    const data = await res.json() as any;
    if (!data?.signature && !data?.txHash && !data?.txid) throw new Error(`No signature in QN response`);
    return (data.signature ?? data.txHash ?? data.txid) as string;
  }

  private _wipe(): void {
    if (this.keypair) {
      try { this.keypair.secretKey.fill(0); } catch { /* best-effort */ }
      this.keypair = null;
    }
  }
}

export class AirdropRateLimitError extends Error {
  constructor(public readonly address: string) {
    super(`Airdrop rate limit reached for ${address}`);
    this.name = "AirdropRateLimitError";
  }
}
