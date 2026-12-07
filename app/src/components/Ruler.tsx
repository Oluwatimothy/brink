import { useCallback, useEffect, useRef } from "react";
import { sfx } from "../lib/sound";

export interface Marker {
  value: number;
  label: string;
  me?: boolean;
  win?: boolean;
  bust?: boolean;
  house?: boolean;
}

interface Props {
  value: number;
  onChange?: (v: number) => void;
  disabled?: boolean;
  brink?: number | null; // set during a reveal
  markers?: Marker[];
  scout?: { q: number; a: string } | null;
}

const clamp = (v: number) => Math.max(1, Math.min(100, Math.round(v)));
const pos = (v: number) => `${((v - 1) / 99) * 100}%`;

/** The number line: drag, tap or use arrow keys. During a reveal it shows the brink and every pick. */
export function Ruler({ value, onChange, disabled, brink, markers = [], scout }: Props) {
  const track = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const last = useRef(value);

  const fromEvent = useCallback((clientX: number) => {
    const r = track.current!.getBoundingClientRect();
    return clamp(1 + ((clientX - r.left) / r.width) * 99);
  }, []);

  const set = useCallback(
    (v: number) => {
      if (!onChange || disabled) return;
      if (v !== last.current) {
        last.current = v;
        sfx.detent();
        onChange(v);
      }
    },
    [onChange, disabled],
  );

  useEffect(() => {
    last.current = value;
  }, [value]);

  const revealing = typeof brink === "number";

  return (
    <div className={`ruler${disabled ? " locked" : ""}${revealing ? " revealing" : ""}`}>
      <div
        className="track"
        ref={track}
        role="slider"
        aria-label="Your pick"
        aria-valuemin={1}
        aria-valuemax={100}
        aria-valuenow={value}
        tabIndex={disabled ? -1 : 0}
        onPointerDown={(e) => {
          if (disabled || !onChange) return;
          dragging.current = true;
          (e.target as Element).setPointerCapture?.(e.pointerId);
          set(fromEvent(e.clientX));
        }}
        onPointerMove={(e) => dragging.current && set(fromEvent(e.clientX))}
        onPointerUp={() => (dragging.current = false)}
        onPointerCancel={() => (dragging.current = false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" || e.key === "ArrowUp") set(clamp(value + (e.shiftKey ? 10 : 1)));
          if (e.key === "ArrowLeft" || e.key === "ArrowDown") set(clamp(value - (e.shiftKey ? 10 : 1)));
        }}
      >
        {revealing && <div className="bust-zone" style={{ left: pos(brink! + 0.5) }} />}
        <div className="ticks" aria-hidden>
          {Array.from({ length: 100 }, (_, i) => i + 1).map((n) => (
            <span key={n} className={n % 10 === 0 || n === 1 ? "major" : n % 5 === 0 ? "mid" : ""} style={{ left: pos(n) }} />
          ))}
        </div>
        <div className="labels" aria-hidden>
          {[1, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((n) => (
            <span key={n} style={{ left: pos(n) }}>
              {n}
            </span>
          ))}
        </div>

        {scout && !revealing && (
          <div className={`scout-band ${scout.a}`} style={scout.a === "above" ? { left: pos(scout.q + 0.5), right: 0 } : { left: 0, width: pos(scout.q + 0.5) }}>
            <span>{scout.a === "above" ? `brink is above ${scout.q}` : `brink is ${scout.q} or below`}</span>
          </div>
        )}

        {!revealing && (
          <div className="handle" style={{ left: pos(value) }} aria-hidden>
            <div className="stem" />
            <div className="cap" />
          </div>
        )}

        {revealing && (
          <>
            {markers.map((m, i) => (
              <div
                key={i}
                className={`marker${m.me ? " me" : ""}${m.win ? " win" : ""}${m.bust ? " bust" : ""}${m.house ? " house" : ""}`}
                style={{ left: pos(m.value), animationDelay: `${0.9 + i * 0.12}s` }}
              >
                <div className="pin" />
                <div className="tag">
                  <b>{m.value}</b> {m.label}
                </div>
              </div>
            ))}
            <div className="brink-line" style={{ left: pos(brink!) }}>
              <div className="flag">
                BRINK <b>{brink}</b>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
