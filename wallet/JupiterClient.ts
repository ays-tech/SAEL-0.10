/**
 * wallet/JupiterClient.ts
 *
 * Jupiter v6 aggregator integration.
 * Works on both devnet and mainnet — token mints switch via getTokens().
 *
 * Devnet note: only SOL↔USDC has reliable liquidity on devnet.
 * Mainnet: full liquidity across all supported tokens.
 */

import fetch from "node-fetch";
import {
  Connection,
  Keypair,
  VersionedTransaction,
} from "@solana/web3.js";
import { Network, TokenSymbol, getTokens, explorerUrl } from "../types";

const JUPITER_QUOTE_URL = "https://quote-api.jup.ag/v6/quote";
const JUPITER_SWAP_URL  = "https://quote-api.jup.ag/v6/swap";

export const TOKEN_DECIMALS: Record<TokenSymbol, number> = {
  SOL:  9,
  USDC: 6,
  USDT: 6,
  BONK: 5,
};

export interface QuoteResult {
  inputMint:      string;
  outputMint:     string;
  inAmount:       string;
  outAmount:      string;
  outAmountHuman: number;
  priceImpactPct: number;
  slippageBps:    number;
  routePlan:      string[];
  quoteResponse:  unknown;
}

export interface SwapResult {
  txHash:         string;
  explorerUrl:    string;
  inputAmount:    number;
  outputAmount:   number;
  inputToken:     TokenSymbol;
  outputToken:    TokenSymbol;
  priceImpactPct: number;
}

export class JupiterClient {
  private connection: Connection;
  private network:    Network;

  constructor(rpcUrl: string, network: Network = "devnet") {
    this.connection = new Connection(rpcUrl, "confirmed");
    this.network    = network;
  }

  async getQuote(
    inputToken:  TokenSymbol,
    outputToken: TokenSymbol,
    humanAmount: number,
    slippageBps: number = 50
  ): Promise<QuoteResult> {
    const tokens     = getTokens(this.network);
    const inputMint  = tokens[inputToken];
    const outputMint = tokens[outputToken];
    const inAmount   = Math.floor(humanAmount * Math.pow(10, TOKEN_DECIMALS[inputToken]));

    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount:           String(inAmount),
      slippageBps:      String(slippageBps),
      onlyDirectRoutes: "false",
    });

    const res = await fetch(`${JUPITER_QUOTE_URL}?${params}`, {
      headers: { Accept: "application/json" },
    });

    if (!res.ok) {
      const text = await res.text();
      if (res.status === 400 && text.includes("COULD_NOT_FIND_ANY_ROUTE")) {
        throw new NoRouteError(inputToken, outputToken, this.network);
      }
      throw new Error(`Jupiter quote ${res.status}: ${text}`);
    }

    const quote       = await res.json() as any;
    const outDecimals = TOKEN_DECIMALS[outputToken];

    return {
      inputMint,
      outputMint,
      inAmount:       String(inAmount),
      outAmount:      quote.outAmount,
      outAmountHuman: Number(quote.outAmount) / Math.pow(10, outDecimals),
      priceImpactPct: parseFloat(quote.priceImpactPct ?? "0"),
      slippageBps,
      routePlan: (quote.routePlan ?? []).map((s: any) => s?.swapInfo?.label ?? "unknown"),
      quoteResponse: quote,
    };
  }

  async previewSwap(
    inputToken:  TokenSymbol,
    outputToken: TokenSymbol,
    humanAmount: number,
    slippageBps: number = 50
  ): Promise<QuoteResult> {
    return this.getQuote(inputToken, outputToken, humanAmount, slippageBps);
  }

  async executeSwap(
    keypair:     Keypair,
    inputToken:  TokenSymbol,
    outputToken: TokenSymbol,
    humanAmount: number,
    slippageBps: number = 50
  ): Promise<SwapResult> {
    // 1. Get quote
    const quote = await this.getQuote(inputToken, outputToken, humanAmount, slippageBps);

    console.log(
      `  [jupiter] ${humanAmount} ${inputToken} → ~${quote.outAmountHuman.toFixed(4)} ${outputToken}` +
      ` | impact: ${quote.priceImpactPct.toFixed(3)}% | route: ${quote.routePlan.slice(0,3).join("→")}`
    );

    if (quote.priceImpactPct > 5) throw new HighPriceImpactError(quote.priceImpactPct);

    // 2. Build swap transaction
    const swapRes = await fetch(JUPITER_SWAP_URL, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse:             quote.quoteResponse,
        userPublicKey:             keypair.publicKey.toBase58(),
        wrapAndUnwrapSol:          true,
        dynamicComputeUnitLimit:   true,
        prioritizationFeeLamports: "auto",
      }),
    });

    if (!swapRes.ok) {
      throw new Error(`Jupiter swap tx ${swapRes.status}: ${await swapRes.text()}`);
    }

    const { swapTransaction } = await swapRes.json() as any;

    // 3. Sign & broadcast
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
    tx.sign([keypair]);

    const txHash = await this.connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      maxRetries:    3,
    });

    // 4. Confirm with blockhash
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash();
    await this.connection.confirmTransaction(
      { signature: txHash, blockhash, lastValidBlockHeight },
      "confirmed"
    );

    const txUrl = explorerUrl(txHash, this.network);
    console.log(`  [jupiter] ✅ Confirmed: ${txUrl}`);

    return {
      txHash,
      explorerUrl:    txUrl,
      inputAmount:    Number(quote.inAmount)  / Math.pow(10, TOKEN_DECIMALS[inputToken]),
      outputAmount:   Number(quote.outAmount) / Math.pow(10, TOKEN_DECIMALS[outputToken]),
      inputToken,
      outputToken,
      priceImpactPct: quote.priceImpactPct,
    };
  }
}

export class NoRouteError extends Error {
  constructor(input: string, output: string, network: Network) {
    super(
      `No Jupiter route: ${input} → ${output} on ${network}. ` +
      (network === "devnet" ? "Devnet liquidity is limited — try SOL ↔ USDC only." : "Try a different pair.")
    );
    this.name = "NoRouteError";
  }
}

export class HighPriceImpactError extends Error {
  constructor(public readonly pct: number) {
    super(`Price impact too high: ${pct.toFixed(2)}% (max 5%). Swap blocked.`);
    this.name = "HighPriceImpactError";
  }
}
