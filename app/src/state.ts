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

export interface Stats {
  played: number;
  won: number;
  streak: number;
  bestStreak: number;
  closest: number | null; // smallest gap under the brink on a safe pick
  seen: number[]; // round ids already counted
}
const EMPTY: Stats = { played: 0, won: 0, streak: 0, bestStreak: 0, closest: null, seen: [] };
function loadStats(): Stats {
  try {
    return { ...EMPTY, ...JSON.parse(localStorage.getItem("brink.stats") ?? "{}") };
  } catch {
    return EMPTY;
  }
}
function saveStats(s: Stats) {
  try {
    localStorage.setItem("brink.stats", JSON.stringify({ ...s, seen: s.seen.slice(-200) }));
  } catch {
    /* ignore */
  }
}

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
  const [glimpse, setGlimpse] = useState<Reveal | null>(null);
  const [revealing, setRevealing] = useState<number | null>(null);
  const [offline, setOffline] = useState(false);
  const [stats, setStats] = useState<Stats>(loadStats);
  const [seatFailed, setSeatFailed] = useState(false);
  const [seatTry, setSeatTry] = useState(0);

  const watched = useRef<Set<number>>(new Set());
  const handled = useRef<Set<number>>(new Set());
  const closeTried = useRef<Map<number, number>>(new Map());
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

  // Seat a new player on their first real interaction, never on page load,
  // so crawlers and link previews can't drain the sponsor.
  const [human, setHuman] = useState(false);
  useEffect(() => {
    if (human) return;
    const mark = (e: Event) => {
      if ((e as PointerEvent).isTrusted !== false) setHuman(true);
    };
    const opts = { once: true, passive: true } as AddEventListenerOptions;
    window.addEventListener("pointerdown", mark, opts);
    window.addEventListener("keydown", mark, opts);
    window.addEventListener("touchstart", mark, opts);
    return () => {
      window.removeEventListener("pointerdown", mark);
      window.removeEventListener("keydown", mark);
      window.removeEventListener("touchstart", mark);
    };
  }, [human]);

  useEffect(() => {
    if (!live || live.player.hasStarter || seated.current || !human) return;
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
  }, [live, refresh, seatTry, human]);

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

  // When a round's clock runs out, any open browser closes it, and keeps trying until it is closed.
  useEffect(() => {
    if (!live || phase !== "closing" || !live.player.hasStarter) return;
    const id = live.current;
    const last = closeTried.current.get(id) ?? 0;
    if (Date.now() - last < 8000) return;
    closeTried.current.set(id, Date.now());
    // A short random delay so several open browsers rarely race for the same close.
    setTimeout(async () => {
      try {
        const fresh = await readLive();
        if (fresh.current === id && !fresh.round.closed) await closeRound(id);
      } finally {
        refresh();
      }
    }, 400 + Math.random() * 1400);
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
        const mine = r.entries.findIndex((e) => e.player.toLowerCase() === me);
        if (mine >= 0) {
          setResult(r);
          sfx.drop();
          buzz(40);
        } else {
          setGlimpse(r);
          setTimeout(() => setGlimpse((g) => (g?.round.id === r.round.id ? null : g)), 7000);
        }
        if (mine >= 0) {
          setStats((prev) => {
            if (prev.seen.includes(r.round.id)) return prev;
            const won = r.best > 0 && r.slot === mine;
            const p = r.picks[mine];
            const gap = p <= r.brink ? r.brink - p : null;
            const streak = won ? prev.streak + 1 : 0;
            const next: Stats = {
              played: prev.played + 1,
              won: prev.won + (won ? 1 : 0),
              streak,
              bestStreak: Math.max(prev.bestStreak, streak),
              closest: gap === null ? prev.closest : prev.closest === null ? gap : Math.min(prev.closest, gap),
              seen: [...prev.seen, r.round.id],
            };
            saveStats(next);
            return next;
          });
        }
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

  // Sweeper: any closed round still unpaid gets settled by whichever browser is open.
  const settleTried = useRef<Map<number, number>>(new Map());
  useEffect(() => {
    if (!live || !live.player.hasStarter) return;
    const stale = live.recent.find(
      (r) => r.closed && !r.settled && r.endsAt && now - r.endsAt > 25 && Date.now() - (settleTried.current.get(r.id) ?? 0) > 20_000 && revealing !== r.id,
    );
    if (!stale) return;
    settleTried.current.set(stale.id, Date.now());
    (async () => {
      try {
        const r = await revealRound(stale.id);
        await settle(r);
      } finally {
        refresh();
      }
    })();
  }, [live, now, revealing, refresh]);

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
    glimpse,
    revealing,
    offline,
    lockIn,
    scout,
    refill,
    stats,
    human,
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
