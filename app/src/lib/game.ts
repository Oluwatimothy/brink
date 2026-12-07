import { decodeEventLog, type Address, type Hex, type Log } from "viem";
import { brinkAbi } from "./abi";
import { GAME, account, publicClient, walletClient } from "./chain";

// ───────────────────────────── Types ─────────────────────────────

export interface RoundView {
  id: number;
  endsAt: number;
  playerCount: number;
  humans: number;
  pot: number;
  closed: boolean;
  settled: boolean;
  brink: number;
  best: number;
  winnerSlot: number;
  winner: Address;
  brinkHandle: Hex;
  bestHandle: Hex;
  slotHandle: Hex;
}

export interface EntryView {
  player: Address;
  house: number; // 0 human, 1 Mouse, 2 Banker, 3 Daredevil
  scouted: boolean;
  pickHandle: Hex;
}

export interface PlayerView {
  hasStarter: boolean;
  lastRefill: number;
  balanceHandle: Hex;
  eth: bigint;
}

export const HOUSE = [
  "",
  { name: "Mouse", style: "plays safe, 1 to 40" },
  { name: "Banker", style: "plays the middle, 21 to 70" },
  { name: "Daredevil", style: "goes big, 51 to 100" },
] as const;

export const ZERO = "0x0000000000000000000000000000000000000000";
const c = { address: GAME, abi: brinkAbi } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─────────────────────────── Chain feed ───────────────────────────

/** One line in the live feed: every transaction, and what Zama did inside it. */
export interface FeedItem {
  key: string;
  at: number;
  who: "you" | "house" | "player" | "game";
  title: string;
  zama: string[];
  hash?: Hex;
  block?: bigint;
  status: "working" | "sent" | "done" | "failed";
}

type Listener = (items: FeedItem[]) => void;
let feed: FeedItem[] = [];
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l(feed));

export function onFeed(l: Listener) {
  listeners.add(l);
  l(feed);
  return () => listeners.delete(l);
}

function upsert(item: FeedItem) {
  const i = feed.findIndex((f) => f.key === item.key || (item.hash && f.hash === item.hash));
  if (i >= 0) {
    // A chain log for a transaction we already show: keep our richer local line, mark it done.
    const prev = feed[i];
    feed = [...feed.slice(0, i), { ...prev, ...item, key: prev.key, who: prev.who === "you" ? "you" : item.who, at: prev.at }, ...feed.slice(i + 1)];
  } else {
    feed = [item, ...feed].slice(0, 80);
  }
  emit();
}

const me = account.address.toLowerCase();
const who = (a: string): FeedItem["who"] => (a.toLowerCase() === me ? "you" : "player");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function describe(log: Log & { eventName?: string; args?: Record<string, unknown> }): FeedItem | null {
  const a = (log.args ?? {}) as Record<string, unknown>;
  const base = { key: `${log.transactionHash}:${log.logIndex}`, at: Date.now(), hash: log.transactionHash as Hex, block: log.blockNumber ?? undefined, status: "done" as const };
  switch (log.eventName) {
    case "RoundOpened":
      return { ...base, who: "game", title: `Round ${a.roundId} opened. A new brink was rolled.`, zama: ["FHE.randEuint16 rolled it", "FHE.rem kept it in 1–100", "stored encrypted: nobody can read it"] };
    case "RoundStarted":
      return { ...base, who: "game", title: `Round ${a.roundId} clock started`, zama: [] };
    case "PickLocked": {
      const house = Number(a.house);
      if (house)
        return { ...base, who: "house", title: `${HOUSE[house] && typeof HOUSE[house] === "object" ? HOUSE[house].name : "House"} locked in a pick`, zama: ["FHE.randEuint16 chose it", "FHE.le / FHE.gt against the brink", "FHE.select kept the best so far"] };
      const p = String(a.player);
      return { ...base, who: who(p), title: `${who(p) === "you" ? "You" : short(p)} locked in a pick`, zama: ["FHE.fromExternal checked the encrypted input", "FHE.le / FHE.gt against the brink", "FHE.select kept the best so far", "ERC-7984 fee moved confidentially"] };
    }
    case "Scouted": {
      const p = String(a.player);
      return { ...base, who: who(p), title: `${who(p) === "you" ? "You" : short(p)} scouted the brink`, zama: ["question arrived encrypted", "FHE.gt against the brink", "answer readable only by the asker"] };
    }
    case "RoundClosed":
      return { ...base, who: "game", title: `Round ${a.roundId} closed`, zama: ["FHE.makePubliclyDecryptable released brink, best and picks to the KMS"] };
    case "RoundSettled": {
      const w = String(a.winner);
      const winner = w === ZERO ? "The pot rolls over" : `${who(w) === "you" ? "You win" : short(w) + " wins"} ${a.pot} chips${a.bullseye ? ", bullseye" : ""}`;
      return { ...base, who: who(w) === "you" ? "you" : "game", title: `Round ${a.roundId}: brink was ${a.brink}. ${winner}.`, zama: ["FHE.checkSignatures verified the KMS proof", "ERC-7984 pot paid confidentially"] };
    }
    case "Welcomed": {
      const p = String(a.player);
      return { ...base, who: who(p), title: `${who(p) === "you" ? "You were" : short(p) + " was"} seated with 100 chips`, zama: ["chips minted as an encrypted ERC-7984 balance"] };
    }
    case "Refilled":
      return { ...base, who: who(String(a.player)), title: `${who(String(a.player)) === "you" ? "You" : short(String(a.player))} topped up 50 chips`, zama: ["ERC-7984 mint, balance stays encrypted"] };
    default:
      return null;
  }
}

let lastLogBlock = 0n;
export async function pollFeed() {
  try {
    const head = await publicClient.getBlockNumber({ cacheTime: 0 });
    raise(head);
    const from = lastLogBlock ? lastLogBlock + 1n : head > 400n ? head - 400n : 0n;
    if (from > head) return;
    const logs = await publicClient.getLogs({ address: GAME, fromBlock: from, toBlock: head });
    const decoded = logs
      .map((l) => {
        try {
          const d = decodeEventLog({ abi: brinkAbi, data: l.data, topics: l.topics });
          return { ...l, eventName: d.eventName, args: d.args as unknown as Record<string, unknown> };
        } catch {
          return null;
        }
      })
      .filter(Boolean) as (Log & { eventName: string; args: Record<string, unknown> })[];
    for (const l of decoded) {
      const item = describe(l);
      if (item) upsert(item);
    }
    lastLogBlock = head;
  } catch {
    /* next poll */
  }
}

// ─────────────────────── Read-your-writes reads ───────────────────────

let floor = 0n;
function raise(n: bigint) {
  if (n > floor) floor = n;
}
async function head() {
  try {
    raise(await publicClient.getBlockNumber({ cacheTime: 0 }));
  } catch {
    /* keep floor */
  }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function read<T>(cfg: any): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 10; i++) {
    try {
      return (await publicClient.readContract({ ...c, ...cfg, ...(floor ? { blockNumber: floor } : {}) })) as T;
    } catch (e) {
      last = e;
      await sleep(Math.min(500 * (i + 1), 2000));
    }
  }
  throw last;
}

const toRound = (r: Record<string, unknown>): RoundView => ({
  id: Number(r.id),
  endsAt: Number(r.endsAt),
  playerCount: Number(r.playerCount),
  humans: Number(r.humans),
  pot: Number(r.pot),
  closed: Boolean(r.closed),
  settled: Boolean(r.settled),
  brink: Number(r.brink),
  best: Number(r.best),
  winnerSlot: Number(r.winnerSlot),
  winner: r.winner as Address,
  brinkHandle: r.brinkHandle as Hex,
  bestHandle: r.bestHandle as Hex,
  slotHandle: r.slotHandle as Hex,
});

export let roundSeconds = 0;

export async function readLive() {
  await head();
  const current = Number(await read<bigint>({ functionName: "currentRound" }));
  if (!roundSeconds) roundSeconds = Number(await read<bigint>({ functionName: "roundSeconds" }));
  const [round, entries, recent, player] = await Promise.all([
    read<Record<string, unknown>>({ functionName: "getRound", args: [BigInt(current)] }).then(toRound),
    readEntries(current),
    read<Record<string, unknown>[]>({ functionName: "recentRounds", args: [14n] }).then((rs) => rs.map(toRound)),
    readPlayer(),
  ]);
  return { current, round, entries, recent, player, roundSeconds };
}

export async function readRound(id: number) {
  return toRound(await read<Record<string, unknown>>({ functionName: "getRound", args: [BigInt(id)] }));
}

export async function readEntries(id: number): Promise<EntryView[]> {
  const rows = await read<Record<string, unknown>[]>({ functionName: "getEntries", args: [BigInt(id)] });
  return rows.map((e) => ({ player: e.player as Address, house: Number(e.house), scouted: Boolean(e.scouted), pickHandle: e.pickHandle as Hex }));
}

export async function readPlayer(): Promise<PlayerView> {
  const [hasStarter, lastRefill, balanceHandle, eth] = await Promise.all([
    read<boolean>({ functionName: "hasStarter", args: [account.address] }),
    read<bigint>({ functionName: "lastRefill", args: [account.address] }),
    read<Hex>({ functionName: "confidentialBalanceOf", args: [account.address] }),
    publicClient.getBalance({ address: account.address, ...(floor ? { blockNumber: floor } : {}) }).catch(() => 0n),
  ]);
  return { hasStarter, lastRefill: Number(lastRefill), balanceHandle, eth };
}

export async function readScoutAnswer(id: number) {
  return read<Hex>({ functionName: "scoutAnswer", args: [BigInt(id), account.address] });
}

// ───────────────────────────── Writes ─────────────────────────────

const fhe = () => import("./fhe");

/** Sepolia's floor tip can leave a transaction waiting; a small tip keeps rounds snappy. */
const TIP = 25_000_000n;
async function fees() {
  const b = await publicClient.getBlock();
  return { maxPriorityFeePerGas: TIP, maxFeePerGas: (b.baseFeePerGas ?? 1_000_000n) * 2n + TIP };
}

let onSent: (() => void) | null = null;

/**
 * Gas is estimated against the current block, but a lock-in that lands just after the clock
 * runs out also closes the old round and opens the next one. Leave room for that; only gas
 * actually used is paid.
 */
const GAS_FLOOR: Record<string, bigint> = { lockIn: 14_000_000n, scout: 9_000_000n, close: 6_000_000n };

async function send(key: string, functionName: string, args: readonly unknown[], title: string, zama: string[]) {
  let gas: bigint | undefined;
  try {
    const est = await publicClient.estimateContractGas({ ...c, functionName: functionName as never, args: args as never, account });
    gas = (est * 3n) / 2n;
  } catch {
    gas = undefined;
  }
  const floorGas = GAS_FLOOR[functionName];
  if (floorGas && (!gas || gas < floorGas)) gas = floorGas;
  const hash = await walletClient.writeContract({
    ...c,
    functionName: functionName as never,
    args: args as never,
    account,
    chain: walletClient.chain,
    ...(await fees()),
    ...(gas ? { gas } : {}),
  });
  upsert({ key, at: Date.now(), who: "you", title, zama, hash, status: "sent" });
  onSent?.();
  onSent = null;
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  raise(receipt.blockNumber);
  upsert({ key, at: Date.now(), who: "you", title, zama, hash, block: receipt.blockNumber, status: receipt.status === "success" ? "done" : "failed" });
  if (receipt.status !== "success") throw new Error(`${functionName} was reverted`);
  return { hash, receipt };
}

const fail = (key: string, title: string, e: unknown) => {
  upsert({ key, at: Date.now(), who: "you", title, zama: [String((e as Error)?.message ?? e).split("\n")[0].slice(0, 120)], status: "failed" });
};

/** Sponsored seat: the steward sends starter chips and a little gas in one transaction. */
export async function welcome() {
  const key = `welcome:${account.address}`;
  upsert({ key, at: Date.now(), who: "you", title: "Taking a seat", zama: ["sponsored: no wallet, no faucet"], status: "working" });
  try {
    const res = await fetch("/api/welcome", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ player: account.address }) });
    const body = (await res.json().catch(() => ({}))) as { hash?: Hex; error?: string };
    if (!res.ok || !body.hash) throw new Error(body.error ?? "The host is busy. Retrying.");
    upsert({ key, at: Date.now(), who: "you", title: "Taking a seat", zama: ["100 chips as an encrypted ERC-7984 balance", "a little Sepolia gas, sponsored"], hash: body.hash, status: "sent" });
    const r = await publicClient.waitForTransactionReceipt({ hash: body.hash, timeout: 180_000 });
    raise(r.blockNumber);
    upsert({ key, at: Date.now(), who: "you", title: "You were seated with 100 chips", zama: ["chips minted as an encrypted ERC-7984 balance", "gas drip arrived"], hash: body.hash, block: r.blockNumber, status: "done" });
  } catch (e) {
    fail(key, "Taking a seat", e);
    throw e;
  }
}

export type LockStage = "encrypt" | "send" | "confirm";

export async function lockIn(pick: number, round: number, onStage?: (s: LockStage) => void) {
  const key = `lock:${round}:${Date.now()}`;
  const title = "Locking in your pick";
  upsert({ key, at: Date.now(), who: "you", title: "Encrypting your pick on this device", zama: ["Zama SDK: encrypt + input proof", "the number never leaves this device in clear"], status: "working" });
  try {
    onStage?.("encrypt");
    const { handle, proof } = await (await fhe()).encryptU8(pick);
    onStage?.("send");
    onSent = () => onStage?.("confirm");
    return await send(key, "lockIn", [handle, proof], title, [
      `encrypted input ${handle.slice(0, 10)}…`,
      "FHE.fromExternal checked it",
      "FHE.le / FHE.gt against the hidden brink",
      "FHE.select updated the encrypted best",
      "ERC-7984 fee moved confidentially",
    ]);
  } catch (e) {
    fail(key, title, e);
    throw e;
  }
}

export async function scout(threshold: number, round: number): Promise<"above" | "below" | "unpaid"> {
  const key = `scout:${round}`;
  const title = `Scouting: is the brink above ${threshold}?`;
  upsert({ key, at: Date.now(), who: "you", title: "Encrypting your question", zama: ["even the question stays encrypted"], status: "working" });
  try {
    const f = await fhe();
    const { handle, proof } = await f.encryptU8(threshold);
    const { receipt } = await send(key, "scout", [handle, proof], title, ["encrypted question", "FHE.gt against the brink", "only your wallet may decrypt the answer"]);
    const ev = receipt.logs
      .map((l) => {
        try {
          return decodeEventLog({ abi: brinkAbi, data: l.data, topics: l.topics });
        } catch {
          return null;
        }
      })
      .find((d) => d?.eventName === "Scouted");
    const answerHandle = (ev?.args as { answerHandle?: Hex } | undefined)?.answerHandle ?? (await readScoutAnswer(round));
    const clear = await f.decryptMine([answerHandle]);
    const v = clear[answerHandle.toLowerCase()];
    upsert({ key: key + ":answer", at: Date.now(), who: "you", title: "Scout answer decrypted, for your eyes only", zama: ["user decryption with an EIP-712 permit"], status: "done" });
    return v === 2n ? "above" : v === 1n ? "below" : "unpaid";
  } catch (e) {
    fail(key, title, e);
    throw e;
  }
}

/** Anyone may end an expired round. Whoever is online does it; a duplicate simply reverts. */
export async function closeRound(round: number) {
  const key = `close:${round}`;
  try {
    await send(key, "close", [], `Closing round ${round}`, ["FHE.makePubliclyDecryptable on brink, best and every pick", "next round opens with a fresh FHE.randEuint16 brink"]);
  } catch {
    feed = feed.filter((f) => f.key !== key || f.status === "done");
    emit();
  }
}

export interface Reveal {
  round: RoundView;
  entries: EntryView[];
  picks: number[];
  brink: number;
  best: number;
  slot: number;
  proof: Hex;
}

/** Reads a closed round's result straight from the Zama KMS, with the proof the contract will check. */
export async function reveal(id: number): Promise<Reveal> {
  const f = await fhe();
  const round = await readRound(id);
  const entries = await readEntries(id);
  const [res, picks] = await Promise.all([
    f.decryptPublic([round.brinkHandle, round.bestHandle, round.slotHandle]),
    f.decryptPublic(entries.map((e) => e.pickHandle)),
  ]);
  const [brink, best, slot] = res.values.map(Number);
  return { round, entries, picks: picks.values.map(Number), brink, best, slot, proof: res.proof };
}

export async function settle(r: Reveal) {
  const key = `settle:${r.round.id}`;
  try {
    await send(key, "settle", [BigInt(r.round.id), r.brink, r.best, r.slot, r.proof], `Settling round ${r.round.id} with the KMS proof`, [
      "FHE.checkSignatures verified the decryption proof",
      "ERC-7984 pot paid confidentially",
    ]);
  } catch {
    feed = feed.filter((f) => f.key !== key || f.status === "done");
    emit();
  }
}

export async function refill() {
  const key = `refill:${Date.now()}`;
  return send(key, "refill", [], "Topping up 50 chips", ["ERC-7984 mint, balance stays encrypted"]);
}

export async function chipsOf(balanceHandle: Hex) {
  if (/^0x0+$/.test(balanceHandle)) return 0;
  const clear = await (await fhe()).decryptMine([balanceHandle]);
  return Number(clear[balanceHandle.toLowerCase()] ?? 0n);
}

export const prewarm = async () => (await fhe()).prewarm();
