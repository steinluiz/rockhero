import { DIFFICULTIES, exportJsonChart } from "@gh/charts";
import type { Difficulty } from "@gh/engine";
import { useEffect, useMemo, useRef, useState } from "react";
import { SONGS } from "../../../song-catalog.ts";
import { errorText, invalidVideo, ui } from "../i18n/index.ts";
import {
  isOffsetAdjustable,
  offsetsFor,
  type Settings,
} from "../storage/index.ts";
import {
  changeOffset,
  getSettings,
  type Library,
  readChart,
  updateSettings,
} from "./library.ts";

export function SongLabel({
  song,
  symbol = "♪",
}: {
  song: { title: string; artist: string; cover?: string | undefined };
  symbol?: string;
}) {
  return (
    <>
      {song.cover ? (
        <img src={song.cover} alt="" />
      ) : (
        <span className="plus">{symbol}</span>
      )}
      <span>
        <b>{song.title}</b>
        <small>{song.artist}</small>
      </span>
    </>
  );
}
export function Difficulties({
  value,
  choose,
  id,
  available,
}: {
  value: Difficulty;
  choose?: (diff: Difficulty) => void;
  id: string;
  /** The levels that can be picked; all of them when absent. */
  available?: readonly Difficulty[] | null;
}) {
  return (
    <div id={id} className="segmented">
      {DIFFICULTIES.map((d) => (
        <button
          type="button"
          key={d.id}
          data-diff={d.id}
          aria-pressed={value === d.id}
          className={value === d.id ? "active" : ""}
          disabled={!choose || (available ? !available.includes(d.id) : false)}
          onClick={() => choose?.(d.id)}
        >
          {ui.difficulties[d.id]}
        </button>
      ))}
    </div>
  );
}

export type Status = { message: string; error?: boolean };
export function Hint({ status, id }: { status: Status; id: string }) {
  return (
    <p id={id} role="status" className={status.error ? "hint error" : "hint"}>
      {status.message}
    </p>
  );
}

/** Lowercase without accents, so "cafe" finds "Café". */
const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

const collator = new Intl.Collator("pt-BR", { sensitivity: "base" });

/** Catalog songs matching `query`, one group per artist, both A to Z. */
export function setlistGroups(query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const groups = new Map<string, (typeof SONGS)[number][]>();
  for (const song of SONGS) {
    const haystack = fold(`${song.title} ${song.artist} ${song.album}`);
    if (!words.every((word) => haystack.includes(word))) continue;
    groups.set(song.artist, [...(groups.get(song.artist) ?? []), song]);
  }
  return [...groups]
    .sort(([a], [b]) => collator.compare(a, b))
    .map(([artist, songs]) => ({
      artist,
      songs: songs.sort((a, b) => collator.compare(a.title, b.title)),
    }));
}

const customSong = () => ({
  id: "custom",
  title: ui.custom,
  artist: ui.youtube,
});

function navigate(event: KeyboardEvent) {
  if (
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    document.querySelector("dialog[open]") ||
    (event.target as Element | null)?.closest?.(
      "input, textarea, select, [contenteditable=true]",
    )
  )
    return;
  const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
  if (vertical || event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        vertical ? "#songList button" : "#difficulties button:enabled",
      ),
    );
    const current = buttons.findIndex((button) =>
      button.classList.contains("active"),
    );
    const delta = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 1;
    event.preventDefault();
    const next = buttons[(current + delta + buttons.length) % buttons.length];
    next?.click();
    next?.focus({ preventScroll: true });
  } else if (
    event.key === "Enter" &&
    !event.repeat &&
    (event.target === document.body ||
      (event.target as Element | null)?.closest?.("#songList,#difficulties"))
  ) {
    event.preventDefault();
    document.getElementById("play")?.click();
  }
}

export function SetlistEntry({
  item,
  number,
  active,
  choose,
  symbol,
  disabled = false,
}: {
  item: { id: string; title: string; artist: string; cover?: string };
  number: number;
  active: boolean;
  choose: (id: string) => void;
  symbol?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      data-song={item.id}
      aria-pressed={active}
      className={active ? "active" : ""}
      disabled={disabled}
      onClick={() => choose(item.id)}
    >
      <em aria-hidden="true">{String(number).padStart(2, "0")}</em>
      <SongLabel song={item} {...(symbol ? { symbol } : {})} />
      {active && (
        <i className="levels" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
          <i />
        </i>
      )}
    </button>
  );
}

export function Menu({
  settings: s,
  library,
  start,
  ready,
  status,
  setStatus,
}: {
  settings: Settings;
  library: Library;
  start: (mode: "record" | "play") => void;
  ready: boolean;
  status: Status;
  setStatus: (s: Status) => void;
}) {
  const { song, chart, source, loaded } = library;
  const adjustable = isOffsetAdjustable(song.id, location.search);
  const offset = offsetsFor(s, song, adjustable).chart;
  const fileInput = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  // Keep the chosen song in view inside the paper, including the random
  // one a visit opens on. Scroll only the list, never the page.
  useEffect(() => {
    const box = list.current;
    const active = box?.querySelector<HTMLElement>(`[data-song="${song.id}"]`);
    if (!box || !active) return;
    const top = active.offsetTop - box.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < box.scrollTop) box.scrollTop = Math.max(0, top - 32);
    else if (bottom > box.scrollTop + box.clientHeight)
      box.scrollTop = bottom - box.clientHeight + 8;
  }, [song.id]);
  const groups = useMemo(() => setlistGroups(query), [query]);
  // Numbers follow the full setlist order, so a search keeps them stable.
  const numbers = useMemo(
    () =>
      new Map(
        setlistGroups("")
          .flatMap((group) => group.songs)
          .map((item, index) => [item.id, index + 1]),
      ),
    [],
  );
  // Catalog songs only play their official chart; chart tools are for the
  // custom YouTube song.
  const custom = song.id === "custom";
  function choose(id: string) {
    if (id === song.id) return;
    updateSettings({ songId: id, source: "official" });
    setStatus({ message: "" });
  }
  useEffect(() => {
    window.addEventListener("keydown", navigate);
    return () => window.removeEventListener("keydown", navigate);
  }, []);
  async function importChart(file: File) {
    try {
      const parsed = await readChart(file);
      const found = DIFFICULTIES.filter(({ id }) => parsed.charts[id]);
      const fallback = found.at(-1);
      if (!fallback) throw new Error(ui.noDifficulties);
      library.addImport(song.id, parsed);
      const current = getSettings();
      if (current.songId !== song.id) return;
      updateSettings({
        source: "imported",
        difficulty: parsed.charts[current.difficulty]
          ? current.difficulty
          : fallback.id,
      });
      setStatus({
        message: ui.imported(found.map((d) => ui.difficulties[d.id])),
      });
      editor.current?.close();
    } catch (e) {
      setStatus({ message: ui.importError(errorText(e)), error: true });
    }
  }
  function exportChart() {
    if (!chart) return;
    const blob = new Blob(
      [
        exportJsonChart(chart, {
          difficulty: s.difficulty,
          offsetMs: offset,
          ...(song.videoId ? { videoId: song.videoId } : {}),
        }),
      ],
      { type: "application/json" },
    );
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${song.id}-${s.difficulty}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  const from =
    source === "official" ? ui.from.official(song.charter) : ui.from[source];
  const hint =
    song.chart && !loaded
      ? ui.loadingChart
      : loaded?.error
        ? ui.chartError(loaded.error)
        : chart
          ? `${from} · ${ui.notes(chart.notes.length)}`
          : song.id === "custom"
            ? ui.customHint
            : ui.noChart;
  return (
    <>
      <nav className="songlist sheet" aria-label={ui.songs}>
        <h2>
          {ui.setlist}
          <svg aria-hidden="true" viewBox="0 0 100 90">
            <path d="M13 44 66 40 86 83 52 6 24 83 91 28 8 38 60 59" />
          </svg>
        </h2>
        <input
          id="songSearch"
          type="search"
          className="setlist-search"
          placeholder={ui.searchSongs}
          aria-label={ui.searchSongs}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            const first = groups[0]?.songs[0];
            if (e.key === "Enter" && first) choose(first.id);
          }}
        />
        <div id="songList" ref={list} className="setlist-songs">
          {groups.map(({ artist, songs }) => (
            <section key={artist}>
              <h3>{artist}</h3>
              <ul>
                {songs.map((item) => (
                  <li key={item.id}>
                    <SetlistEntry
                      // The artist heads the group, so show the album.
                      item={{ ...item, artist: item.album || item.artist }}
                      number={numbers.get(item.id) ?? 0}
                      active={song.id === item.id}
                      choose={choose}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {groups.length === 0 && (
            <p className="setlist-empty">{ui.noSongsFound(query)}</p>
          )}
          <section>
            <h3>{ui.otherSongs}</h3>
            <ul>
              <li>
                <SetlistEntry
                  item={customSong()}
                  number={SONGS.length + 1}
                  active={song.id === "custom"}
                  choose={choose}
                  symbol="+"
                />
              </li>
            </ul>
          </section>
        </div>
        <div className="guide">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> {ui.chooseSong}
          </span>
          <span>
            <kbd>←</kbd>
            <kbd>→</kbd> {ui.difficulty}
          </span>
        </div>
      </nav>
      <div className="details song-details">
        {song.id !== "custom" && (
          <div key={song.id} className="track-title" aria-live="polite">
            <h1>{song.title}</h1>
            <p>{song.artist}</p>
          </div>
        )}
        {song.id === "custom" && (
          <label className="field">
            {ui.youtube}
            <input
              id="videoUrl"
              type="text"
              spellCheck={false}
              placeholder="https://www.youtube.com/watch?v=…"
              value={s.customUrl}
              onBlur={() => {
                if (!song.videoId)
                  setStatus({ message: invalidVideo, error: true });
              }}
              onChange={(e) => {
                updateSettings({ customUrl: e.currentTarget.value });
                setStatus({ message: "" });
              }}
            />
          </label>
        )}
        <div className="field choose-level">
          <span>
            {ui.difficulty}
            {chart && ` · ${ui.notes(chart.notes.length)}`}
          </span>
          <Difficulties
            id="difficulties"
            value={library.difficulty}
            available={library.available}
            choose={(difficulty) => updateSettings({ difficulty })}
          />
        </div>
        <button
          type="button"
          className="primary"
          id="play"
          aria-label={ui.play}
          disabled={!ready || !song.videoId || !chart}
          onClick={() => start("play")}
        >
          <svg width="23" height="23" viewBox="0 0 16 16" aria-hidden="true">
            <path fill="currentColor" d="M3 1v14l12-7z" />
          </svg>
          {ui.play}
          <kbd>Enter</kbd>
        </button>
        {custom && (
          <button
            type="button"
            id="options"
            onClick={() => editor.current?.showModal()}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth="2"
              fill="none"
              aria-hidden="true"
            >
              <path d="M2 7h6m5 0h9M2 17h10m5 0h5" />
              <circle cx="10" cy="7" r="3" />
              <circle cx="15" cy="17" r="3" />
            </svg>
            {ui.trackSettings}
          </button>
        )}
        {/* Catalog songs show no chart details, only a failure to load. */}
        <p
          id="sourceHint"
          className={loaded?.error ? "hint error" : "hint"}
          hidden={!custom && !loaded?.error}
        >
          {hint}
        </p>
        <Hint id="status" status={status} />
        <dialog ref={editor} aria-labelledby="tools-title">
          <button
            type="button"
            className="close"
            aria-label={ui.close}
            onClick={() => editor.current?.close()}
          >
            ×
          </button>
          <h2 id="tools-title">{ui.trackSettings}</h2>
          <p className="muted">
            {[song.title, song.album, song.year].filter(Boolean).join(" · ")}
          </p>
          <div className="field">
            <span>{ui.chart}</span>
            <div id="sources" className="segmented">
              {(["recorded", "imported"] as const).map((id) => (
                <button
                  type="button"
                  data-source={id}
                  aria-pressed={id === source}
                  key={id}
                  className={id === source ? "active" : ""}
                  disabled={!library.charts[id]}
                  onClick={() => updateSettings({ source: id })}
                >
                  {ui.sources[id]}
                </button>
              ))}
            </div>
            <p className="hint">{hint}</p>
          </div>
          <div className="row">
            {adjustable && (
              <label id="offsetField" className="field grow">
                <span>
                  {ui.offset} <b>{offset} ms</b>
                </span>
                <input
                  id="offset"
                  type="range"
                  min="-5000"
                  max="15000"
                  step="10"
                  value={offset}
                  onChange={(e) =>
                    changeOffset(song.id, e.currentTarget.valueAsNumber)
                  }
                />
              </label>
            )}
          </div>
          <div className="actions song-actions">
            <button
              type="button"
              id="record"
              disabled={!ready || !song.videoId}
              onClick={() => start("record")}
            >
              {ui.record}
            </button>
            <button type="button" onClick={() => fileInput.current?.click()}>
              {ui.import}
            </button>
            <input
              id="importFile"
              ref={fileInput}
              type="file"
              accept=".mid,.midi,.chart,.json"
              hidden
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (file) void importChart(file);
              }}
            />
            <button
              type="button"
              id="export"
              disabled={!chart}
              onClick={exportChart}
            >
              {ui.export}
            </button>
          </div>
          {status.error && <Hint id="editor-status" status={status} />}
        </dialog>
      </div>
    </>
  );
}
