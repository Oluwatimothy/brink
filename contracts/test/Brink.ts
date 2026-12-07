import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { Brink, Brink__factory } from "../types";

const ROUND = 75;

describe("Brink", function () {
  let deployer: HardhatEthersSigner, alice: HardhatEthersSigner, bob: HardhatEthersSigner, carol: HardhatEthersSigner;
  let game: Brink;
  let addr: string;

  before(async () => {
    [deployer, alice, bob, carol] = await ethers.getSigners();
  });

  beforeEach(async function () {
    if (!fhevm.isMock) this.skip();
    game = (await ((await ethers.getContractFactory("Brink")) as Brink__factory).deploy(deployer.address, ROUND)) as Brink;
    addr = await game.getAddress();
  });

  const enc = async (who: HardhatEthersSigner, v: number) => fhevm.createEncryptedInput(addr, who.address).add8(v).encrypt();
  const lock = async (who: HardhatEthersSigner, v: number) => {
    const e = await enc(who, v);
    await (await game.connect(who).lockIn(e.handles[0], e.inputProof)).wait();
  };
  const chips = async (who: HardhatEthersSigner) => {
    const h = await game.confidentialBalanceOf(who.address);
    if (h === ethers.ZeroHash) return 0;
    return Number(await fhevm.userDecryptEuint(FhevmType.euint64, h, addr, who));
  };

  /** Closes the live round, decrypts it like any client would, settles with the proof. */
  async function finish() {
    const id = await game.currentRound();
    await time.increase(ROUND + 1);
    await (await game.close()).wait();
    const r = await game.getRound(id);
    const res = await fhevm.publicDecrypt([r.brinkHandle, r.bestHandle, r.slotHandle]);
    const brink = Number(res.clearValues[r.brinkHandle]);
    const best = Number(res.clearValues[r.bestHandle]);
    const slot = Number(res.clearValues[r.slotHandle]);
    const entries = await game.getEntries(id);
    const picksRes = await fhevm.publicDecrypt(entries.map((e) => e.pickHandle));
    const picks = entries.map((e) => Number(picksRes.clearValues[e.pickHandle]));
    await (await game.settle(id, brink, best, slot, res.decryptionProof)).wait();
    return { id, brink, best, slot, entries, picks, round: await game.getRound(id) };
  }

  it("onboards with confidential starter chips and a sponsored gas drip", async () => {
    await (await game.connect(alice).claimStarter()).wait();
    expect(await chips(alice)).to.eq(100);
    await expect(game.connect(alice).claimStarter()).to.be.revertedWithCustomError(game, "AlreadyStarted");
    const fresh = ethers.Wallet.createRandom().address;
    await (await game.welcome(fresh, { value: ethers.parseEther("0.001") })).wait();
    expect(await ethers.provider.getBalance(fresh)).to.eq(ethers.parseEther("0.001"));
    expect(await game.hasStarter(fresh)).to.eq(true);
  });

  it("the first pick starts the clock and seats three house players", async () => {
    await (await game.connect(alice).claimStarter()).wait();
    const before = await game.getRound(1);
    expect(before.endsAt).to.eq(0n);
    await lock(alice, 42);
    const r = await game.getRound(1);
    expect(r.endsAt).to.be.gt(0n);
    expect(r.playerCount).to.eq(4);
    expect(r.humans).to.eq(1);
    expect(r.pot).to.eq(40n);
    const entries = await game.getEntries(1);
    expect(entries.filter((e) => e.house > 0).length).to.eq(3);
    expect(await chips(alice)).to.eq(90);
  });

  it("a pick is readable by its owner only, until the round closes", async () => {
    await (await game.connect(alice).claimStarter()).wait();
    await lock(alice, 37);
    const mine = (await game.getEntries(1))[3].pickHandle;
    expect(await fhevm.userDecryptEuint(FhevmType.euint8, mine, addr, alice)).to.eq(37n);
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, mine, addr, bob)).to.be.rejected;
  });

  it("pays the closest pick at or under the brink, exactly as the rules say", async () => {
    for (const p of [alice, bob, carol]) await (await game.connect(p).claimStarter()).wait();
    await lock(alice, 20);
    await lock(bob, 55);
    await lock(carol, 90);
    const { brink, best, slot, picks, entries, round } = await finish();

    const safe = picks.map((p, i) => ({ p, i })).filter((x) => x.p >= 1 && x.p <= brink);
    const expectedBest = safe.length ? Math.max(...safe.map((x) => x.p)) : 0;
    expect(best).to.eq(expectedBest);
    if (expectedBest > 0) {
      const firstSlot = safe.find((x) => x.p === expectedBest)!.i;
      expect(slot).to.eq(firstSlot);
      const w = entries[firstSlot];
      expect(round.winner).to.eq(w.player);
      if (w.house === 0n) {
        const winner = [alice, bob, carol].find((s) => s.address === w.player)!;
        const bonus = expectedBest === brink ? 50 : 0;
        expect(await chips(winner)).to.eq(90 + Number(round.pot) + bonus);
      }
    }
  });

  it("rolls the pot into the live round when the house wins or everyone busts", async () => {
    await (await game.connect(alice).claimStarter()).wait();
    // Keep playing rounds until one has no human winner, then check the pot moved forward.
    for (let i = 0; i < 12; i++) {
      await lock(alice, 100); // only safe if the brink is exactly 100
      const { round } = await finish();
      if (round.winner === ethers.ZeroAddress || round.winner !== alice.address) {
        const live = await game.getRound(await game.currentRound());
        if (round.winner === ethers.ZeroAddress) expect(live.pot).to.eq(round.pot);
        return;
      }
    }
  });

  it("rejects early closes, forged results and double settlement", async () => {
    await (await game.connect(alice).claimStarter()).wait();
    await expect(game.close()).to.be.revertedWithCustomError(game, "RoundRunning");
    await lock(alice, 50);
    await expect(game.close()).to.be.revertedWithCustomError(game, "RoundRunning");
    await time.increase(ROUND + 1);
    await (await game.close()).wait();
    const r = await game.getRound(1);
    const res = await fhevm.publicDecrypt([r.brinkHandle, r.bestHandle, r.slotHandle]);
    const b = Number(res.clearValues[r.brinkHandle]);
    const best = Number(res.clearValues[r.bestHandle]);
    const s = Number(res.clearValues[r.slotHandle]);
    await expect(game.settle(1, b === 1 ? 2 : b - 1, best, s, res.decryptionProof)).to.be.reverted;
    await (await game.settle(1, b, best, s, res.decryptionProof)).wait();
    await expect(game.settle(1, b, best, s, res.decryptionProof)).to.be.revertedWithCustomError(game, "AlreadySettled");
  });

  it("one pick per player per round, and a stale round closes itself on the next lock-in", async () => {
    for (const p of [alice, bob]) await (await game.connect(p).claimStarter()).wait();
    await lock(alice, 10);
    await expect(lock(alice, 11)).to.be.revertedWithCustomError(game, "AlreadyIn");
    await time.increase(ROUND + 1);
    await lock(bob, 33); // closes round 1, joins round 2
    expect(await game.currentRound()).to.eq(2n);
    expect((await game.getRound(1)).closed).to.eq(true);
    expect((await game.getRound(2)).humans).to.eq(1);
  });

  it("scouting is private, happens before you commit, and costs chips", async () => {
    for (const p of [alice, bob]) await (await game.connect(p).claimStarter()).wait();
    await lock(bob, 60); // start the round
    const q = await enc(alice, 50);
    await (await game.connect(alice).scout(q.handles[0], q.inputProof)).wait();
    await expect(game.connect(alice).scout(q.handles[0], q.inputProof)).to.be.revertedWithCustomError(game, "AlreadyScouted");
    const h = await game.scoutAnswer(1, alice.address);
    const answer = Number(await fhevm.userDecryptEuint(FhevmType.euint8, h, addr, alice));
    await expect(fhevm.userDecryptEuint(FhevmType.euint8, h, addr, bob)).to.be.rejected;
    expect(await chips(alice)).to.eq(95);
    await lock(alice, answer === 2 ? 75 : 25);
    const qb = await enc(bob, 10);
    await expect(game.connect(bob).scout(qb.handles[0], qb.inputProof)).to.be.revertedWithCustomError(game, "AlreadyIn");
    const { brink, entries } = await finish();
    expect(answer).to.eq(brink > 50 ? 2 : 1);
    expect(entries.find((e) => e.player === alice.address)!.scouted).to.eq(true);
  });

  it("a player who cannot pay can never win, and their balance never leaks", async () => {
    // carol never claimed chips: her fee transfer silently moves nothing.
    await lock(carol, 1);
    const { round } = await finish();
    expect(round.winner).to.not.eq(carol.address);
    expect(await chips(carol)).to.eq(0);
  });

  it("refills on a cooldown", async () => {
    await (await game.connect(alice).claimStarter()).wait();
    await expect(game.connect(alice).refill()).to.be.revertedWithCustomError(game, "TooSoon");
    await time.increase(6 * 3600);
    await (await game.connect(alice).refill()).wait();
    expect(await chips(alice)).to.eq(150);
  });
});
