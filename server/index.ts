/**
 * BartFlix — Private Living-Room Streaming Theater & Phone QR Remote.
 *
 * - Auto-discovers all rendered MP4 chapters from QwenMovieStudio/projects/
 *   (refreshes live on every request so newly rendered chapters pop in immediately!)
 * - Groups chapters into Series/Books (sorted sequentially by chapter number)
 *   + a "Shorts & Commercials" shelf for standalone skits & ads
 * - Streams MP4s with full HTTP 206 Byte-Range support for instant scrubbing & casting
 * - Real-time WebSocket hub (/ws) linking Phone Remotes <-> TV Theater Screen
 */
import express from 'express';
import QRCode from 'qrcode';
import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { BartFlixCastManager } from './cast.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PORT = Number(process.env.PORT ?? 4200);
const PROJECTS_DIR = process.env.STUDIO_PROJECTS_DIR ?? 'C:\\Projects\\QwenMovieStudio\\projects';

export interface Episode {
  id: string;
  projectName: string;
  seriesId: string;
  chapterNumber: number | null;
  title: string;
  mp4File: string;
  videoUrl: string;
  coverUrl: string | null;
  cutLabel: string;
  sizeBytes: number;
  updatedAt: string;
  mtimeMs: number;
}

export interface SeriesGroup {
  id: string;
  title: string;
  subtitle: string;
  isBook: boolean;
  coverUrl: string | null;
  episodes: Episode[];
}

function getLanIp(): string {
  const nets = networkInterfaces();
  const ips: string[] = [];
  for (const list of Object.values(nets)) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address);
    }
  }
  return ips.find((ip) => ip.startsWith('192.168.') || ip.startsWith('10.')) ?? ips[0] ?? '127.0.0.1';
}

/** Normalize related series slugs (e.g. kungfukevin / kung-fu-kevin / manuscript Ch17-22) cleanly into one Book! */
function resolveSeriesMeta(
  projectName: string,
  spSeriesSlug?: string,
  spTitle?: string
): { seriesId: string; seriesTitle: string; chapterNumber: number | null; isBook: boolean } {
  const chMatch = projectName.match(/-ch(\d+)-/i) ?? (spTitle ?? '').match(/chapter\s+(\d+)/i);
  const chapterNumber = chMatch ? parseInt(chMatch[1], 10) : null;

  const rawSlug = (spSeriesSlug || projectName.split(/-ch\d+-/i)[0] || '').toLowerCase().trim();
  const combined = `${projectName} ${spSeriesSlug ?? ''} ${spTitle ?? ''}`.toLowerCase();

  // Merge Kung Fu Kevin chapters seamlessly (including Ch 17-22 saved from the 'manuscript' folder)
  if (
    /kung[\s_-]*fu[\s_-]*kevin/.test(combined)
    || (rawSlug === 'manuscript' && chapterNumber !== null && chapterNumber >= 17 && chapterNumber <= 22)
  ) {
    return {
      seriesId: 'kung-fu-kevin',
      seriesTitle: 'Kung Fu Kevin',
      chapterNumber,
      isBook: true,
    };
  }

  // Dedicated Bart News Network (BNN) channel — newest broadcast always plays first!
  if (rawSlug === 'bart-news-network' || projectName.toLowerCase().startsWith('bnn-')) {
    return {
      seriesId: 'bart-news-network',
      seriesTitle: '📺 Bart News Network (BNN)',
      chapterNumber: null,
      isBook: false,
    };
  }

  if (chapterNumber !== null) {
    const cleanId = rawSlug.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'book-series';
    const prettyTitle = cleanId
      .split('-')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
      .join(' ');
    return { seriesId: cleanId, seriesTitle: prettyTitle, chapterNumber, isBook: true };
  }

  return {
    seriesId: 'shorts',
    seriesTitle: 'Shorts & Commercials',
    chapterNumber: null,
    isBook: false,
  };
}

function cleanEpisodeTitle(rawTitle: string, projectName: string, chapterNumber: number | null): string {
  // Strip noisy "KungFuKevin — " prefix if present, keep clean chapter title
  let t = rawTitle
    .replace(/^(?:kung\s*fu\s*kevin|manuscript)\s*[—–-]\s*/i, '')
    .trim();
  if (!t) t = projectName.replace(/[_-]+/g, ' ');
  if (chapterNumber !== null && !/^chapter\s+\d+/i.test(t)) {
    t = `Chapter ${chapterNumber}: ${t}`;
  }
  return t;
}

async function scanLibrary(): Promise<SeriesGroup[]> {
  if (!existsSync(PROJECTS_DIR)) return [];
  const entries = await readdir(PROJECTS_DIR, { withFileTypes: true });
  const seriesMap = new Map<string, SeriesGroup>();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const projName = entry.name;
    const outDir = join(PROJECTS_DIR, projName, 'out');
    if (!existsSync(outDir)) continue;

    const outFiles = (await readdir(outDir)).filter((f) => f.toLowerCase().endsWith('.mp4'));
    if (outFiles.length === 0) continue;

    // Smart Cut Picker: prefer newest upgraded cut (-animated / -live-action) over older stills,
    // or newest mtimeMs overall if all cuts are the same tier.
    const cutTier = (name: string): number => {
      if (/-animated\.mp4$/i.test(name)) return 2;
      if (/-live-action\.mp4$/i.test(name)) return 1;
      return 0;
    };
    let bestFile = outFiles[0];
    let bestStat = await stat(join(outDir, bestFile));
    let bestTier = cutTier(bestFile);
    for (let i = 1; i < outFiles.length; i++) {
      const f = outFiles[i];
      const st = await stat(join(outDir, f));
      const tier = cutTier(f);
      if (tier > bestTier || (tier === bestTier && st.mtimeMs > bestStat.mtimeMs)) {
        bestFile = f;
        bestStat = st;
        bestTier = tier;
      }
    }

    // Read screenplay.json metadata (title, seriesSlug, and whether it has 3D cel-shaded action beats)
    let spTitle = projName;
    let spSeriesSlug: string | undefined;
    let has3d = false;
    try {
      const raw = await readFile(join(PROJECTS_DIR, projName, 'screenplay.json'), 'utf8');
      const sp = JSON.parse(raw) as {
        title?: string;
        seriesSlug?: string;
        scenes?: Array<{ beats?: Array<{ scene3d?: unknown }> }>;
      };
      if (typeof sp.title === 'string' && sp.title.trim()) spTitle = sp.title.trim();
      if (typeof sp.seriesSlug === 'string' && sp.seriesSlug.trim()) spSeriesSlug = sp.seriesSlug.trim();
      has3d = Boolean(sp.scenes?.some((s) => s.beats?.some((b) => Boolean(b.scene3d))));
    } catch {
      // ok
    }

    const cutLabel =
      has3d && /-animated\.mp4$/i.test(bestFile) ? '3D + Lip-Sync'
      : has3d ? '3D Action'
      : /-animated\.mp4$/i.test(bestFile) ? 'Animated'
      : /-live-action\.mp4$/i.test(bestFile) ? 'Live Action'
      : '';

    // Optional cover image in projects/<proj>/media/cover.*
    let coverUrl: string | null = null;
    const mediaDir = join(PROJECTS_DIR, projName, 'media');
    if (existsSync(mediaDir)) {
      const mediaFiles = await readdir(mediaDir);
      const cover = mediaFiles.find((f) => /\.(png|jpg|jpeg|webp)$/i.test(f));
      if (cover) coverUrl = `/media/${encodeURIComponent(projName)}/${encodeURIComponent(cover)}`;
    }

    const meta = resolveSeriesMeta(projName, spSeriesSlug, spTitle);
    const ep: Episode = {
      id: `${projName}/${bestFile}`,
      projectName: projName,
      seriesId: meta.seriesId,
      chapterNumber: meta.chapterNumber,
      title: cleanEpisodeTitle(spTitle, projName, meta.chapterNumber),
      mp4File: bestFile,
      videoUrl: `/video/${encodeURIComponent(projName)}/${encodeURIComponent(bestFile)}?v=${Math.floor(bestStat.mtimeMs)}`,
      coverUrl,
      cutLabel,
      sizeBytes: bestStat.size,
      updatedAt: bestStat.mtime.toISOString(),
      mtimeMs: bestStat.mtimeMs,
    };

    let group = seriesMap.get(meta.seriesId);
    if (!group) {
      group = {
        id: meta.seriesId,
        title: meta.seriesTitle,
        subtitle: meta.isBook ? 'Animated Book Series' : 'Skits, Trailers & Ads',
        isBook: meta.isBook,
        coverUrl,
        episodes: [],
      };
      seriesMap.set(meta.seriesId, group);
    }
    if (!group.coverUrl && coverUrl) group.coverUrl = coverUrl;
    group.episodes.push(ep);
  }

  // Sort episodes inside each series (chapter 1..N for books; newest first for shorts)
  // and deduplicate re-rendered chapter numbers in books (keep the upgraded/newest cut).
  const result = Array.from(seriesMap.values());
  for (const g of result) {
    if (g.isBook) {
      const byChapter = new Map<number, Episode>();
      const unnumbered: Episode[] = [];
      for (const ep of g.episodes) {
        if (ep.chapterNumber === null) {
          unnumbered.push(ep);
          continue;
        }
        const prev = byChapter.get(ep.chapterNumber);
        if (!prev || ep.mtimeMs > prev.mtimeMs) {
          byChapter.set(ep.chapterNumber, ep);
        }
      }
      g.episodes = [...byChapter.values(), ...unnumbered];
      g.episodes.sort((a, b) => {
        const na = a.chapterNumber ?? 99999;
        const nb = b.chapterNumber ?? 99999;
        if (na !== nb) return na - nb;
        return a.projectName.localeCompare(b.projectName, undefined, { numeric: true });
      });
      const upgradedCount = g.episodes.filter((e) => e.cutLabel).length;
      if (upgradedCount > 0) {
        const has3dSeries = g.episodes.some((e) => e.cutLabel.includes('3D'));
        g.subtitle = has3dSeries ? '✨ 3D + Lip-Sync Series' : '✨ Animated Series';
      }
    } else {
      g.episodes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (g.id === 'bart-news-network') {
        g.subtitle = '🎙️ Martin Reyes · Daily Broadcasts';
      }
    }
  }

  // BNN News Network first, then Books (most episodes first), Shorts last
  result.sort((a, b) => {
    if (a.id === 'bart-news-network') return -1;
    if (b.id === 'bart-news-network') return 1;
    if (a.isBook !== b.isBook) return a.isBook ? -1 : 1;
    return b.episodes.length - a.episodes.length;
  });

  return result;
}

const app = express();
app.use(express.json());
app.use(express.static(join(ROOT, 'public')));

app.get('/', (_req, res) => {
  res.sendFile(join(ROOT, 'public', 'tv.html'));
});

app.get('/api/library', async (_req, res) => {
  try {
    const series = await scanLibrary();
    res.json({ series, totalEpisodes: series.reduce((n, s) => n + s.episodes.length, 0) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/qr', async (_req, res) => {
  try {
    const ip = getLanIp();
    const url = `http://${ip}:${PORT}/remote.html`;
    const svg = await QRCode.toString(url, {
      type: 'svg',
      margin: 2,
      color: { dark: '#0b0e14', light: '#ffffff' },
    });
    res.json({ ip, url, svg });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Serve optional cover/media images
app.get('/media/:project/:file', (req, res) => {
  const proj = basename(req.params.project);
  const file = basename(req.params.file);
  const p = join(PROJECTS_DIR, proj, 'media', file);
  if (!existsSync(p)) {
    res.status(404).end();
    return;
  }
  res.sendFile(p);
});

// Full HTTP 206 Byte-Range MP4 streaming (instant scrubbing, seeking, and Chromecast!)
app.get('/video/:project/:file', (req, res) => {
  const proj = basename(req.params.project);
  const file = basename(req.params.file);
  const videoPath = join(PROJECTS_DIR, proj, 'out', file);
  if (!existsSync(videoPath)) {
    res.status(404).send('Video not found');
    return;
  }
  const fileSize = statSync(videoPath).size;
  const range = req.headers.range;
  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    const start = match && match[1] ? parseInt(match[1], 10) : 0;
    const end = match && match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
    if (start >= fileSize || end < start) {
      res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': 'video/mp4',
    });
    createReadStream(videoPath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
    });
    createReadStream(videoPath).pipe(res);
  }
});

// ---- Real-Time WebSocket Remote Control Hub ----
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const tvs = new Set<WebSocket>();
const remotes = new Set<WebSocket>();
let lastTvState: Record<string, unknown> = {
  type: 'state',
  source: 'tv',
  status: 'idle',
  seriesId: null,
  seriesTitle: null,
  episodeId: null,
  episodeTitle: null,
  chapterNumber: null,
  currentTime: 0,
  duration: 0,
  volume: 1,
  autoPlay: true,
  tvConnected: false,
};

const castManager = new BartFlixCastManager({
  lanIp: getLanIp(),
  port: PORT,
  getLibrary: scanLibrary,
  onStateChange: (cst) => {
    broadcastToRemotes({
      type: 'state',
      source: 'chromecast',
      castActive: cst.active,
      castDeviceId: cst.deviceId,
      castDeviceName: cst.deviceName,
      status: cst.status,
      seriesId: cst.seriesId,
      seriesTitle: cst.seriesTitle,
      episodeId: cst.episodeId,
      episodeTitle: cst.episodeTitle,
      chapterNumber: cst.chapterNumber,
      currentTime: cst.currentTime,
      duration: cst.duration,
      autoPlay: cst.autoPlay,
      error: cst.error,
    });
  },
});

app.get('/api/cast/devices', (_req, res) => {
  res.json({ devices: castManager.listDevices(), state: castManager.getState() });
});

app.post('/api/cast/rescan', (_req, res) => {
  castManager.startDiscovery();
  setTimeout(() => {
    res.json({ devices: castManager.listDevices() });
  }, 2000);
});

function broadcastToRemotes(payload: Record<string, unknown>): void {
  const msg = JSON.stringify({
    ...payload,
    tvConnected: tvs.size > 0,
    castDevices: castManager.listDevices(),
  });
  for (const r of remotes) {
    if (r.readyState === WebSocket.OPEN) r.send(msg);
  }
}

function broadcastToTvs(payload: Record<string, unknown>): void {
  const msg = JSON.stringify(payload);
  for (const t of tvs) {
    if (t.readyState === WebSocket.OPEN) t.send(msg);
  }
}

wss.on('connection', (ws) => {
  let role: 'tv' | 'remote' | null = null;

  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === 'register') {
        role = msg.role === 'tv' ? 'tv' : 'remote';
        if (role === 'tv') {
          tvs.add(ws);
          broadcastToRemotes(lastTvState);
        } else {
          remotes.add(ws);
          const cst = castManager.getState();
          const initial = cst.active
            ? {
                type: 'state',
                source: 'chromecast',
                castActive: true,
                castDeviceId: cst.deviceId,
                castDeviceName: cst.deviceName,
                status: cst.status,
                seriesId: cst.seriesId,
                seriesTitle: cst.seriesTitle,
                episodeId: cst.episodeId,
                episodeTitle: cst.episodeTitle,
                chapterNumber: cst.chapterNumber,
                currentTime: cst.currentTime,
                duration: cst.duration,
                autoPlay: cst.autoPlay,
              }
            : lastTvState;
          ws.send(JSON.stringify({
            ...initial,
            tvConnected: tvs.size > 0,
            castDevices: castManager.listDevices(),
          }));
        }
        return;
      }

      if (msg.type === 'state' && role === 'tv') {
        lastTvState = { ...msg, source: 'tv', tvConnected: true };
        if (!castManager.getState().active) {
          broadcastToRemotes(lastTvState);
        }
        return;
      }

      if (msg.type === 'cmd') {
        const action = String(msg.action ?? '');
        const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : '';
        const useCast = Boolean(deviceId) || (msg.target === 'chromecast') || castManager.getState().active;

        if (useCast && msg.target !== 'tv') {
          try {
            if (action === 'playEpisode' && deviceId) {
              await castManager.castEpisode(deviceId, String(msg.seriesId ?? ''), String(msg.episodeId ?? ''));
            } else if (action === 'togglePlay') {
              castManager.togglePlay();
            } else if (action === 'play') {
              castManager.play();
            } else if (action === 'pause') {
              castManager.pause();
            } else if (action === 'stop') {
              castManager.stop();
            } else if (action === 'next') {
              await castManager.next();
            } else if (action === 'prev') {
              await castManager.prev();
            } else if (action === 'seek' && typeof msg.time === 'number') {
              castManager.seek(msg.time);
            } else if (action === 'setVolume' && typeof msg.volume === 'number') {
              castManager.setVolume(msg.volume);
            } else if (action === 'setAutoPlay') {
              castManager.setAutoPlay(Boolean(msg.autoPlay));
            }
          } catch (castErr) {
            broadcastToRemotes({
              type: 'state',
              source: 'chromecast',
              castActive: false,
              status: 'idle',
              error: castErr instanceof Error ? castErr.message : String(castErr),
            });
          }
          return;
        }

        broadcastToTvs(msg);
      }
    } catch {
      // ignore malformed messages
    }
  });

  ws.on('close', () => {
    if (role === 'tv') {
      tvs.delete(ws);
      broadcastToRemotes({ ...lastTvState, tvConnected: tvs.size > 0 });
    } else if (role === 'remote') {
      remotes.delete(ws);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLanIp();
  console.log(`BartFlix TV Theater:   http://localhost:${PORT}/`);
  console.log(`BartFlix Phone Remote: http://${ip}:${PORT}/remote.html`);
});
