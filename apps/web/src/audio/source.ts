export type AudioState =
  | "unstarted"
  | "cued"
  | "playing"
  | "paused"
  | "buffering"
  | "ended";

export interface AudioSample {
  /** Milliseconds on the performance.now() timeline. */
  readonly perf: number;
  /** Media position in milliseconds, before game offsets. */
  readonly sourceTime: number;
  readonly rate: number;
}

export class AudioSourceError extends Error {
  readonly videoId?: string;
  readonly code?: number;

  constructor(message: string, videoId?: string, code?: number) {
    super(message);
    this.name = "AudioSourceError";
    if (videoId !== undefined) this.videoId = videoId;
    if (code !== undefined) this.code = code;
  }
}

export interface AudioSource<Media = unknown> {
  load(media: Media): Promise<void>;
  warmUp(): void;
  play(): void;
  pause(): void;
  seek(sourceTimeMs: number): void;
  /** Reload the media and play from here, for a player stuck mid-song. */
  reload?(sourceTimeMs: number): void;
  state(): AudioState;
  sampleTime(): AudioSample | null;
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
  /** Fires "statechange" and "error". Error events carry an Error in detail. */
  readonly events: EventTarget;
  destroy(): void;
}
