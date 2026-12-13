import type { Chart, Difficulty } from "@gh/engine";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SONGS } from "../../../song-catalog.ts";
import type { GameResult } from "../game/index.ts";
import { errorText, invalidVideo, ui } from "../i18n/index.ts";
import { isOffsetAdjustable, offsetsFor } from "../storage/index.ts";
import { Calibration } from "./calibration.tsx";
import { LeaderboardScreen, RunPost } from "./leaderboard.tsx";
import {
  changeOffset,
  diffLabel,
  updateSettings,
  useLibrary,
  useSettings,
} from "./library.ts";
import { Menu, type Status } from "./menu.tsx";
import {
  initialScreen,
  Lobby,
  Ranking,
  type Screen,
  useMultiplayer,
} from "./multiplayer.tsx";
import { SoloResults } from "./results.tsx";
import { Sidebar } from "./sidebar.tsx";
import { type Runtime, SessionOverlay, Stage } from "./stage.tsx";
import "./style.css";
import "./tour.css";
import logo from "./print/rock-hero.svg";

function videoError(error: unknown, video: string): string | null {
  const reported = (error as { videoId?: unknown } | null)?.videoId;
  return typeof reported === "string" && reported !== video
    ? null
    : errorText(error);
}

export function App({ accelerated }: { accelerated: boolean }) {
  const settings = useSettings();
  const library = useLibrary(settings);
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  const [failure, setFailure] = useState("");
  const [screen, show] = useState<Screen>(initialScreen);
  const [status, setStatus] = useState<Status>({ message: "" });
  const [result, setResult] = useState<{
    run: GameResult;
    title: string;
    difficulty: string;
    /** Set when the run can go on the leaderboard. */
    ranked: { songId: string; difficulty: Difficulty; chart: Chart } | null;
  } | null>(null);
  const mp = useMultiplayer(runtime, show);
  const { song, chart } = library;
  const preview =
    screen === "menu" || screen === "leaderboard"
      ? song.videoId
      : screen === "mp"
        ? mp.room?.song?.videoId
        : null;
  const [previewFailure, setPreviewFailure] = useState<{
    screen: Screen;
    video: string;
    message: string;
  } | null>(null);
  const previewError =
    previewFailure?.screen === screen && previewFailure.video === preview
      ? previewFailure.message
      : "";

  const soloVideo = useRef("");
  const generation = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: these inputs identify the selected run.
  useLayoutEffect(() => {
    generation.current++;
  }, [
    screen,
    song.id,
    song.videoId,
    settings.difficulty,
    library.source,
    chart,
  ]);
  useLayoutEffect(() => {
    if (
      !runtime ||
      !preview ||
      (screen !== "menu" && screen !== "mp" && screen !== "leaderboard")
    )
      return;
    let current = true;
    const failed = (error: unknown) => {
      const message = videoError(error, preview);
      if (current && message !== null)
        setPreviewFailure({
          screen,
          video: preview,
          message,
        });
    };
    const onError = (event: Event) =>
      failed((event as CustomEvent<Error>).detail);
    setPreviewFailure(null);
    runtime.audio.events.addEventListener("error", onError);
    runtime.audio.load(preview).catch(failed);
    return () => {
      current = false;
      runtime.audio.events.removeEventListener("error", onError);
    };
  }, [preview, runtime, screen]);
  useEffect(() => {
    if (!runtime || screen !== "playing") return;
    const onError = (event: Event) => {
      const message = videoError(
        (event as CustomEvent<Error>).detail,
        soloVideo.current,
      );
      if (message === null) return;
      setStatus({ message, error: true });
      runtime.game.stop();
      show("menu");
    };
    runtime.audio.events.addEventListener("error", onError);
    return () => runtime.audio.events.removeEventListener("error", onError);
  }, [runtime, screen]);
  async function start(mode: "play" | "record") {
    if (!runtime || !song.videoId) {
      setStatus({ message: invalidVideo, error: true });
      return;
    }
    const attempt = ++generation.current;
    try {
      await runtime.audio.load(song.videoId);
      if (attempt !== generation.current) return;
      if (mode === "play" && !chart) throw new Error(ui.noChart);
      const adjustable = isOffsetAdjustable(song.id, location.search);
      const base = chart ?? library.loaded?.data?.charts.expert;
      soloVideo.current = song.videoId;
      runtime.game.start({
        mode,
        ...(base ? { chart: base } : {}),
        difficulty: settings.difficulty,
        videoId: song.videoId,
        adjustableOffset: adjustable,
        offsets: offsetsFor(settings, song, adjustable),
        videoRate: SONGS.find(({ id }) => id === song.id)?.videoRate ?? 1,
        onOffsetChange: (value) => changeOffset(song.id, value),
        onEnd: (r) => {
          if (r.mode === "record" && r.recorded.length && song.videoId) {
            library.saveRecorded(song.videoId, settings.difficulty, r.recorded);
            updateSettings({ source: "recorded" });
          }
          setResult({
            run: r,
            title: song.title,
            difficulty: diffLabel(settings.difficulty),
            ranked:
              r.mode === "play" &&
              !r.quit &&
              r.stats.hits > 0 &&
              song.id !== "custom" &&
              chart
                ? { songId: song.id, difficulty: settings.difficulty, chart }
                : null,
          });
          show("results");
        },
      });
      show("playing");
    } catch (e) {
      if (attempt !== generation.current) return;
      const message = videoError(e, song.videoId);
      if (message === null) return;
      setStatus({ message, error: true });
      show("menu");
    }
  }
  const playing = screen === "playing" || screen === "mpPlaying";
  const menu = screen === "menu" || screen === "mp" || screen === "leaderboard";
  const track =
    screen === "mpPlaying" || screen === "mp" ? mp.room?.song : song;
  useLayoutEffect(() => {
    if (playing && window.matchMedia("(max-width: 900px)").matches)
      document.querySelector(".video")?.scrollIntoView({ block: "start" });
  }, [playing]);
  return (
    <div
      className="layout"
      data-screen={failure ? "error" : screen}
      data-playing={playing}
      data-menu={menu && !failure}
    >
      <section className="stage">
        <Stage
          accelerated={accelerated}
          onReady={setRuntime}
          onError={setFailure}
        />
        {runtime && (
          <SessionOverlay
            game={runtime.game}
            active={screen === "playing"}
            onQuit={() => show("menu")}
          />
        )}
        {failure ? (
          <div className="overlay">
            <div className="panel small">
              <p role="alert">{failure}</p>
            </div>
          </div>
        ) : menu ? (
          <div className="overlay" id={screen}>
            <div className="panel menu">
              <header className="brand">
                <img className="wordmark" src={logo} alt="Rock Hero" />
                <nav className="tabs" aria-label={ui.mode}>
                  <button
                    type="button"
                    aria-pressed={screen === "menu"}
                    className={screen === "menu" ? "active" : ""}
                    onClick={() => show("menu")}
                  >
                    {ui.solo}
                  </button>
                  <button
                    type="button"
                    aria-pressed={screen === "mp"}
                    className={screen === "mp" ? "active" : ""}
                    onClick={() =>
                      show(
                        mp.room?.state === "results" && mp.results.length
                          ? "mpResults"
                          : "mp",
                      )
                    }
                  >
                    {ui.multiplayer}
                  </button>
                  <button
                    type="button"
                    aria-pressed={screen === "leaderboard"}
                    className={screen === "leaderboard" ? "active" : ""}
                    onClick={() => show("leaderboard")}
                  >
                    {ui.leaderboard.tab}
                  </button>
                </nav>
              </header>
              {screen === "leaderboard" ? (
                <LeaderboardScreen
                  song={
                    song.id === "custom"
                      ? null
                      : { id: song.id, title: song.title }
                  }
                  difficulty={settings.difficulty}
                  settings={settings}
                />
              ) : screen === "menu" ? (
                <Menu
                  settings={settings}
                  library={library}
                  ready={!!runtime}
                  start={start}
                  status={
                    previewError
                      ? { message: previewError, error: true }
                      : status
                  }
                  setStatus={setStatus}
                />
              ) : (
                <Lobby
                  previewError={previewError}
                  mp={mp}
                  name={settings.mpName}
                  library={library}
                />
              )}
            </div>
          </div>
        ) : screen === "results" && result ? (
          <SoloResults
            result={result.run}
            title={result.title}
            difficulty={result.difficulty}
            again={() => start(result.run.mode)}
            back={() => show("menu")}
            applyTiming={(ms) =>
              updateSettings({
                audioLatencyMs: settings.audioLatencyMs + ms,
              })
            }
            leaderboard={
              result.ranked && (
                <RunPost
                  result={result.run}
                  {...result.ranked}
                  settings={settings}
                />
              )
            }
          />
        ) : screen === "mpResults" ? (
          <Ranking mp={mp} back={() => show("mp")} />
        ) : screen === "calibration" && runtime ? (
          <Calibration
            audio={runtime.audio}
            settings={settings}
            back={() => show("menu")}
          />
        ) : null}
      </section>
      <Sidebar
        accelerated={accelerated}
        playing={playing}
        track={track}
        multiplayer={screen === "mpPlaying"}
        audio={runtime?.audio ?? null}
        settings={settings}
        calibrate={
          screen === "menu" && runtime ? () => show("calibration") : null
        }
      />
      {!playing && (
        <aside className="feedback">
          {ui.feedback} <strong>o_stein</strong>
        </aside>
      )}
    </div>
  );
}
