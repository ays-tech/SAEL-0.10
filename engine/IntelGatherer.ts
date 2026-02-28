/**
 * engine/IntelGatherer.ts
 *
 * Gathers real-world intelligence for agents on each wake cycle:
 *   - Live crypto prices (CoinGecko free API)
 *   - Crypto news headlines (CryptoPanic free API + RSS fallback)
 *   - On-chain balance for the agent's own wallet
 *
 * All data is packaged into IntelContext and fed directly to the LLM.
 * The LLM reads the intel and makes its own decisions — no hardcoded rules.
 */

import fetch from "node-fetch";
import { Connection, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { IntelContext, PriceSnapshot, NewsItem, TokenSymbol, AgentMessage } from "../types";

const COINGECKO_URL  = "https://api.coingecko.com/api/v3/simple/price";
const CRYPTOPANIC_URL = "https://cryptopanic.com/api/free/v1/posts/";

// CoinGecko IDs for each token
const GECKO_IDS: Record<TokenSymbol, string> = {
  SOL:  "solana",
  USDC: "usd-coin",
  USDT: "tether",
  BONK: "bonk",
};

// RSS feeds as news fallback (no API key needed)
const CRYPTO_RSS_FEEDS = [
  "https://cointelegraph.com/rss",
  "https://coindesk.com/arc/outboundfeeds/rss/",
];

export class IntelGatherer {
  private connection: Connection;
  private priceCache: Map<string, { price: number; ts: number }> = new Map();
  private newsCache: { items: NewsItem[]; ts: number } | null = null;

  constructor(rpcUrl: string) {
    this.connection = new Connection(rpcUrl, "confirmed");
  }

  /** Gather full intel context for an agent */
  async gather(
    walletAddress: string,
    inboxMessages: AgentMessage[]
  ): Promise<IntelContext> {
    const [prices, news, ownBalance] = await Promise.allSettled([
      this._getPrices(),
      this._getNews(),
      this._getBalance(walletAddress),
    ]);

    return {
      prices:         prices.status      === "fulfilled" ? prices.value      : [],
      news:           news.status        === "fulfilled" ? news.value        : [],
      ownBalance:     ownBalance.status  === "fulfilled" ? ownBalance.value  : 0,
      inboxMessages,
    };
  }

  // ── Prices ────────────────────────────────────────────────────────────────

  private async _getPrices(): Promise<PriceSnapshot[]> {
    // 30s cache to avoid rate limits
    const now = Date.now();
    const cached = Array.from(this.priceCache.entries())
      .filter(([, v]) => now - v.ts < 30_000);

    const tokens = (Object.keys(GECKO_IDS) as TokenSymbol[]);
    const stale   = tokens.filter(t => !this.priceCache.has(t) || now - this.priceCache.get(t)!.ts > 30_000);

    if (stale.length > 0) {
      try {
        const ids  = stale.map(t => GECKO_IDS[t]).join(",");
        const res  = await fetch(`${COINGECKO_URL}?ids=${ids}&vs_currencies=usd&include_24hr_change=true`);
        if (res.ok) {
          const data = await res.json() as any;
          for (const token of stale) {
            const id    = GECKO_IDS[token];
            const price = data[id]?.usd;
            if (typeof price === "number") {
              this.priceCache.set(token, { price, ts: now });
            }
          }
        }
      } catch { /* fall through to cached */ }
    }

    return tokens.flatMap(token => {
      const entry = this.priceCache.get(token);
      if (!entry) return [];
      return [{
        token,
        usd:       entry.price,
        fetchedAt: new Date(entry.ts).toISOString(),
      }];
    });
  }

  // ── News ──────────────────────────────────────────────────────────────────

  private async _getNews(): Promise<NewsItem[]> {
    // 5 minute news cache
    if (this.newsCache && Date.now() - this.newsCache.ts < 300_000) {
      return this.newsCache.items;
    }

    // Try CryptoPanic free API first (no key needed for basic)
    try {
      const items = await this._fetchCryptoPanic();
      if (items.length > 0) {
        this.newsCache = { items, ts: Date.now() };
        return items;
      }
    } catch { /* fall through to RSS */ }

    // Fallback: parse RSS feeds
    try {
      const items = await this._fetchRSS();
      if (items.length > 0) {
        this.newsCache = { items, ts: Date.now() };
        return items;
      }
    } catch { /* return empty */ }

    return [];
  }

  private async _fetchCryptoPanic(): Promise<NewsItem[]> {
    const url = `${CRYPTOPANIC_URL}?auth_token=&public=true&kind=news&filter=hot&currencies=SOL,BTC,ETH`;
    const res  = await fetch(url, { headers: { "Accept": "application/json" } });
    if (!res.ok) throw new Error(`CryptoPanic ${res.status}`);

    const data = await res.json() as any;
    const results: any[] = data?.results ?? [];

    return results.slice(0, 8).map((item: any): NewsItem => ({
      title:       item.title ?? "",
      summary:     item.title ?? "",  // free tier doesn't include body
      url:         item.url ?? "",
      publishedAt: item.created_at ?? new Date().toISOString(),
      sentiment:   this._inferSentiment(item.title ?? ""),
    }));
  }

  private async _fetchRSS(): Promise<NewsItem[]> {
    const items: NewsItem[] = [];

    for (const feedUrl of CRYPTO_RSS_FEEDS) {
      try {
        const res  = await fetch(feedUrl, { headers: { "Accept": "application/rss+xml, text/xml" } });
        if (!res.ok) continue;
        const text = await res.text();

        // Simple regex RSS parser — no dependencies
        const titleMatches   = [...text.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/gi)];
        const pubDateMatches = [...text.matchAll(/<pubDate>(.*?)<\/pubDate>/gi)];
        const linkMatches    = [...text.matchAll(/<link>(.*?)<\/link>/gi)];

        for (let i = 0; i < Math.min(titleMatches.length, 5); i++) {
          const title = titleMatches[i]?.[1]?.trim() ?? "";
          if (!title || title.length < 10) continue;
          items.push({
            title,
            summary:     title,
            url:         linkMatches[i + 1]?.[1]?.trim() ?? feedUrl,
            publishedAt: pubDateMatches[i]?.[1]?.trim() ?? new Date().toISOString(),
            sentiment:   this._inferSentiment(title),
          });
        }

        if (items.length >= 8) break;
      } catch { continue; }
    }

    return items;
  }

  private _inferSentiment(text: string): "positive" | "negative" | "neutral" {
    const lower = text.toLowerCase();
    const pos = ["surge", "rally", "bullish", "gain", "soar", "rise", "pump", "ath", "breakout", "adoption", "growth"];
    const neg = ["crash", "drop", "bearish", "fall", "dump", "hack", "exploit", "ban", "fear", "loss", "plunge", "warning"];
    const posScore = pos.filter(w => lower.includes(w)).length;
    const negScore = neg.filter(w => lower.includes(w)).length;
    if (posScore > negScore) return "positive";
    if (negScore > posScore) return "negative";
    return "neutral";
  }

  // ── Balance ───────────────────────────────────────────────────────────────

  private async _getBalance(walletAddress: string): Promise<number> {
    const lamports = await this.connection.getBalance(new PublicKey(walletAddress));
    return lamports / LAMPORTS_PER_SOL;
  }

  /** Public price fetch for CLI use */
  async getPrice(token: TokenSymbol): Promise<number | null> {
    const prices = await this._getPrices();
    return prices.find(p => p.token === token)?.usd ?? null;
  }
}
