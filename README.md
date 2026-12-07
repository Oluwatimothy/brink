# Brink

**Closest without going over, against a number nobody knows.**

Every round hides a number from 1 to 100, the brink, rolled by encrypted onchain randomness. Players lock in encrypted picks. The closest pick at or under the brink takes the pot; anything over it busts. Nobody can see the brink or anyone else's pick until the round ends. That includes the players, the chain and the developer.

Built on the Zama Protocol (FHEVM) and deployed on Ethereum Sepolia for the Zama Developer Program, Mainnet Season 5: Confidential Gaming.

> This project is not audited, endorsed or operated by Zama. Use at your own risk.

- **Play:** https://brinkgame.vercel.app. No wallet, no faucet: open it and play.
- **Contract:** [`0x26Cbc7eD6a4bAA357DA596bc85148f69931b2dE9`](https://sepolia.etherscan.io/address/0x26Cbc7eD6a4bAA357DA596bc85148f69931b2dE9), source verified on Sourcify
- **Video:** _link added at submission_

---

## A round in 30 seconds

1. **Pick.** Drag the dial anywhere from 1 to 100. The higher you go, the more you win by, until you go over.
2. **Scout (optional).** Before you commit, pay 5 chips to ask one private question: *is the brink above my number?* The question is encrypted, and so is the answer, which only you can read.
3. **Lock in.** Your pick is encrypted on your device and sent to Sepolia. The first pick of a round starts a 30-second clock and seats three house players, the **Mouse** (1–40), the **Banker** (21–70) and the **Daredevil** (51–100), whose picks are also encrypted random numbers.
4. **The drop.** When the clock ends, the brink falls onto the line, every pick is revealed, the busts fall away and the winner takes the pot. If the house wins or everyone busts, the pot rolls into the next round. Hitting the brink exactly pays a 50-chip bullseye bonus.

Every transaction appears in the **Onchain · live** feed as it happens, with the Zama operations that ran inside it and a link to Sepolia Etherscan.

---

## Why Brink can only exist with FHE

| Approach | What breaks |
|---|---|
| Public picks | The last player waits and places one above the current best. The game is dead. |
| Public brink | The game is solved before it starts. |
| Commit-reveal | Everyone has to come back to reveal. A losing player can refuse and stall the round. Someone still has to know the brink. |
| Trusted server | The operator knows the brink and every pick, and can play, sell or leak them. |
| **FHE (Brink)** | Each pick is compared to the brink **the moment it arrives**, on ciphertexts. The contract keeps an encrypted "best so far" and never learns a number. At the deadline one public decryption reveals everything with a proof. No one knows the answer, and nobody has to come back. |

### What is secret, and from whom

| Data | Owner | Other players | Chain / public | Developer | After the round |
|---|---|---|---|---|---|
| The brink | — | ❌ | ❌ | ❌ | revealed with KMS proof |
| Your pick | ✅ | ❌ | ❌ | ❌ | revealed with KMS proof |
| Your scout question and answer | ✅ | ❌ | ❌ | ❌ | never revealed |
| Your chip balance (ERC-7984) | ✅ | ❌ | ❌ | ❌ | never revealed |
| Who played, round pot, results | ✅ | ✅ | ✅ | ✅ | public |

---

## Zama inside every transaction

| Moment | Contract call | FHE operations |
|---|---|---|
| Round opens | `_openRound` | `FHE.randEuint16` + `FHE.rem` → encrypted brink in 1–100 |
| First pick | `lockIn` | seats three house players with `FHE.randEuint16` picks |
| You lock in | `lockIn` | browser encryption + input proof → `FHE.fromExternal`; `FHE.le` / `FHE.ge` range and brink checks; `FHE.gt` against the best; `FHE.select` keeps the encrypted best pick and its slot |
| Entry fee | `lockIn` | ERC-7984 confidential `_transfer`; `FHE.eq` checks it was paid without revealing the balance |
| You scout | `scout` | encrypted question → `FHE.gt(brink, q)`; answer allowed to your wallet only (ACL), read with user decryption |
| Clock ends | `close` | `FHE.makePubliclyDecryptable` on brink, best, slot and every pick; next round opens with a fresh encrypted brink |
| Payout | `settle` | `FHE.checkSignatures` verifies the KMS proof; the pot moves as an encrypted ERC-7984 transfer |

```mermaid
sequenceDiagram
    autonumber
    participant P as Player (browser)
    participant S as Steward API
    participant B as Brink.sol
    participant Z as Zama coprocessors + KMS

    P->>S: first visit
    S->>B: welcome(player) + gas drip
    B->>Z: mint 100 chips (encrypted ERC-7984)
    P->>Z: encrypt pick on device (input proof)
    P->>B: lockIn(encryptedPick, proof)
    B->>Z: fromExternal, le/gt vs brink, select best so far
    Note over B: nobody, including the contract, knows any number
    Note over P,B: 30 s later, any open browser calls close()
    B->>B: makePubliclyDecryptable(brink, best, slot, picks)
    P->>Z: public decrypt
    Z-->>P: brink, best, slot + KMS proof
    P->>B: settle(round, brink, best, slot, proof)
    B->>B: FHE.checkSignatures → pay the pot (or roll it over)
```

### Design decisions

- **The clock starts on the first pick.** A visitor never lands mid-round in an empty room. Their pick opens a fresh 30-second round and the house sits down with them.
- **The house is onchain.** House picks are FHE random numbers generated inside the same transaction. There are no bots and no server, and nobody can see them.
- **No stuck rounds.** `close()` and `settle()` can be called by anyone, and a lock-in that arrives after the clock automatically closes the old round and joins the new one.
- **No balance leaks.** Fees use a confidential transfer, and `paid = (transferred == fee)` is folded into the comparison, so a player who can't pay can never win and nobody learns why.
- **No popups.** A per-browser game wallet signs locally, and a steward sponsors the first chips and a little gas in a single transaction.
- **Reads you can trust on public RPCs.** Every read is pinned to the newest block the client has seen, including its own receipts, so a lagging RPC backend can't show stale state.

---

## Repository

```
contracts/   Hardhat + FHEVM: Brink.sol, tests, deploy script
app/         Vite + React, viem, @zama-fhe/sdk (browser encryption + decryption)
app/api/     Serverless steward for sponsored onboarding
```

```bash
cd contracts && npm install && npx hardhat test        # 10 tests on the FHEVM mock
ROUND_SECONDS=30 DEPLOYER_KEY=0x… npx hardhat deploy --network sepolia

cd app && npm install && cp .env.example .env.local && npm run dev
node scripts/e2e.ts                                    # one full round on live Sepolia, timed
```

The tests cover:
- confidential starter chips and the sponsored drip
- the clock and house seating
- picks private to their owner
- the exact winner rule
- pot rollover
- early closes, forged results and double settlement rejected
- one pick per player
- self-closing stale rounds
- private scouting
- broke players unable to win
- the refill cooldown

## Known limitations

- **The game wallet lives in the browser.** It's a testnet convenience. Clearing site data loses it.
- **Picks are revealed after the round** for the drama of the drop. Scout questions, scout answers and balances are never revealed.
- **The steward's rate limit is best-effort**, per IP and per warm instance. That's fine for a testnet demo, not for mainnet.
- **Waits:** a lock-in takes about 10 to 20 s on Sepolia (in-browser encryption plus a block), and the reveal about 10 s after the clock.

## License

BSD-3-Clause-Clear
