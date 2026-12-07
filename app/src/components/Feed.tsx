import { useEffect, useState } from "react";
import { GAME, addrUrl, txUrl } from "../lib/chain";
import { onFeed, type FeedItem } from "../lib/game";

function ago(t: number, now: number) {
  const s = Math.max(0, Math.round(now / 1000 - t / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}

const STATUS: Record<FeedItem["status"], string> = { working: "on device", sent: "pending", done: "confirmed", failed: "failed" };

/** Every transaction the game makes, as it happens, and what Zama computed inside it. */
export function Feed({ compact = false }: { compact?: boolean }) {
  const [items, setItems] = useState<FeedItem[]>([]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const off = onFeed(setItems);
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      off();
      clearInterval(t);
    };
  }, []);

  const list = compact ? items.slice(0, 1) : items;

  return (
    <section className={`feed${compact ? " compact" : ""}`} aria-label="Onchain activity">
      {!compact && (
        <header>
          <div className="label">Onchain · live</div>
          <p>
            Every move is a Sepolia transaction. Each line shows what Zama computed inside it.{" "}
            <a href={addrUrl(GAME)} target="_blank" rel="noreferrer">
              Contract
            </a>
          </p>
        </header>
      )}
      {list.length === 0 && <div className="feed-empty">Listening to the chain…</div>}
      <ol>
        {list.map((f) => (
          <li key={f.key} className={`item ${f.who} ${f.status}`}>
            <div className="row">
              <span className={`dot ${f.status}`} aria-hidden />
              <span className="title">{f.title}</span>
              <span className="when">{ago(f.at, now)}</span>
            </div>
            {f.zama.length > 0 && (
              <ul className="ops">
                {f.zama.map((z) => (
                  <li key={z}>{z}</li>
                ))}
              </ul>
            )}
            <div className="meta">
              <span className={`state ${f.status}`}>{STATUS[f.status]}</span>
              {f.hash && (
                <a href={txUrl(f.hash)} target="_blank" rel="noreferrer">
                  tx {f.hash.slice(0, 10)}…
                </a>
              )}
              {f.block && <span>block {f.block.toString()}</span>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
