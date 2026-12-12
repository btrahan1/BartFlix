/**
 * Direct Server-to-Chromecast Discovery & Playback Controller for BartFlix.
 *
 * - Discovers all Chromecasts / Google TVs on the LAN via mDNS (_googlecast._tcp)
 *   explicitly bound to the PC's LAN IPv4 interface so Windows virtual NICs don't hide them.
 * - Casts MP4 chapters directly from http://<LAN_IP>:4200/video/... via DefaultMediaReceiver.
 * - Supports Play / Pause / Stop / Seek / Prev / Next / Auto-Play Next Chapter natively!
 */
import { Bonjour } from 'bonjour-service';
import { createRequire } from 'node:module';
import type { SeriesGroup } from './index.js';

const require = createRequire(import.meta.url);
const { Client, DefaultMediaReceiver } = require('castv2-client') as {
  Client: new () => {
    connect: (opts: { host: string; port: number }, cb: () => void) => void;
    launch: (app: unknown, cb: (err: Error | null, player: CastPlayer) => void) => void;
    setVolume: (vol: { level: number }, cb?: (err: Error | null) => void) => void;
    close: () => void;
    on: (ev: string, fn: (...args: unknown[]) => void) => void;
  };
  DefaultMediaReceiver: unknown;
};

interface CastPlayer {
  load: (
    media: Record<string, unknown>,
    opts: Record<string, unknown>,
    cb: (err: Error | null, status?: CastMediaStatus) => void
  ) => void;
  play: (cb?: (err: Error | null) => void) => void;
  pause: (cb?: (err: Error | null) => void) => void;
  stop: (cb?: (err: Error | null) => void) => void;
  seek: (sec: number, cb?: (err: Error | null) => void) => void;
  getStatus: (cb: (err: Error | null, status?: CastMediaStatus) => void) => void;
  on: (ev: string, fn: (status: CastMediaStatus) => void) => void;
}

interface CastMediaStatus {
  playerState?: 'IDLE' | 'PLAYING' | 'PAUSED' | 'BUFFERING';
  idleReason?: 'FINISHED' | 'CANCELLED' | 'INTERRUPTED' | 'ERROR';
  currentTime?: number;
  media?: { duration?: number };
}

export interface CastDevice {
  id: string;
  name: string;
  host: string;
  port: number;
  model: string;
}

export interface CastPlaybackState {
  active: boolean;
  deviceId: string | null;
  deviceName: string | null;
  status: 'idle' | 'playing' | 'paused' | 'buffering';
  seriesId: string | null;
  seriesTitle: string | null;
  episodeId: string | null;
  episodeTitle: string | null;
  chapterNumber: number | null;
  currentTime: number;
  duration: number;
  autoPlay: boolean;
  error?: string | null;
}

export class BartFlixCastManager {
  private readonly lanIp: string;
  private readonly port: number;
  private readonly getLibrary: () => Promise<SeriesGroup[]>;
  private readonly onStateChange: (state: CastPlaybackState) => void;

  private bonjour: Bonjour | null = null;
  private devices = new Map<string, CastDevice>();
  private client: InstanceType<typeof Client> | null = null;
  private player: CastPlayer | null = null;
  private connectedDevice: CastDevice | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  private currentSeries: SeriesGroup | null = null;
  private currentIndex = -1;
  private autoPlay = true;
  private advancing = false;

  private state: CastPlaybackState = {
    active: false,
    deviceId: null,
    deviceName: null,
    status: 'idle',
    seriesId: null,
    seriesTitle: null,
    episodeId: null,
    episodeTitle: null,
    chapterNumber: null,
    currentTime: 0,
    duration: 0,
    autoPlay: true,
    error: null,
  };

  constructor(opts: {
    lanIp: string;
    port: number;
    getLibrary: () => Promise<SeriesGroup[]>;
    onStateChange: (state: CastPlaybackState) => void;
  }) {
    this.lanIp = opts.lanIp;
    this.port = opts.port;
    this.getLibrary = opts.getLibrary;
    this.onStateChange = opts.onStateChange;
    this.startDiscovery();
  }

  startDiscovery(): void {
    try {
      this.bonjour?.destroy();
    } catch {
      // ignore
    }
    this.bonjour = new Bonjour({ interface: this.lanIp } as Record<string, unknown>);
    this.bonjour.find({ type: 'googlecast' }, (svc) => {
      const host = (svc.addresses ?? []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? svc.host;
      if (!host) return;
      const txt = (svc.txt ?? {}) as Record<string, string>;
      const name = txt.fn || svc.name || host;
      const model = txt.md || 'Chromecast';
      const id = `${host}:${svc.port || 8009}`;
      this.devices.set(id, { id, name, host, port: svc.port || 8009, model });
    });
  }

  listDevices(): CastDevice[] {
    return Array.from(this.devices.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  getState(): CastPlaybackState {
    return { ...this.state };
  }

  private emit(): void {
    this.onStateChange(this.getState());
  }

  private disconnectClient(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.client) {
      try { this.client.close(); } catch { /* ignore */ }
    }
    this.client = null;
    this.player = null;
    this.connectedDevice = null;
  }

  private async ensureConnected(deviceId: string): Promise<CastPlayer> {
    const dev = this.devices.get(deviceId);
    if (!dev) throw new Error(`Chromecast "${deviceId}" not found on LAN`);
    if (this.connectedDevice?.id === dev.id && this.player) {
      return this.player;
    }
    this.disconnectClient();

    return new Promise<CastPlayer>((resolvePlayer, rejectPlayer) => {
      const client = new Client();
      const timeout = setTimeout(() => {
        try { client.close(); } catch { /* ignore */ }
        rejectPlayer(new Error(`Timed out connecting to ${dev.name}`));
      }, 12_000);

      client.on('error', (err) => {
        clearTimeout(timeout);
        console.warn(`[cast] ${dev.name} error:`, err);
        this.disconnectClient();
        this.state.active = false;
        this.state.status = 'idle';
        this.state.error = String(err);
        this.emit();
      });

      client.connect({ host: dev.host, port: dev.port }, () => {
        client.launch(DefaultMediaReceiver, (err, player) => {
          clearTimeout(timeout);
          if (err || !player) {
            try { client.close(); } catch { /* ignore */ }
            rejectPlayer(err ?? new Error(`Failed to launch receiver on ${dev.name}`));
            return;
          }
          this.client = client;
          this.player = player;
          this.connectedDevice = dev;

          player.on('status', (st) => this.handleCastStatus(st));
          this.pollTimer = setInterval(() => {
            if (!this.player || this.state.status === 'idle') return;
            this.player.getStatus((sErr, st) => {
              if (!sErr && st) this.handleCastStatus(st);
            });
          }, 1500);

          resolvePlayer(player);
        });
      });
    });
  }

  private handleCastStatus(st: CastMediaStatus): void {
    const ps = st.playerState;
    if (typeof st.currentTime === 'number') this.state.currentTime = st.currentTime;
    if (typeof st.media?.duration === 'number' && st.media.duration > 0) {
      this.state.duration = st.media.duration;
    }

    if (ps === 'PLAYING') {
      this.state.status = 'playing';
      this.advancing = false;
    } else if (ps === 'PAUSED') {
      this.state.status = 'paused';
    } else if (ps === 'BUFFERING') {
      this.state.status = 'buffering';
    } else if (ps === 'IDLE') {
      this.state.status = 'idle';
      if (st.idleReason === 'FINISHED' && this.autoPlay && !this.advancing) {
        this.advancing = true;
        void this.next().catch((e) => console.warn('[cast] auto-play next failed:', e));
      }
    }
    this.emit();
  }

  async castEpisode(deviceId: string, seriesId: string, episodeId?: string): Promise<void> {
    const lib = await this.getLibrary();
    const series = lib.find((s) => s.id === seriesId);
    if (!series || series.episodes.length === 0) throw new Error('Series not found');
    let idx = episodeId ? series.episodes.findIndex((e) => e.id === episodeId) : 0;
    if (idx < 0) idx = 0;
    const ep = series.episodes[idx];

    const player = await this.ensureConnected(deviceId);
    const dev = this.connectedDevice!;
    const mediaUrl = `http://${this.lanIp}:${this.port}${ep.videoUrl}`;
    const coverFull = ep.coverUrl ? `http://${this.lanIp}:${this.port}${ep.coverUrl}` : undefined;

    const media = {
      contentId: mediaUrl,
      contentType: 'video/mp4',
      streamType: 'BUFFERED',
      metadata: {
        type: 0,
        metadataType: 0,
        title: ep.title,
        subtitle: series.title,
        ...(coverFull ? { images: [{ url: coverFull }] } : {}),
      },
    };

    await new Promise<void>((res, rej) => {
      player.load(media, { autoplay: true }, (err, status) => {
        if (err) {
          rej(err);
          return;
        }
        this.currentSeries = series;
        this.currentIndex = idx;
        this.advancing = false;
        this.state = {
          active: true,
          deviceId: dev.id,
          deviceName: dev.name,
          status: 'playing',
          seriesId: series.id,
          seriesTitle: series.title,
          episodeId: ep.id,
          episodeTitle: ep.title,
          chapterNumber: ep.chapterNumber,
          currentTime: status?.currentTime ?? 0,
          duration: status?.media?.duration ?? 0,
          autoPlay: this.autoPlay,
          error: null,
        };
        this.emit();
        res();
      });
    });
  }

  togglePlay(): void {
    if (!this.player) return;
    if (this.state.status === 'playing') {
      this.player.pause(() => { this.state.status = 'paused'; this.emit(); });
    } else {
      this.player.play(() => { this.state.status = 'playing'; this.emit(); });
    }
  }

  pause(): void {
    this.player?.pause(() => { this.state.status = 'paused'; this.emit(); });
  }

  play(): void {
    this.player?.play(() => { this.state.status = 'playing'; this.emit(); });
  }

  stop(): void {
    if (this.player) {
      this.player.stop(() => {
        this.disconnectClient();
        this.state.active = false;
        this.state.status = 'idle';
        this.state.deviceId = null;
        this.state.deviceName = null;
        this.emit();
      });
    } else {
      this.disconnectClient();
      this.state.active = false;
      this.state.status = 'idle';
      this.emit();
    }
  }

  seek(timeSec: number): void {
    if (!this.player || !Number.isFinite(timeSec)) return;
    this.player.seek(Math.max(0, timeSec), () => {
      this.state.currentTime = Math.max(0, timeSec);
      this.emit();
    });
  }

  setVolume(level: number): void {
    if (!this.client || !Number.isFinite(level)) return;
    this.client.setVolume({ level: Math.max(0, Math.min(1, level)) });
  }

  setAutoPlay(on: boolean): void {
    this.autoPlay = on;
    this.state.autoPlay = on;
    this.emit();
  }

  async next(): Promise<void> {
    if (!this.connectedDevice || !this.currentSeries) return;
    // Refresh library in case a new chapter just finished rendering!
    const lib = await this.getLibrary();
    const fresh = lib.find((s) => s.id === this.currentSeries!.id) ?? this.currentSeries;
    this.currentSeries = fresh;
    if (this.currentIndex + 1 < fresh.episodes.length) {
      await this.castEpisode(this.connectedDevice.id, fresh.id, fresh.episodes[this.currentIndex + 1].id);
    } else {
      this.stop();
    }
  }

  async prev(): Promise<void> {
    if (!this.connectedDevice || !this.currentSeries) return;
    if (this.state.currentTime > 5) {
      this.seek(0);
      return;
    }
    if (this.currentIndex > 0) {
      await this.castEpisode(this.connectedDevice.id, this.currentSeries.id, this.currentSeries.episodes[this.currentIndex - 1].id);
    }
  }
}
