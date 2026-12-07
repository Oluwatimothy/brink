import { useEffect, useMemo, useState } from "react";
import { Feed } from "./components/Feed";
import { Ruler, type Marker } from "./components/Ruler";
import { GAME, account, addrUrl, short } from "./lib/chain";
import { HOUSE, ZERO, type EntryView, type Reveal } from "./lib/game";
import { isMuted, setMuted, sfx } from "./lib/sound";
import { useBrink, type Brink } from "./state";

const DISCLAIMER = "This project is not audited, endorsed or operated by Zama. Use at your own risk.";
const me = account.address.toLowerCase();

const nameOf = (e: EntryView) =>
  e.house ? (HOUSE[e.house] as { name: string }).name : e.player.toLowerCase() === me ? "You" : short(e.player);

export default function App() {
  const g = useBrink();
  const [pick, setPick] = useState(() => {
    try {
      return Number(localStorage.getItem("brink.last") ?? 50) || 50;
    } catch {
      return 50;
    }
  });
  const [manual, setManual] = useState(false);
  const [coached, setCoached] = useState(() => {
    try {
      return localStorage.getItem("brink.coached") === "1";
    } catch {
      return true;
    }
  });
  const choose = (v: number | ((p: number) => number)) => {
    setPick(v);
    if (!coached) {
      setCoached(true);
      try {
        localStorage.setItem("brink.coached", "1");
      } catch {
        /* ignore */
      }
    }
  };
  const [muted, setMute] = useState(isMuted());

  useEffect(() => {
    try {
      localStorage.setItem("brink.last", String(pick));
    } catch {
      /* ignore */
    }
  }, [pick]);

  const round = g.live?.round;
  const current = g.live?.current ?? 0;
  const lockedPick = g.iAmIn ? g.myPicks[current] : undefined;
  const scoutNow = g.scoutAnswers[current] ?? null;
  const canAct = !!g.live?.player.hasStarter && g.busy === null && g.phase !== "closing" && !g.iAmIn;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <Mark />
          <span className="word">BRINK</span>
        </div>
        <div className="stats">
          <Stat label={`Round ${current || "–"}`} value={round ? String(round.pot) : "–"} unit="pot" />
          <Stat
            label="Your chips"
            value={g.chips === null ? "···" : String(g.chips)}
            unit={<Lock title="ERC-7984 confidential balance. Only you can read it." />}
          />
        </div>
        <div className="tools">
          <button
            className="icon-btn"
            onClick={() => {
              setMuted(!muted);
              setMute(!muted);
            }}
            aria-label={muted ? "Sound on" : "Sound off"}
          >
            {muted ? <SoundOff /> : <SoundOn />}
          </button>
          <button className="text-btn" onClick={() => setManual(true)}>
            How it works
          </button>
        </div>
      </header>

      <main className="layout">
        <section className="stage">
          <Status g={g} />

          <div className="readout">
            <div className="readout-label">{lockedPick !== undefined ? "Locked in · encrypted" : "Your pick"}</div>
            <div className={`numeral${lockedPick !== undefined ? " locked" : ""}`}>{lockedPick ?? pick}</div>
            <div className="readout-sub">
              {lockedPick !== undefined
                ? "Only your device knows this number. The contract compares it to the brink blind."
                : "Closest at or under the hidden brink takes the pot. Over it, you bust."}
            </div>
          </div>

          <div className="ruler-wrap">
            {!coached && canAct && (
              <div className="coach" role="note">
                Drag to choose. Go over the hidden brink and you bust.
              </div>
            )}
            <Ruler value={lockedPick ?? pick} onChange={choose} disabled={!canAct} scout={scoutNow} />
          </div>

          <div className="controls">
            <div className="nudge">
              <button className="key" onClick={() => choose((p) => Math.max(1, p - 1))} disabled={!canAct} aria-label="Lower">
                −
              </button>
              <button className="key" onClick={() => choose((p) => Math.min(100, p + 1))} disabled={!canAct} aria-label="Higher">
                +
              </button>
            </div>
            <button
              className="lock"
              onClick={() => canAct && g.lockIn(pick)}
              disabled={!canAct && !(g.live && !g.live.player.hasStarter && !g.human)}
            >
              <span>{lockLabel(g, lockedPick)}</span>
              {canAct && <small>{g.phase === "idle" ? "10 chips · starts the round" : "10 chips"}</small>}
            </button>
            <button
              className="scout"
              onClick={() => g.scout(pick)}
              disabled={!canAct || !!scoutNow || g.phase === "idle"}
              title={g.phase === "idle" ? "Scouting opens once a round is running" : "Privately ask whether the brink is above your number"}
            >
              <span>{scoutNow ? "Scouted" : g.busy === "scout" ? "Asking…" : `Scout: above ${pick}?`}</span>
              <small>{scoutNow ? "1 per round" : "5 chips · private"}</small>
            </button>
          </div>

          {g.stats.played >= 1 && g.stats.won === 0 && !scoutNow && canAct && g.phase !== "idle" && (
            <div className="tip">Tip: smart players scout first. One private question roughly lifts your odds from 1 in 5 to 1 in 3.</div>
          )}

          {g.error && (
            <div className="alert" role="alert" onClick={() => (g.seatFailed ? g.retrySeat() : g.setError(null))}>
              {g.error}
            </div>
          )}

          {g.chips !== null && g.chips < 10 && g.live?.player.hasStarter && (
            <div className="alert soft">
              Out of chips.{" "}
              {Date.now() / 1000 > (g.live?.player.lastRefill ?? 0) + 6 * 3600 ? (
                <button className="text-btn" onClick={g.refill} disabled={g.busy !== null}>
                  Top up 50 chips
                </button>
              ) : (
                <>A free top-up unlocks {new Date(((g.live?.player.lastRefill ?? 0) + 6 * 3600) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</>
              )}
            </div>
          )}

          <Table g={g} />
          <History g={g} />
          <Record g={g} />
        </section>

        <aside className="side">
          <Feed />
        </aside>
      </main>

      <div className="ticker">
        <Feed compact />
      </div>

      <footer className="foot">
        <span>{DISCLAIMER}</span>
        <span>
          Contract{" "}
          <a href={addrUrl(GAME)} target="_blank" rel="noreferrer">
            {short(GAME)}
          </a>{" "}
          · your seat{" "}
          <a href={addrUrl(account.address)} target="_blank" rel="noreferrer">
            {short(account.address)}
          </a>
        </span>
      </footer>

      {g.glimpse && !g.result && (
        <div className="glimpse" role="status">
          <b>Round {g.glimpse.round.id}</b> · brink was <b>{g.glimpse.brink}</b> ·{" "}
          {g.glimpse.best > 0
            ? `${nameOf(g.glimpse.entries[g.glimpse.slot])} took it with ${g.glimpse.best}`
            : "everyone busted, the pot rolls over"}
        </div>
      )}
      {g.result && <Result r={g.result} onClose={g.clearResult} />}
      {manual && <Manual onClose={() => setManual(false)} />}
    </div>
  );
}

function lockLabel(g: Brink, lockedPick: number | undefined) {
  if (g.seatFailed) return "Seat not ready";
  if (g.live && !g.live.player.hasStarter && !g.human) return "Touch the dial to sit down";
  if (g.busy === "seat" || (g.live && !g.live.player.hasStarter)) return "Taking your seat…";
  if (g.busy === "lock") return g.lockStage === "send" ? "Sending to Sepolia…" : g.lockStage === "confirm" ? "Confirming…" : "Encrypting on device…";
  if (lockedPick !== undefined) return "Locked";
  if (g.phase === "closing") return "Time";
  if (g.phase === "idle") return "Lock in";
  return "Lock in";
}

function Status({ g }: { g: Brink }) {
  const s = Math.ceil(g.remaining);
  const total = g.live?.roundSeconds || 30;
  if (g.phase === "loading") return <div className="status">Connecting to Sepolia…</div>;
  if (g.revealing) return <div className="status hot">The brink is falling…</div>;
  if (g.phase === "idle")
    return (
      <div className="status">
        <span className="pill">Waiting</span> No round running. Lock in to start one. Three house players join instantly.
      </div>
    );
  if (g.phase === "closing")
    return (
      <div className="status hot">
        <span className="pill hot">Time</span> Closing the round onchain…
      </div>
    );
  return (
    <div className={`status${s <= 5 ? " hot" : ""}`}>
      <span className="clock">0:{String(s).padStart(2, "0")}</span>
      <div className="bar" aria-hidden>
        <i style={{ width: `${Math.min(100, (g.remaining / total) * 100)}%` }} />
      </div>
      <span className="muted">{g.live?.round.playerCount ?? 0} at the table</span>
    </div>
  );
}

function Table({ g }: { g: Brink }) {
  const entries = g.phase === "idle" ? [] : g.live?.entries ?? [];
  return (
    <div className="table">
      <div className="section-label">At the table</div>
      {entries.length === 0 ? (
        <div className="seats empty">
          {[1, 2, 3].map((h) => (
            <div className="seat house idle" key={h}>
              <HouseGlyph n={h} />
              <div>
                <b>{(HOUSE[h] as { name: string }).name}</b>
                <small>{(HOUSE[h] as { style: string }).style}</small>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="seats">
          {entries.map((e, i) => (
            <div className={`seat${e.house ? " house" : ""}${e.player.toLowerCase() === me ? " me" : ""}`} key={i}>
              {e.house ? <HouseGlyph n={e.house} /> : <span className="avatar">{e.player.toLowerCase() === me ? "YOU" : e.player.slice(2, 4).toUpperCase()}</span>}
              <div>
                <b>{nameOf(e)}</b>
                <small>
                  <Lock /> pick encrypted{e.scouted ? " · scouted" : ""}
                </small>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function History({ g }: { g: Brink }) {
  const past = (g.live?.recent ?? []).filter((r) => r.settled).slice(0, 12);
  if (!past.length) return null;
  return (
    <div className="history">
      <div className="section-label">Recent brinks</div>
      <ol>
        {past.map((r) => (
          <li key={r.id} title={`Round ${r.id}: ${r.winner === ZERO ? "pot rolled over" : r.winner.toLowerCase() === me ? "you won" : "won by " + short(r.winner)}`}>
            <b>{r.brink}</b>
            <small>{r.winner === ZERO ? "roll" : r.winner.toLowerCase() === me ? "you" : "won"}</small>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Record({ g }: { g: Brink }) {
  const s = g.stats;
  if (!s.played) return null;
  return (
    <div className="record">
      <div className="section-label">Your record</div>
      <dl>
        <div>
          <dt>Played</dt>
          <dd>{s.played}</dd>
        </div>
        <div>
          <dt>Won</dt>
          <dd>{s.won}</dd>
        </div>
        <div>
          <dt>Streak</dt>
          <dd>{s.streak}</dd>
        </div>
        <div>
          <dt>Closest call</dt>
          <dd>{s.closest === null ? "–" : s.closest === 0 ? "exact" : `${s.closest} under`}</dd>
        </div>
      </dl>
    </div>
  );
}

function Result({ r, onClose }: { r: Reveal; onClose: () => void }) {
  const mine = r.entries.findIndex((e) => e.player.toLowerCase() === me);
  const winnerEntry = r.best > 0 ? r.entries[r.slot] : undefined;
  const iWon = mine >= 0 && winnerEntry && r.slot === mine;
  const myPick = mine >= 0 ? r.picks[mine] : undefined;
  const bullseye = iWon && r.best === r.brink;

  const markers: Marker[] = useMemo(
    () =>
      r.entries.map((e, i) => ({
        value: r.picks[i],
        label: nameOf(e),
        me: i === mine,
        house: e.house > 0,
        win: r.best > 0 && i === r.slot,
        bust: r.picks[i] > r.brink || r.picks[i] < 1,
      })),
    [r, mine],
  );

  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  let head = "";
  let sub = "";
  let tone: "win" | "bust" | "neutral" = "neutral";
  if (iWon) {
    tone = "win";
    head = `+${r.round.pot}${bullseye ? " +50" : ""}`;
    sub = bullseye ? `Bullseye. You picked the brink exactly: ${r.brink}.` : `Closest without going over. Brink ${r.brink}, you ${myPick}.`;
  } else if (myPick !== undefined && myPick > r.brink) {
    tone = "bust";
    const over = myPick - r.brink;
    head = "Bust";
    sub = over === 1 ? `One over. You said ${myPick}, the brink was ${r.brink}.` : `${myPick} was ${over} over the brink at ${r.brink}.`;
  } else if (myPick !== undefined) {
    head = "Safe, not close enough";
    sub = winnerEntry ? `You were safe at ${myPick}, but ${nameOf(winnerEntry)} crept closer with ${r.best}.` : `Brink ${r.brink}.`;
  } else {
    head = `Brink ${r.brink}`;
    sub = winnerEntry ? `${nameOf(winnerEntry)} took the pot with ${r.best}.` : "Nobody made it under. The pot rolls over.";
  }
  const rolled = !winnerEntry || winnerEntry.house > 0;

  return (
    <div className="result" role="dialog" aria-modal aria-label="Round result">
      <div className="result-card">
        <div className="section-label">Round {r.round.id} · the brink was</div>
        <div className="brink-num">{r.brink}</div>
        <Ruler value={myPick ?? 50} brink={r.brink} markers={markers} />
        <ol className="standings">
          {markers
            .map((m, i) => ({ ...m, i }))
            .sort((a, b) => Number(b.win) - Number(a.win) || Number(a.bust) - Number(b.bust) || b.value - a.value)
            .map((m) => (
              <li key={m.i} className={`${m.win ? "win" : ""}${m.bust ? " bust" : ""}${m.me ? " me" : ""}`}>
                <b>{m.value}</b>
                <span>{m.label}</span>
                <em>{m.win ? "takes it" : m.bust ? `bust +${m.value - r.brink}` : `safe −${r.brink - m.value}`}</em>
              </li>
            ))}
        </ol>
        <div className={`verdict ${tone}`}>
          <div className="head">{head}</div>
          <div className="sub">{sub}</div>
          {rolled && <div className="sub dim">{winnerEntry ? `${nameOf(winnerEntry)} is the house: the pot of ${r.round.pot} rolls into the next round.` : `The pot of ${r.round.pot} rolls into the next round.`}</div>}
        </div>
        <div className="proofline">
          Brink, best pick and winner were decrypted by the Zama KMS and the proof is verified onchain by FHE.checkSignatures. No one knew the brink until now.
        </div>
        <button
          className="lock wide"
          onClick={() => {
            sfx.detent();
            onClose();
          }}
          autoFocus
        >
          <span>Next round</span>
        </button>
      </div>
    </div>
  );
}

function Manual({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="result" role="dialog" aria-modal aria-label="How it works" onClick={onClose}>
      <div className="result-card manual" onClick={(e) => e.stopPropagation()}>
        <div className="section-label">How it works</div>
        <h2>Closest without going over. Against a number nobody knows.</h2>
        <ol className="rules">
          <li>
            <b>A hidden brink.</b> Each round rolls a number from 1 to 100 with encrypted onchain randomness. Not the players, not the chain, not the
            developer can read it.
          </li>
          <li>
            <b>Blind picks.</b> Your pick is encrypted on your device. The contract compares it to the brink the moment it arrives and keeps an
            encrypted "best so far", without ever learning a number.
          </li>
          <li>
            <b>The drop.</b> When the clock ends, the brink, the best pick and every pick are decrypted together, with a proof the contract checks.
            Closest at or under wins the pot. A house win or an all-bust round rolls the pot over.
          </li>
          <li>
            <b>Scout.</b> Before you lock in, pay 5 chips to ask "is the brink above my number?". The question and the answer are both encrypted;
            only you can read the answer.
          </li>
        </ol>
        <table className="zama-table">
          <thead>
            <tr>
              <th>Moment</th>
              <th>Zama FHE inside the transaction</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Round opens</td>
              <td>FHE.randEuint16 + FHE.rem roll the brink, stored encrypted</td>
            </tr>
            <tr>
              <td>You lock in</td>
              <td>Browser encryption + input proof, FHE.fromExternal, FHE.le / FHE.gt against the brink, FHE.select keeps the best</td>
            </tr>
            <tr>
              <td>House plays</td>
              <td>FHE.randEuint16 picks for the Mouse, Banker and Daredevil, compared the same way</td>
            </tr>
            <tr>
              <td>You scout</td>
              <td>Encrypted question, FHE.gt, answer allowed to your wallet only (ACL + user decryption)</td>
            </tr>
            <tr>
              <td>Round ends</td>
              <td>FHE.makePubliclyDecryptable, KMS public decryption, FHE.checkSignatures verifies the result</td>
            </tr>
            <tr>
              <td>Chips</td>
              <td>ERC-7984 confidential token: fees, pots and balances move encrypted</td>
            </tr>
          </tbody>
        </table>
        <h3>Why this game needs FHE</h3>
        <p>
          If picks were public, the last player would wait and place one above the current best. If the brink were public, there would be no
          game. Commit-reveal needs everyone to come back to reveal, lets a loser stall the round, and still needs someone who knows the brink.
          Here no one knows it, and nobody has to come back.
        </p>
        <p className="dim">{DISCLAIMER}</p>
        <button className="lock wide" onClick={onClose}>
          <span>Play</span>
        </button>
      </div>
    </div>
  );
}

// ───────────────────────────── Small parts ─────────────────────────────

function Stat({ label, value, unit }: { label: string; value: string; unit: React.ReactNode }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">
        {value} <span className="stat-unit">{unit}</span>
      </span>
    </div>
  );
}

function Mark() {
  return (
    <svg viewBox="0 0 32 32" className="mark" aria-hidden>
      <rect x="2" y="20" width="18" height="4" />
      <rect x="20" y="8" width="3" height="20" className="accent" />
      <rect x="25" y="24" width="5" height="4" />
    </svg>
  );
}

function Lock({ title }: { title?: string }) {
  return (
    <svg viewBox="0 0 16 16" className="lock-ico" aria-label={title} role={title ? "img" : undefined}>
      {title && <title>{title}</title>}
      <rect x="3" y="7" width="10" height="7" rx="1.2" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" />
    </svg>
  );
}

function HouseGlyph({ n }: { n: number }) {
  return (
    <span className={`avatar house h${n}`} aria-hidden>
      {n === 1 ? "M" : n === 2 ? "B" : "D"}
    </span>
  );
}

function SoundOn() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden>
      <path d="M3 8h3l4-3v10l-4-3H3z" />
      <path d="M13 7c1 .8 1.5 1.8 1.5 3s-.5 2.2-1.5 3M15 5c1.8 1.3 2.7 3 2.7 5s-.9 3.7-2.7 5" fill="none" />
    </svg>
  );
}
function SoundOff() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden>
      <path d="M3 8h3l4-3v10l-4-3H3z" />
      <path d="M13.5 8l4 4m0-4l-4 4" fill="none" />
    </svg>
  );
}
