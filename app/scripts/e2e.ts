// A full Brink round on live Sepolia + Zama relayer, timed. Usage: node scripts/e2e.ts
import { createPublicClient, createWalletClient, decodeEventLog, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ZamaSDK, memoryStorage, sepolia as zSepolia } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { node } from "@zama-fhe/sdk/node";
import { brinkAbi as abi } from "../src/lib/abi.ts";
import welcome from "../api/welcome.ts";

const G = process.env.BRINK_ADDRESS as Hex;
const transport = http(process.env.RPC ?? "https://ethereum-sepolia-rpc.publicnode.com");
const pc = createPublicClient({ chain: sepolia, transport, pollingInterval: 1000 });
const acct = privateKeyToAccount(generatePrivateKey());
const wc = createWalletClient({ account: acct, chain: sepolia, transport });
const t0 = Date.now();
const lap = (l: string, s: number) => console.log(`${l.padEnd(36)} ${((Date.now() - s) / 1000).toFixed(1)}s`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function retry<T>(f: () => Promise<T>, n = 20): Promise<T> {
  for (let i = 0; ; i++) { try { return await f(); } catch (e) { if (i >= n) throw e; await sleep(1500); } }
}
const tip = async () => { const b = await pc.getBlock(); return { maxPriorityFeePerGas: 20_000_000n, maxFeePerGas: (b.baseFeePerGas ?? 1n) * 2n + 20_000_000n }; };
const send = async (functionName: string, args: unknown[]) => {
  const h = await wc.writeContract({ address: G, abi, functionName: functionName as never, args: args as never, ...(await tip()) });
  const r = await pc.waitForTransactionReceipt({ hash: h });
  if (r.status !== "success") throw new Error(functionName + " reverted");
  return r;
};
const ev = (r: { logs: readonly { data: Hex; topics: readonly Hex[] }[] }) => r.logs.flatMap((l) => { try { return [decodeEventLog({ abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] })]; } catch { return []; } });

console.log("player", acct.address);
let s = Date.now(); let hash: Hex | undefined;
await welcome({ method: "POST", headers: {}, body: { player: acct.address } }, { status() { return this as never; }, setHeader() {}, json(b: { hash?: Hex; error?: string }) { if (!b.hash) throw new Error(b.error); hash = b.hash; } } as never);
await pc.waitForTransactionReceipt({ hash: hash! });
lap("welcome (chips + gas drip)", s);

const sdk = new ZamaSDK(createConfig({ chains: [zSepolia], publicClient: pc as never, walletClient: wc as never, storage: memoryStorage, relayers: { [zSepolia.id]: node() } }));
const PICK = Number(process.env.PICK ?? 47);
s = Date.now();
const e2 = await sdk.encrypt({ values: [{ value: 50n, type: "euint8" }], contractAddress: G, userAddress: acct.address });
const rs = await send("scout", [e2.encryptedValues[0], e2.inputProof]);
const idScout = (await pc.readContract({ address: G, abi, functionName: "currentRound", blockNumber: rs.blockNumber })) as bigint;
const ah = (await retry(() => pc.readContract({ address: G, abi, functionName: "scoutAnswer", args: [idScout, acct.address], blockNumber: rs.blockNumber }))) as Hex;
const ans = await retry(() => sdk.decryption.decryptValues([{ encryptedValue: ah, contractAddress: G }]));
lap("scout + private answer", s);
console.log("  brink above 50?", ans[ah] === 2n ? "yes" : ans[ah] === 1n ? "no" : "unpaid");

s = Date.now();
const e1 = await sdk.encrypt({ values: [{ value: BigInt(PICK), type: "euint8" }], contractAddress: G, userAddress: acct.address });
lap("encrypt pick (input proof)", s);
s = Date.now();
const r1 = await send("lockIn", [e1.encryptedValues[0], e1.inputProof]);
const locked = ev(r1).filter((e) => e.eventName === "PickLocked");
const started = ev(r1).find((e) => e.eventName === "RoundStarted");
lap(`lockIn mined (gas ${r1.gasUsed})`, s);
console.log("  picks in tx:", locked.length, started ? "· started clock" : "· joined running round");
const id = (locked[0].args as { roundId: bigint }).roundId;

const round = (await pc.readContract({ address: G, abi, functionName: "getRound", args: [id] })) as { endsAt: bigint };
const wait = Number(round.endsAt) * 1000 - Date.now() + 3000;
if (wait > 0) { console.log(`  waiting ${Math.round(wait / 1000)}s for the clock`); await sleep(wait); }
s = Date.now();
await send("close", []);
lap("close (reveal permissions)", s);
s = Date.now();
const rv = (await retry(() => pc.readContract({ address: G, abi, functionName: "getRound", args: [id] }))) as { brinkHandle: Hex; bestHandle: Hex; slotHandle: Hex; pot: bigint };
const pub = await retry(() => sdk.decryption.decryptPublicValues([rv.brinkHandle, rv.bestHandle, rv.slotHandle]));
const v = (h: Hex) => Number(pub.clearValues[h] as bigint);
lap("public decrypt brink/best/slot", s);
s = Date.now();
const entries = (await pc.readContract({ address: G, abi, functionName: "getEntries", args: [id] })) as { player: Hex; house: number; pickHandle: Hex }[];
const allPicks = await retry(() => sdk.decryption.decryptPublicValues(entries.map((e) => e.pickHandle)));
lap("public decrypt all picks", s);
console.log("  brink", v(rv.brinkHandle), "best", v(rv.bestHandle), "slot", v(rv.slotHandle), "picks", entries.map((e) => `${e.house ? "house" + e.house : "me"}:${allPicks.clearValues[e.pickHandle]}`).join(" "));
s = Date.now();
const r3 = await send("settle", [id, v(rv.brinkHandle), v(rv.bestHandle), v(rv.slotHandle), pub.decryptionProof]);
const st = ev(r3).find((e) => e.eventName === "RoundSettled")!.args as { winner: Hex; pot: bigint; bullseye: boolean };
lap("settle with KMS proof", s);
console.log("  winner", st.winner === acct.address ? "ME" : st.winner, "pot", st.pot, st.bullseye ? "BULLSEYE" : "");
const bal = (await pc.readContract({ address: G, abi, functionName: "confidentialBalanceOf", args: [acct.address], blockNumber: r3.blockNumber })) as Hex;
const chips = await retry(() => sdk.decryption.decryptValues([{ encryptedValue: bal, contractAddress: G }]));
console.log("  my chips now", chips[bal]);
lap("TOTAL", t0);
process.exit(0);
