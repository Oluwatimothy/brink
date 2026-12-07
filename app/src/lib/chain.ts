import {
  createPublicClient,
  createWalletClient,
  fallback,
  http,
  type Address,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

export const GAME = (import.meta.env.VITE_BRINK_ADDRESS ?? "0x0000000000000000000000000000000000000000") as Address;
export const EXPLORER = "https://sepolia.etherscan.io";

const rpcs = (import.meta.env.VITE_RPC_URLS ?? "https://ethereum-sepolia-rpc.publicnode.com,https://sepolia.gateway.tenderly.co")
  .split(",")
  .map((u: string) => u.trim())
  .filter(Boolean);

const transport = fallback(rpcs.map((u: string) => http(u, { retryCount: 2, timeout: 15_000 })));

export const publicClient = createPublicClient({ chain: sepolia, transport, pollingInterval: 1_000 });

const KEY = "brink.key.v1";

/** A per-device game wallet. Testnet only: it lets anyone play without installing anything. */
function loadOrCreateKey(): Hex {
  try {
    const existing = localStorage.getItem(KEY);
    if (existing && /^0x[0-9a-fA-F]{64}$/.test(existing)) return existing as Hex;
    const fresh = generatePrivateKey();
    localStorage.setItem(KEY, fresh);
    return fresh;
  } catch {
    // Private mode or blocked storage: play for this tab only.
    return generatePrivateKey();
  }
}

export const account: PrivateKeyAccount = privateKeyToAccount(loadOrCreateKey());

export const walletClient = createWalletClient({ account, chain: sepolia, transport });

export function exportKey(): Hex | null {
  try {
    return localStorage.getItem(KEY) as Hex | null;
  } catch {
    return null;
  }
}

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a: string) => `${EXPLORER}/address/${a}`;
