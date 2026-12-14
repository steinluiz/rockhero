import type { Chart, Difficulty } from "@gh/engine";
import type {
  Leaderboard as Board,
  LeaderboardPeriod,
  RunResult,
} from "@gh/protocol";
import { useEffect, useRef, useState } from "react";
import type { GameResult } from "../game/index.ts";
import { scoreText, ui } from "../i18n/index.ts";
import {
  fetchLeaderboard,
  LeaderboardError,
  playerTag,
  submitRun,
} from "../net/leaderboard.ts";
import type { Settings } from "../storage/index.ts";
import { diffLabel, updateSettings } from "./library.ts";

function usePlayerTag(token: string): string | null {
  const [tag, setTag] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    playerTag(token).then((value) => current && setTag(value));
    return () => {
      current = false;
    };
  }, [token]);
  return tag;
}

/** The home's right-hand column: the picked song's board, or the overall one. */
export function LeaderboardBoard({
  song,
  difficulty,
  settings,
}: {
  /** The song picked in the setlist; null for the custom song. */
  song: { id: string; title: string } | null;
  difficulty: Difficulty;
  settings: Settings;
}) {
  const [period, setPeriod] = useState<LeaderboardPeriod>("week");
  const [overall, setOverall] = useState(false);
  const scoped = overall || !song ? null : { id: song.id, difficulty };
  const [board, setBoard] = useState<
    { key: string; data: Board } | { key: string; error: true } | null
  >(null);
  const songId = scoped?.id ?? "";
  const key = `${period}:${songId}:${difficulty}`;
  const me = usePlayerTag(settings.playerToken);
  useEffect(() => {
    let current = true;
    const id = `${period}:${songId}:${difficulty}`;
    fetchLeaderboard(
      period,
      songId ? { id: songId, difficulty } : undefined,
    ).then(
      (data) => current && setBoard({ key: id, data }),
      () => current && setBoard({ key: id, error: true }),
    );
    return () => {
      current = false;
    };
  }, [period, songId, difficulty]);
  const shown = board?.key === key ? board : null;
  return (
    <aside id="lbBoard" aria-labelledby="lbTitle">
      <h2 id="lbTitle">{ui.leaderboard.tab}</h2>
      <div className="segmented" id="lbPeriod">
        {(["week", "all"] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={period === value}
            className={period === value ? "active" : ""}
            onClick={() => setPeriod(value)}
          >
            {ui.leaderboard[value]}
          </button>
        ))}
      </div>
      <div className="segmented" id="lbScope">
        {song && (
          <button
            type="button"
            aria-pressed={!!scoped}
            className={scoped ? "active" : ""}
            onClick={() => setOverall(false)}
          >
            <span className="lb-song">{song.title}</span>
            <small>{diffLabel(difficulty)}</small>
          </button>
        )}
        <button
          type="button"
          aria-pressed={!scoped}
          className={scoped ? "" : "active"}
          onClick={() => setOverall(true)}
        >
          {ui.leaderboard.overall}
        </button>
      </div>
      {!shown ? (
        <p className="hint">{ui.leaderboard.loading}</p>
      ) : "error" in shown ? (
        <p className="hint error">{ui.leaderboard.failed}</p>
      ) : shown.data.entries.length === 0 ? (
        <p className="hint">{ui.leaderboard.empty}</p>
      ) : (
        <ol className="ranking" id="lbList">
          {shown.data.entries.map((entry) => (
            <li key={entry.player} className={entry.player === me ? "you" : ""}>
              <span className="pos">{entry.rank}</span>
              <span className="name">
                <b>{entry.name}</b>
                <small>
                  {entry.runs !== undefined
                    ? ui.leaderboard.songs(entry.runs)
                    : ui.rankDetail(entry.accuracy ?? 0, entry.maxCombo ?? 0)}
                </small>
              </span>
              <b className="score">{scoreText(entry.score)}</b>
            </li>
          ))}
        </ol>
      )}
      {period === "week" && <p className="hint">{ui.leaderboard.resets}</p>}
    </aside>
  );
}

type PostState =
  | { kind: "name" }
  | { kind: "posting" }
  | { kind: "posted"; run: RunResult }
  | { kind: "failed"; message: string };

function failure(error: unknown): string {
  if (error instanceof LeaderboardError) {
    if (error.status === 409) return ui.leaderboard.chartChanged;
    if (error.status === 429) return ui.leaderboard.tooFast;
  }
  return ui.leaderboard.postFailed;
}

/** Posts a finished solo run and shows where it landed. */
export function RunPost({
  result,
  songId,
  difficulty,
  chart,
  settings,
}: {
  result: GameResult;
  songId: string;
  difficulty: Difficulty;
  chart: Chart;
  settings: Settings;
}) {
  const name = settings.mpName.trim().slice(0, 20);
  const [state, setState] = useState<PostState>(
    name ? { kind: "posting" } : { kind: "name" },
  );
  const [draft, setDraft] = useState(name);
  const sent = useRef(false);
  function post(as: string) {
    if (sent.current) return;
    sent.current = true;
    setState({ kind: "posting" });
    submitRun({
      player: settings.playerToken,
      name: as,
      songId,
      difficulty,
      chart,
      inputs: result.inputs,
    }).then(
      (run) => setState({ kind: "posted", run }),
      (error) => {
        sent.current = false;
        setState({ kind: "failed", message: failure(error) });
      },
    );
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: posts once, on mount.
  useEffect(() => {
    if (name) post(name);
  }, []);
  return (
    <div className="run-post" data-state={state.kind}>
      {state.kind === "name" ? (
        <form
          className="joinrow"
          onSubmit={(e) => {
            e.preventDefault();
            const chosen = draft.trim().slice(0, 20);
            if (!chosen) return;
            updateSettings({ mpName: chosen });
            post(chosen);
          }}
        >
          <input
            type="text"
            maxLength={20}
            spellCheck={false}
            aria-label={ui.leaderboard.name}
            placeholder={ui.leaderboard.name}
            value={draft}
            onChange={(e) => setDraft(e.currentTarget.value)}
          />
          <button type="submit" disabled={!draft.trim()}>
            {ui.leaderboard.post}
          </button>
        </form>
      ) : state.kind === "posting" ? (
        <p className="muted">{ui.leaderboard.posting}</p>
      ) : state.kind === "posted" ? (
        <p className="rank">
          {state.run.best.all && <strong>{ui.leaderboard.newBest} </strong>}
          <span>
            {ui.leaderboard.rank(state.run.rank.week, state.run.rank.all)}
          </span>
        </p>
      ) : (
        <p className="muted error">
          {state.message}{" "}
          {state.message === ui.leaderboard.postFailed && (
            <button type="button" onClick={() => post(draft.trim() || name)}>
              {ui.leaderboard.post}
            </button>
          )}
        </p>
      )}
    </div>
  );
}
