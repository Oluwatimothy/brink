// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint16, euint64, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title Brink
/// @notice Every round hides a number from 1 to 100 that nobody knows: the brink.
///         Players lock in encrypted picks. The closest pick at or under the brink
///         takes the pot; anything over it busts. Picks are compared to the brink
///         the moment they arrive, on ciphertexts, so the contract keeps a running
///         encrypted "best so far" without ever learning a single number.
///         Chips are an ERC-7984 confidential token.
/// @dev This project is not audited, endorsed or operated by Zama. Use at your own risk.
contract Brink is ZamaEthereumConfig, ERC7984, Ownable {
    // ───────────────────────────── Config ─────────────────────────────

    uint8 public constant MAX_PICK = 100;
    uint8 public constant HOUSE_PLAYERS = 3;
    uint8 public constant MAX_ENTRIES = 32;
    uint64 public constant ENTRY_FEE = 10;
    uint64 public constant SCOUT_FEE = 5;
    uint64 public constant STARTER_CHIPS = 100;
    uint64 public constant REFILL_CHIPS = 50;
    uint64 public constant REFILL_COOLDOWN = 6 hours;
    uint64 public constant BULLSEYE_BONUS = 50;

    /// @notice Seconds a round stays open after its first pick.
    uint64 public immutable roundSeconds;

    // ───────────────────────────── Types ──────────────────────────────

    struct Round {
        uint64 endsAt; // 0 until the first player locks in
        uint32 entries;
        uint32 humans;
        uint64 pot; // public view of the pot, in chips
        bool closed;
        bool settled;
        uint8 brinkClear;
        uint8 bestClear;
        uint8 winnerSlot;
        address winner;
        euint8 brink;
        euint8 best;
        euint8 bestSlot;
        euint64 potEnc; // what is actually paid out
    }

    struct Entry {
        address player; // address(0) for a house player
        uint8 house; // 0 for humans, 1..3 for the house personalities
        bool scouted;
        euint8 pick;
    }

    // ──────────────────────────── Storage ─────────────────────────────

    uint256 public currentRound;
    mapping(uint256 roundId => Round) private _rounds;
    mapping(uint256 roundId => Entry[]) private _entries;
    mapping(uint256 roundId => mapping(address player => uint256 slotPlusOne)) public slotOf;
    mapping(uint256 roundId => mapping(address player => euint8)) private _scoutAnswer;
    mapping(uint256 roundId => mapping(address player => bool)) private _scouted;
    mapping(address player => bool) public hasStarter;
    mapping(address player => uint64) public lastRefill;

    // ──────────────────────────── Events ──────────────────────────────

    event RoundOpened(uint256 indexed roundId, bytes32 brinkHandle, uint64 carriedPot);
    event RoundStarted(uint256 indexed roundId, uint64 endsAt);
    event PickLocked(uint256 indexed roundId, address indexed player, uint8 house, uint32 slot, bytes32 pickHandle);
    event Scouted(uint256 indexed roundId, address indexed player, bytes32 answerHandle);
    event RoundClosed(uint256 indexed roundId, bytes32 brinkHandle, bytes32 bestHandle, bytes32 slotHandle);
    event RoundSettled(uint256 indexed roundId, uint8 brink, uint8 best, address winner, uint64 pot, bool bullseye);
    event Welcomed(address indexed player, uint256 drip);
    event Refilled(address indexed player);

    // ──────────────────────────── Errors ──────────────────────────────

    error RoundOver();
    error RoundRunning();
    error RoundFull();
    error AlreadyIn();
    error AlreadyScouted();
    error NotClosed();
    error AlreadySettled();
    error AlreadyStarted();
    error TooSoon();
    error DripFailed();

    constructor(address initialOwner, uint64 roundSeconds_) ERC7984("Brink Chips", "CHIP", "") Ownable(initialOwner) {
        roundSeconds = roundSeconds_;
        _openRound(1, FHE.asEuint64(0), 0);
    }

    // ─────────────────────────── Onboarding ───────────────────────────

    /// @notice Free starter chips, once per wallet.
    function claimStarter() external {
        _starter(msg.sender);
    }

    /// @notice Sponsored onboarding: starter chips plus every wei sent, so a fresh
    ///         browser wallet can play without a faucet.
    function welcome(address player) external payable {
        _starter(player);
        if (msg.value > 0) {
            (bool ok, ) = payable(player).call{value: msg.value}("");
            if (!ok) revert DripFailed();
        }
        emit Welcomed(player, msg.value);
    }

    function _starter(address player) private {
        if (hasStarter[player]) revert AlreadyStarted();
        hasStarter[player] = true;
        lastRefill[player] = uint64(block.timestamp);
        _mint(player, FHE.asEuint64(STARTER_CHIPS));
    }

    /// @notice A free top-up every few hours, so nobody is locked out for good.
    function refill() external {
        if (block.timestamp < lastRefill[msg.sender] + REFILL_COOLDOWN) revert TooSoon();
        lastRefill[msg.sender] = uint64(block.timestamp);
        _mint(msg.sender, FHE.asEuint64(REFILL_CHIPS));
        emit Refilled(msg.sender);
    }

    // ───────────────────────────── Play ───────────────────────────────

    /// @notice Lock in an encrypted pick for the current round. The first pick of a
    ///         round starts its clock and seats three house players with their own
    ///         encrypted random picks.
    function lockIn(externalEuint8 encryptedPick, bytes calldata inputProof) external {
        // A round whose clock ran out but was never closed is closed here, so play never stalls.
        if (_expired(_rounds[currentRound])) _close();
        uint256 id = currentRound;
        Round storage r = _rounds[id];
        if (slotOf[id][msg.sender] != 0) revert AlreadyIn();
        if (r.entries + 1 > MAX_ENTRIES) revert RoundFull();

        if (r.endsAt == 0) {
            r.endsAt = uint64(block.timestamp) + roundSeconds;
            emit RoundStarted(id, r.endsAt);
            _seatHouse(id, r);
        }

        euint8 pick = FHE.fromExternal(encryptedPick, inputProof);

        // The entry fee moves confidentially; if the balance was too low, the pick cannot win.
        euint64 fee = FHE.asEuint64(ENTRY_FEE);
        ebool paid = FHE.eq(_transfer(msg.sender, address(this), fee), fee);
        r.potEnc = FHE.add(r.potEnc, FHE.select(paid, fee, FHE.asEuint64(0)));
        FHE.allowThis(r.potEnc);

        uint32 slot = r.entries;
        _entries[id].push(Entry({player: msg.sender, house: 0, scouted: _scouted[id][msg.sender], pick: pick}));
        slotOf[id][msg.sender] = slot + 1;
        r.entries++;
        r.humans++;
        r.pot += ENTRY_FEE;

        _consider(r, pick, slot, paid);
        FHE.allowThis(pick);
        FHE.allow(pick, msg.sender);

        emit PickLocked(id, msg.sender, 0, slot, FHE.toBytes32(pick));
    }

    /// @notice Before locking in, ask one private question: "is the brink above my number?"
    ///         The question is encrypted and so is the answer, which only you can read.
    ///         Others see that you scouted, never what you asked or learned.
    function scout(externalEuint8 encryptedThreshold, bytes calldata inputProof) external {
        // Scouting happens before you commit: it is information you pay for.
        if (_expired(_rounds[currentRound])) _close();
        uint256 id = currentRound;
        Round storage r = _rounds[id];
        if (slotOf[id][msg.sender] != 0) revert AlreadyIn();
        if (_scouted[id][msg.sender]) revert AlreadyScouted();
        _scouted[id][msg.sender] = true;

        euint8 q = FHE.fromExternal(encryptedThreshold, inputProof);
        euint64 fee = FHE.asEuint64(SCOUT_FEE);
        ebool paid = FHE.eq(_transfer(msg.sender, address(this), fee), fee);
        r.potEnc = FHE.add(r.potEnc, FHE.select(paid, fee, FHE.asEuint64(0)));
        FHE.allowThis(r.potEnc);
        r.pot += SCOUT_FEE;

        // 2 = above, 1 = at or below, 0 = could not pay
        euint8 answer = FHE.select(
            paid,
            FHE.select(FHE.gt(r.brink, q), FHE.asEuint8(2), FHE.asEuint8(1)),
            FHE.asEuint8(0)
        );
        FHE.allowThis(answer);
        FHE.allow(answer, msg.sender);
        _scoutAnswer[id][msg.sender] = answer;

        emit Scouted(id, msg.sender, FHE.toBytes32(answer));
    }

    /// @notice End a round once its clock runs out. Anyone may call it. The brink,
    ///         the best pick, its slot and every pick become publicly decryptable,
    ///         and the next round opens immediately with a fresh hidden brink.
    function close() external {
        if (!_expired(_rounds[currentRound])) revert RoundRunning();
        _close();
    }

    function _expired(Round storage r) private view returns (bool) {
        return r.endsAt != 0 && block.timestamp >= r.endsAt && !r.closed;
    }

    function _close() private {
        uint256 id = currentRound;
        Round storage r = _rounds[id];
        r.closed = true;

        FHE.makePubliclyDecryptable(r.brink);
        FHE.makePubliclyDecryptable(r.best);
        FHE.makePubliclyDecryptable(r.bestSlot);
        Entry[] storage list = _entries[id];
        for (uint256 i = 0; i < list.length; i++) FHE.makePubliclyDecryptable(list[i].pick);

        emit RoundClosed(id, FHE.toBytes32(r.brink), FHE.toBytes32(r.best), FHE.toBytes32(r.bestSlot));
        _openRound(id + 1, FHE.asEuint64(0), 0);
    }

    /// @notice Pay the round out with the KMS proof of its result. Anyone may call it.
    ///         A house win or a round where everyone busts rolls the pot forward.
    function settle(uint256 id, uint8 brinkValue, uint8 bestValue, uint8 slotValue, bytes calldata decryptionProof) external {
        Round storage r = _rounds[id];
        if (!r.closed) revert NotClosed();
        if (r.settled) revert AlreadySettled();

        bytes32[] memory handles = new bytes32[](3);
        handles[0] = FHE.toBytes32(r.brink);
        handles[1] = FHE.toBytes32(r.best);
        handles[2] = FHE.toBytes32(r.bestSlot);
        FHE.checkSignatures(handles, abi.encode(brinkValue, bestValue, slotValue), decryptionProof);

        r.settled = true;
        r.brinkClear = brinkValue;
        r.bestClear = bestValue;
        r.winnerSlot = slotValue;

        address winner;
        if (bestValue != 0 && slotValue < _entries[id].length) winner = _entries[id][slotValue].player;
        bool bullseye = winner != address(0) && bestValue == brinkValue;

        if (winner != address(0)) {
            r.winner = winner;
            _transfer(address(this), winner, r.potEnc);
            if (bullseye) _mint(winner, FHE.asEuint64(BULLSEYE_BONUS));
        } else {
            // Nobody human made it under: the pot rides into the live round.
            Round storage live = _rounds[currentRound];
            live.potEnc = FHE.add(live.potEnc, r.potEnc);
            FHE.allowThis(live.potEnc);
            live.pot += r.pot;
        }

        emit RoundSettled(id, brinkValue, bestValue, winner, r.pot, bullseye);
    }

    // ─────────────────────────── Internals ────────────────────────────

    function _openRound(uint256 id, euint64 carried, uint64 carriedClear) private {
        currentRound = id;
        Round storage r = _rounds[id];
        // Uniform 1..100 from 16 random bits: the modulo bias is under 0.06%.
        euint16 raw = FHE.rem(FHE.randEuint16(), uint16(MAX_PICK));
        r.brink = FHE.add(FHE.asEuint8(raw), uint8(1));
        r.best = FHE.asEuint8(0);
        r.bestSlot = FHE.asEuint8(255);
        r.potEnc = carried;
        r.pot = carriedClear;
        FHE.allowThis(r.brink);
        FHE.allowThis(r.best);
        FHE.allowThis(r.bestSlot);
        FHE.allowThis(r.potEnc);
        emit RoundOpened(id, FHE.toBytes32(r.brink), carriedClear);
    }

    /// @dev Three house personalities with their own encrypted random picks:
    ///      the Mouse (1..40), the Banker (21..70) and the Daredevil (51..100).
    function _seatHouse(uint256 id, Round storage r) private {
        uint16[3] memory span = [uint16(40), 50, 50];
        uint8[3] memory base = [uint8(1), 21, 51];
        for (uint8 i = 0; i < HOUSE_PLAYERS; i++) {
            euint8 pick = FHE.add(FHE.asEuint8(FHE.rem(FHE.randEuint16(), span[i])), base[i]);
            uint32 slot = r.entries;
            _entries[id].push(Entry({player: address(0), house: i + 1, scouted: false, pick: pick}));
            r.entries++;
            _mint(address(this), FHE.asEuint64(ENTRY_FEE));
            r.potEnc = FHE.add(r.potEnc, FHE.asEuint64(ENTRY_FEE));
            r.pot += ENTRY_FEE;
            _consider(r, pick, slot, FHE.asEbool(true));
            FHE.allowThis(pick);
            emit PickLocked(id, address(0), i + 1, slot, FHE.toBytes32(pick));
        }
        FHE.allowThis(r.potEnc);
    }

    /// @dev The heart of the game: compare a pick with the hidden brink and keep the
    ///      best one so far, all on ciphertexts. Ties go to whoever locked in first.
    function _consider(Round storage r, euint8 pick, uint32 slot, ebool paid) private {
        ebool inRange = FHE.and(FHE.ge(pick, uint8(1)), FHE.le(pick, MAX_PICK));
        ebool safe = FHE.and(paid, FHE.and(inRange, FHE.le(pick, r.brink)));
        ebool better = FHE.and(safe, FHE.gt(pick, r.best));
        r.best = FHE.select(better, pick, r.best);
        r.bestSlot = FHE.select(better, FHE.asEuint8(uint8(slot)), r.bestSlot);
        FHE.allowThis(r.best);
        FHE.allowThis(r.bestSlot);
    }

    // ───────────────────────────── Views ──────────────────────────────

    struct RoundView {
        uint256 id;
        uint64 endsAt;
        uint32 playerCount;
        uint32 humans;
        uint64 pot;
        bool closed;
        bool settled;
        uint8 brink;
        uint8 best;
        uint8 winnerSlot;
        address winner;
        bytes32 brinkHandle;
        bytes32 bestHandle;
        bytes32 slotHandle;
    }

    struct EntryView {
        address player;
        uint8 house;
        bool scouted;
        bytes32 pickHandle;
    }

    function getRound(uint256 id) public view returns (RoundView memory v) {
        Round storage r = _rounds[id];
        v = RoundView({
            id: id,
            endsAt: r.endsAt,
            playerCount: r.entries,
            humans: r.humans,
            pot: r.pot,
            closed: r.closed,
            settled: r.settled,
            brink: r.brinkClear,
            best: r.bestClear,
            winnerSlot: r.winnerSlot,
            winner: r.winner,
            brinkHandle: FHE.toBytes32(r.brink),
            bestHandle: FHE.toBytes32(r.best),
            slotHandle: FHE.toBytes32(r.bestSlot)
        });
    }

    function getEntries(uint256 id) external view returns (EntryView[] memory out) {
        Entry[] storage list = _entries[id];
        out = new EntryView[](list.length);
        for (uint256 i = 0; i < list.length; i++) {
            out[i] = EntryView(list[i].player, list[i].house, list[i].scouted, FHE.toBytes32(list[i].pick));
        }
    }

    function scoutAnswer(uint256 id, address player) external view returns (bytes32) {
        return FHE.toBytes32(_scoutAnswer[id][player]);
    }

    /// @notice The last `count` rounds, newest first, for history strips and the ledger.
    function recentRounds(uint256 count) external view returns (RoundView[] memory out) {
        uint256 n = currentRound < count ? currentRound : count;
        out = new RoundView[](n);
        for (uint256 i = 0; i < n; i++) out[i] = getRound(currentRound - i);
    }
}
