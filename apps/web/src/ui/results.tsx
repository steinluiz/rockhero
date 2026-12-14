import type { PlayerResult, PlayerScore } from "@gh/protocol";
import { type ReactNode, useState } from "react";
import {
  type GameResult,
  type HitTiming,
  TIMING_CENTER_MS,
} from "../game/index.ts";
import { scoreText, ui } from "../i18n/index.ts";

/** Below this many hits, or this many ms, a correction is just noise. */
const MIN_TIMING_HITS = 20;
const MIN_TIMING_MS = 8;

export function timingCorrection(timing: HitTiming | null): number | null {
  if (
    !timing ||
    timing.count < MIN_TIMING_HITS ||
    Math.min(timing.early, timing.late) > timing.count / 4
  )
    return null;
  const ms = Math.round(timing.medianMs);
  return Math.abs(ms) >= MIN_TIMING_MS ? ms : null;
}

function Timing({
  timing,
  apply,
}: {
  timing: HitTiming | null;
  apply: (ms: number) => void;
}) {
  const [applied, setApplied] = useState(false);
  if (!timing || timing.count < MIN_TIMING_HITS) return null;
  const correction = timingCorrection(timing);
  const centered = timing.count - timing.early - timing.late;
  return (
    <div className="timing">
      <div className="timing-counts">
        <span>
          {ui.early} <b>{timing.early}</b>
        </span>
        <span>
          ±{TIMING_CENTER_MS} ms <b>{centered}</b>
        </span>
        <span>
          {ui.late} <b>{timing.late}</b>
        </span>
      </div>
      <p className="muted">
        {correction === null && centered < timing.count / 2
          ? ui.timingMixed
          : correction === null
            ? ui.timingOk
            : correction > 0
              ? ui.timingLate(correction)
              : ui.timingEarly(-correction)}
      </p>
      {correction !== null &&
        (applied ? (
          <p className="muted">{ui.timingApplied}</p>
        ) : (
          <button
            type="button"
            onClick={() => {
              apply(correction);
              setApplied(true);
            }}
          >
            {ui.applyTiming(correction)}
          </button>
        ))}
    </div>
  );
}

export function rankingDetail(
  finished: boolean,
  live: PlayerScore | undefined,
  final: PlayerResult | null,
) {
  if (final?.quit || live?.quit) return ui.left;
  if (final) return ui.rankDetail(final.stats.accuracy, final.stats.maxCombo);
  return live?.finished || finished ? "✓" : ui.playing;
}

export function SoloResults({
  result,
  title,
  difficulty,
  again,
  back,
  applyTiming,
  leaderboard,
}: {
  result: GameResult;
  title: string;
  difficulty: string;
  again: () => void;
  back: () => void;
  applyTiming: (ms: number) => void;
  /** Where the run landed on the leaderboard, for runs that count. */
  leaderboard?: ReactNode;
}) {
  const { stats, recorded } = result;
  const record = result.mode === "record";
  return (
    <div id="results" className="overlay">
      <div className="panel small ticket">
        {!record && (
          <p className="verdict">
            {stats.hits > 0 &&
            stats.maxCombo === stats.hits &&
            stats.misses === 0
              ? ui.fullCombo
              : ui.results}
          </p>
        )}
        <h2>{record ? ui.saved : `${title} · ${difficulty}`}</h2>
        <div>
          {record ? (
            recorded.length ? (
              <>
                <p className="big">{ui.notes(recorded.length)}</p>
                <p className="muted">
                  {ui.savedAs} <b>{difficulty}</b> {ui.savedSource}
                </p>
              </>
            ) : (
              <p className="muted">{ui.empty}</p>
            )
          ) : (
            <>
              <p className="big">{scoreText(stats.score)}</p>
              <div className="stats">
                {[
                  [ui.accuracy, `${Math.round(stats.accuracy * 100)}%`],
                  [ui.maxCombo, stats.maxCombo],
                  [ui.hits, stats.hits],
                  [ui.misses, stats.misses],
                ].map(([label, value]) => (
                  <div key={label}>
                    <b>{value}</b>
                    <span>{label}</span>
                  </div>
                ))}
              </div>
              {leaderboard}
              <Timing timing={result.timing} apply={applyTiming} />
            </>
          )}
        </div>
        <div className="actions column">
          <button type="button" className="primary" onClick={again}>
            {record ? ui.recordAgain : ui.again}
          </button>
          <button type="button" onClick={back}>
            {ui.menu}
          </button>
        </div>
      </div>
    </div>
  );
}
