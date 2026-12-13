import type { PeerId } from "@shared/protocol";

interface BoostAudioPipe {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  compressor?: DynamicsCompressorNode;
}

/**
 * Manages the shared Web Audio gain/compressor pipeline used when a viewer boosts
 * a tile above 100% volume. Falls back to unmuted native `<video>` audio whenever
 * the AudioContext is suspended, interrupted, or unavailable so streams never go
 * silently mute.
 */
export class AudioBoostManager {
  private readonly pipes = new Map<PeerId, BoostAudioPipe>();
  private readonly onStateChange: () => void;
  private sharedCtx: AudioContext | null = null;

  constructor(onStateChange: () => void) {
    this.onStateChange = onStateChange;
  }

  private createAudioContext(AudioContextClass: typeof AudioContext): AudioContext | null {
    try {
      return new AudioContextClass({ latencyHint: "interactive" });
    } catch {
      try {
        return new AudioContextClass();
      } catch (err) {
        console.warn("[main] AudioContext creation failed; using native video audio", err);
        return null;
      }
    }
  }

  private getAudioContext(): AudioContext | null {
    const AudioContextClass = window.AudioContext;
    if (!AudioContextClass) return null;
    if (this.sharedCtx && this.sharedCtx.state === "closed") {
      this.teardownAll();
      this.sharedCtx = null;
    }
    if (!this.sharedCtx) {
      const ctx = this.createAudioContext(AudioContextClass);
      if (!ctx) return null;
      ctx.addEventListener("statechange", () => {
        if (this.sharedCtx === ctx) this.onStateChange();
      });
      this.sharedCtx = ctx;
    }
    return this.sharedCtx;
  }

  private setupPipe(peerId: PeerId, stream: MediaStream, ctx: AudioContext): BoostAudioPipe | null {
    const existing = this.pipes.get(peerId);
    if (existing) {
      if (existing.stream === stream) return existing;
      this.teardown(peerId);
    }
    if (stream.getAudioTracks().length === 0) return null;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -6;
      compressor.knee.value = 6;
      compressor.ratio.value = 12;
      compressor.attack.value = 0.003;
      compressor.release.value = 0.1;
      source.connect(gain);
      gain.connect(compressor);
      compressor.connect(ctx.destination);
      const pipe: BoostAudioPipe = { stream, source, gain, compressor };
      this.pipes.set(peerId, pipe);
      return pipe;
    } catch (err) {
      console.warn(`[main] Web Audio boost setup failed for ${peerId}`, err);
      return null;
    }
  }

  apply(
    peerId: PeerId,
    video: HTMLVideoElement,
    stream: MediaStream | null,
    volume: number,
    isSilent: boolean,
    tryResume: boolean,
  ): void {
    video.volume = Math.max(0, Math.min(1, volume));
    const hasAudioTrack = stream !== null && stream.getAudioTracks().length > 0;
    if (!hasAudioTrack) {
      this.teardown(peerId);
    } else if (volume > 1 && !isSilent) {
      const ctx = this.getAudioContext();
      const pipe = ctx ? this.setupPipe(peerId, stream, ctx) : null;
      if (pipe && ctx) {
        if (ctx.state === "running") {
          video.muted = true;
          pipe.gain.gain.value = volume;
          return;
        }
        // Keep native <video> unmuted at 100% until AudioContext is running so OS sleep,
        // headset changes, or pre-gesture suspension never produce dead silence.
        pipe.gain.gain.value = 0;
        if (tryResume && ctx.state !== "closed") {
          void ctx.resume().then(
            () => {
              if (this.sharedCtx === ctx && ctx.state === "running") this.onStateChange();
            },
            () => {},
          );
        }
      }
    }
    video.muted = isSilent;
    const pipe = this.pipes.get(peerId);
    if (pipe) pipe.gain.gain.value = 0;
  }

  silence(peerId: PeerId): void {
    const pipe = this.pipes.get(peerId);
    if (pipe) pipe.gain.gain.value = 0;
  }

  teardown(peerId: PeerId): void {
    const pipe = this.pipes.get(peerId);
    if (!pipe) return;
    try {
      pipe.gain.disconnect();
      pipe.source.disconnect();
      pipe.compressor?.disconnect();
    } catch {}
    this.pipes.delete(peerId);
  }

  teardownAll(): void {
    for (const id of [...this.pipes.keys()]) this.teardown(id);
  }
}
