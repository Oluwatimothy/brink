import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { decodeEventLog, type Hex } from "viem";
import { brinkAbi } from "./lib/abi";
import { account } from "./lib/chain";
import {
  chipsOf,
  closeRound,
  lockIn as lockInTx,
  pollFeed,
  prewarm,
  readLive,
  refill as refillTx,
  reveal as revealRound,
  scout as scoutTx,
  settle,
  welcome,
  type EntryView,
  type PlayerView,
  type Reveal,
  type RoundView,
} from "./lib/game";
import { buzz, sfx } from "./lib/sound";

const me = account.address.toLowerCase();

function loadPicks(): Record<number, number> {
  try {
    return JSON.parse(localStorage.getItem("brink.picks") ?? "{}");
  } catch {
    return {};
  }
}
function savePicks(p: Record<number, number>) {
  try {
    localStorage.setItem("brink.picks", JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

export type Phase = "loading" | "idle" | "open" | "closing";

export function useBrink() {
  const [live, setLive] = useState<{ current: number; round: RoundView; entries: EntryView[]; recent: RoundView[]; player: PlayerView; roundSeconds: number } | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [chips, setChips] = useState<number | null>(null);
  const [myPicks, setMyPicks] = useState<Record<number, number>>(loadPicks);
  const [scoutAnswers, setScoutAnswers] = useState<Record<number, { q: number; a: string }>>({});
  const [busy, setBusy] = useState<null | "lock" | "scout" | "seat" | "refill">(null);
  const [lockStage, setLockStage] = useState<"encrypt" | "send" | "confirm" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Reveal | null>(null);
  const [revealing, setRevealing] = useState<number | null>(null);
  const [offline, setOffline] = useState(false);
  const [seatFailed, setSeatFailed] = useState(false);
  const [seatTry, setSeatTry] = useState(0);

  const watched = useRef<Set<number>>(new Set());
  const handled = useRef<Set<number>>(new Set());
  const closing = useRef<Set<number>>(new Set());
  const seated = useRef(false);
  const lastBal = useRef<string>("");
  const lastTick = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const l = await readLive();
      setLive(l);
      setOffline(false);
      if (l.round.endsAt) watched.current.add(l.current);
      if (l.player.balanceHandle !== lastBal.current && l.player.hasStarter) {
        lastBal.current = l.player.balanceHandle;
        chipsOf(l.player.balanceHandle)
          .then(setChips)
          .catch(() => {});
      }
      return l;
    } catch {
      setOffline(true);
      return null;
    }
  }, []);

  // Polling: fast while a round runs, gentle otherwise.
  useEffect(() => {
    let alive = true;
    let t: ReturnType<typeof setTimeout>;
    const loop = async () => {
      const l = await refresh();
      if (!alive) return;
      const running = l && l.round.endsAt && !l.round.closed;
      t = setTimeout(loop, running ? 2200 : 4500);
    };
    loop();
    const f = setInterval(pollFeed, 3000);
    pollFeed();
    return () => {
      alive = false;
      clearTimeout(t);
      clearInterval(f);
    };
  }, [refresh]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 250);
    return () => clearInterval(t);
  }, []);

  // Fetch Zama's public key in the background so the first lock-in is quick.
  useEffect(() => {
    prewarm().catch(() => {});
  }, []);

  // Seat new players without asking them to do anything.
  useEffect(() => {
    if (!live || live.player.hasStarter || seated.current) return;
    seated.current = true;
    setBusy("seat");
    (async () => {
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        try {
          await welcome();
          await refresh();
          ok = true;
        } catch {
          await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
        }
      }
      setBusy(null);
      if (!ok) {
        setSeatFailed(true);
        setError("We couldn't seat you just now. Tap to try again.");
      }
    })();
  }, [live, refresh, seatTry]);

  const round = live?.round;
  const phase: Phase = !round ? "loading" : !round.endsAt ? "idle" : now < round.endsAt ? "open" : "closing";
  const remaining = round?.endsAt ? Math.max(0, round.endsAt - now) : 0;

  // Countdown ticks in the last 5 seconds.
  useEffect(() => {
    if (phase !== "open") return;
    const s = Math.ceil(remaining);
    if (s <= 5 && s > 0 && s !== lastTick.current) {
      lastTick.current = s;
      sfx.tick();
    }
  }, [phase, remaining]);

  // When a round's clock runs out, any open browser closes it.
  useEffect(() => {
    if (!live || phase !== "closing" || !live.player.hasStarter) return;
    const id = live.current;
    if (closing.current.has(id)) return;
    closing.current.add(id);
    const delay = 600 + Math.random() * 1800;
    const t = setTimeout(async () => {
      const fresh = await refresh();
      if (fresh && fresh.current === id && !fresh.round.closed) await closeRound(id);
      refresh();
    }, delay);
    return () => clearTimeout(t);
  }, [live, phase, refresh]);

  // A watched round has closed: read the verdict from the KMS, show it, settle it.
  useEffect(() => {
    if (!live) return;
    const candidates = live.recent.filter((r) => r.closed && r.endsAt && watched.current.has(r.id) && !handled.current.has(r.id));
    const target = candidates[0];
    if (!target || revealing) return;
    handled.current.add(target.id);
    setRevealing(target.id);
    (async () => {
      try {
        const r = await revealRound(target.id);
        setResult(r);
        sfx.drop();
        buzz(40);
        const mine = r.entries.findIndex((e) => e.player.toLowerCase() === me);
        setTimeout(() => {
          if (mine >= 0 && r.best > 0 && r.slot === mine) {
            sfx.win();
            buzz([30, 40, 30, 40, 80]);
          } else if (mine >= 0 && r.picks[mine] > r.brink) {
            sfx.bust();
            buzz(120);
          } else if (r.best === 0 || (r.entries[r.slot]?.house ?? 0) > 0) sfx.rollover();
        }, 1500);
        if (!target.settled) await settle(r);
        refresh();
      } catch {
        handled.current.delete(target.id);
      } finally {
        setRevealing(null);
      }
    })();
  }, [live, revealing, refresh]);

  const myEntry = useMemo(() => live?.entries.findIndex((e) => e.player.toLowerCase() === me) ?? -1, [live]);
  const iAmIn = myEntry >= 0 && phase !== "idle";

  const lockIn = useCallback(
    async (pick: number) => {
      if (!live) return;
      setBusy("lock");
      setError(null);
      try {
        const { receipt } = await lockInTx(pick, live.current, setLockStage);
        let id = live.current;
        for (const l of receipt.logs) {
          try {
            const d = decodeEventLog({ abi: brinkAbi, data: l.data, topics: l.topics });
            if (d.eventName === "PickLocked" && String((d.args as { player: string }).player).toLowerCase() === me) id = Number((d.args as { roundId: bigint }).roundId);
          } catch {
            /* other events */
          }
        }
        const next = { ...myPicks, [id]: pick };
        setMyPicks(next);
        savePicks(next);
        watched.current.add(id);
        sfx.lock();
        buzz(25);
        await refresh();
      } catch (e) {
        setError(humanError(e));
      } finally {
        setBusy(null);
        setLockStage(null);
      }
    },
    [live, myPicks, refresh],
  );

  const scout = useCallback(
    async (q: number) => {
      if (!live) return;
      setBusy("scout");
      setError(null);
      try {
        const id = live.round.endsAt && now >= live.round.endsAt ? live.current + 1 : live.current;
        const a = await scoutTx(q, id);
        setScoutAnswers((s) => ({ ...s, [id]: { q, a } }));
        sfx.scout();
        await refresh();
      } catch (e) {
        setError(humanError(e));
      } finally {
        setBusy(null);
      }
    },
    [live, now, refresh],
  );

  const refill = useCallback(async () => {
    setBusy("refill");
    try {
      await refillTx();
      await refresh();
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(null);
    }
  }, [refresh]);

  return {
    live,
    phase,
    remaining,
    chips,
    myPicks,
    myEntry,
    iAmIn,
    scoutAnswers,
    busy,
    lockStage,
    error,
    setError,
    result,
    clearResult: () => setResult(null),
    revealing,
    offline,
    lockIn,
    scout,
    refill,
    seatFailed,
    retrySeat: () => {
      seated.current = false;
      setSeatFailed(false);
      setError(null);
      setSeatTry((n) => n + 1);
    },
    now,
  };
}

function humanError(e: unknown) {
  const m = String((e as Error)?.message ?? e);
  if (/insufficient funds/i.test(m)) return "Your seat is out of test gas. It refills on your next visit.";
  if (/AlreadyIn/.test(m)) return "You're already in this round.";
  if (/AlreadyScouted/.test(m)) return "One scout per round.";
  if (/RoundFull/.test(m)) return "This round is full. The next one starts in a moment.";
  return "The network hiccuped. Try again.";
}

export type Brink = ReturnType<typeof useBrink>;
export type { Hex };
