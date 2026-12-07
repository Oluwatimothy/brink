// Vercel serverless function: sponsored onboarding.
// The steward wallet calls Brink.welcome(player) with a small gas drip, so a
// brand-new browser wallet gets its starter pack and enough Sepolia ETH to play.
import { createPublicClient, createWalletClient, fallback, http, isAddress, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

const abi = [
  { type: "function", name: "welcome", stateMutability: "payable", inputs: [{ name: "player", type: "address" }], outputs: [] },
  { type: "function", name: "hasStarter", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

const rpcs = (process.env.RPC_URLS ?? "https://ethereum-sepolia-rpc.publicnode.com,https://sepolia.gateway.tenderly.co").split(",");
const transport = fallback(rpcs.map((u) => http(u.trim(), { retryCount: 2 })));
const publicClient = createPublicClient({ chain: sepolia, transport });

const DRIP = parseEther(process.env.DRIP_ETH ?? "0.001");
const PER_IP_PER_HOUR = Number(process.env.PER_IP_PER_HOUR ?? 6);
const seen = new Map<string, number[]>(); // best-effort, per warm instance

type Req = { method?: string; body?: unknown; headers: Record<string, string | string[] | undefined> };
type Res = { status: (c: number) => Res; json: (b: unknown) => void; setHeader: (k: string, v: string) => void };

export default async function handler(req: Req, res: Res) {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const key = process.env.STEWARD_KEY as Hex | undefined;
  const game = process.env.BRINK_ADDRESS as Address | undefined;
  if (!key || !game) return res.status(500).json({ error: "Steward is not configured." });

  const body = (typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body ?? {}) as { player?: string };
  const player = body.player;
  if (!player || !isAddress(player)) return res.status(400).json({ error: "Bad player address." });

  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "unknown";
  const now = Date.now();
  const hits = (seen.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (hits.length >= PER_IP_PER_HOUR) return res.status(429).json({ error: "Too many new wallets from here. Try later." });

  if (await publicClient.readContract({ address: game, abi, functionName: "hasStarter", args: [player] })) {
    return res.status(409).json({ error: "This wallet already has its starter chips." });
  }

  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ account, chain: sepolia, transport });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const nonce = await publicClient.getTransactionCount({ address: account.address, blockTag: "pending" });
      const block = await publicClient.getBlock();
      const tip = 50_000_000n; // 0.05 gwei: the first pack should land in the next block
      const hash = await wallet.writeContract({
        address: game,
        abi,
        functionName: "welcome",
        args: [player],
        value: DRIP,
        nonce,
        maxPriorityFeePerGas: tip,
        maxFeePerGas: (block.baseFeePerGas ?? 1_000_000n) * 2n + tip,
      });
      hits.push(now);
      seen.set(ip, hits);
      return res.status(200).json({ hash });
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/nonce|replacement|underpriced/i.test(msg) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 400 + Math.random() * 800));
        continue;
      }
      console.error("welcome failed", msg);
      return res.status(502).json({ error: "The gate keeper stumbled. Try again." });
    }
  }
}
