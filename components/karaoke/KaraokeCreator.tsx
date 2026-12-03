'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  AlignLeft,
  AlertCircle,
  Check,
  CheckCircle2,
  Disc3,
  Download,
  FileText,
  Globe,
  ImagePlus,
  Music,
  Palette,
  Play,
  Plus,
  Sparkles,
  Timer,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import { Karaoke, LyricLine, Visibility } from '@/lib/types';
import { useAuth } from '@/context/AuthContext';
import {
  saveKaraokeAsync,
  updateKaraokeAsync,
  applyLocalKaraokeVisibility,
  getKaraokeById,
  fetchKaraokeById,
  getKaraokes,
  artistSlug,
  initialRecommendationScore,
  uid,
  getGenres,
  MAX_GENRES,
  activeRestrictionUntilMs,
} from '@/lib/storage';
import { authedFetch } from '@/lib/moderation/client';
import { pluralRu, safeMediaUrl } from '@/lib/format';
import {
  StorageRefusedError,
  computeSha256Hex,
  extractStoragePathFromPublicUrl,
  isBlobRef,
  isCloudFileUrl,
  putBlob,
  resolveBlobUrl,
} from '@/lib/blob-store';
import type { PublicAsset } from '@/lib/audio/types';
import {
  DEFAULT_FONTS,
  POPULAR_FONTS,
  FONT_FILE_ACCEPT,
  FONT_FILE_MAX_BYTES,
  GOOGLE_FONT_NAME,
  fontCss,
  loadGoogleFont,
  loadCustomFont,
  looksLikeFont,
} from '@/lib/fonts';
import { alignLyrics, isAlignerOnline, localAccessState, LOCAL_ACCESS_HINT } from '@/lib/alignment';
import { useDownloads } from '@/context/DownloadsContext';
import { compressAudio, needsCompression } from '@/lib/audio-compress';
import { synthPlayer } from '@/lib/audio-synthesizer';
import CoverCropModal from '@/components/karaoke/CoverCropModal';
import AudioLibraryModal from '@/components/karaoke/AudioLibraryModal';
import StudioPreview, { PreviewLineItem } from '@/components/karaoke/StudioPreview';
import { cropToBlob, looksLikeImage, openImageFile, saveCover, type CropRect } from '@/lib/cover';

const TABS = [
  { id: 0, label: 'Трек и обложка', Icon: Music },
  { id: 1, label: 'Текст и тайминг', Icon: AlignLeft },
  { id: 2, label: 'Оформление', Icon: Palette },
  { id: 3, label: 'Публикация', Icon: Globe },
] as const;

const THEME_PRESETS = [
  { name: 'Полночь', bg: '#15142b', text: '#f4f4f5', active: '#ffb547' },
  { name: 'Янтарь', bg: '#1e140a', text: '#fef3c7', active: '#fb923c' },
  { name: 'Неон', bg: '#0f172a', text: '#e2e8f0', active: '#38bdf8' },
  { name: 'Изумруд', bg: '#0c201b', text: '#ecfdf5', active: '#34d399' },
  { name: 'Сцена', bg: '#18181b', text: '#fafafa', active: '#f472b6' },
] as const;

const ZONE_TOP = 14;
const ZONE_BOTTOM = 88;

const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|aac|flac|opus)$/i;
/** Storage limit for the uploaded (possibly compressed) file. */
const AUDIO_MAX_BYTES = 40 * 1024 * 1024;
/** Biggest original we try to compress in the browser (a ~20-minute WAV). */
const AUDIO_SOURCE_MAX_BYTES = 250 * 1024 * 1024;

const SAMPLE_TEXT = `Город гаснет за стеклом
Фонари плывут рекой
Я держу твой голос в кармане
Как проездной на всю зиму`;

interface Line {
  id: string;
  text: string;
  time: number;
  end: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));

function formatClock(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function mapAudioApiError(code: string | undefined, fallback = 'Не удалось сохранить аудио. Попробуйте ещё раз.'): string {
  if (code === 'blocked_hash') return 'Этот файл ранее был удалён по жалобе на авторские права.';
  if (code === 'asset_unavailable') return 'Этот файл временно недоступен.';
  if (code === 'rate_limited') return 'Слишком много запросов. Попробуйте через минуту.';
  return fallback;
}

async function probeAudioDurationSec(file: Blob): Promise<number | null> {
  if (typeof window === 'undefined') return null;
  const objectUrl = URL.createObjectURL(file);
  try {
    const dur = await new Promise<number | null>((resolve) => {
      const audio = new Audio();
      const timer = window.setTimeout(() => resolve(null), 2500);
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => {
        window.clearTimeout(timer);
        const rounded = Math.round(audio.duration);
        resolve(Number.isFinite(rounded) && rounded >= 1 && rounded <= 7200 ? rounded : null);
      };
      audio.onerror = () => {
        window.clearTimeout(timer);
        resolve(null);
      };
      audio.src = objectUrl;
    });
    return dur;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function parseLrc(text: string): Line[] {
  const out: Line[] = [];
  const re = /\[(\d{1,2}):(\d{2}(?:\.\d{1,3})?)\](.*)/;
  text.split('\n').forEach((l, idx) => {
    const m = l.match(re);
    const t = m?.[3].trim();
    if (m && t) {
      const start = parseInt(m[1], 10) * 60 + parseFloat(m[2]);
      out.push({ id: `l-${idx}-${Date.now()}`, text: t, time: round1(start), end: round1(start + 3.5) });
    }
  });
  return out.map((l, i) => ({ ...l, end: out[i + 1] ? round1(Math.min(l.end, out[i + 1].time)) : l.end }));
}

/** `editId` switches the studio to editing an existing karaoke of the signed-in author. */
export default function KaraokeCreator({ editId }: { editId?: string } = {}) {
  const router = useRouter();
  const { user, isLoading, openAuthPrompt, ensureVerified } = useAuth();
  const { startDownload } = useDownloads();

  const [activeTab, setActiveTab] = useState(0);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Audio & metadata
  const [audioRef_, setAudioRef] = useState<string | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioName, setAudioName] = useState('');
  const [audioDuration, setAudioDuration] = useState(0);
  const [demoAudio, setDemoAudio] = useState(false);
  const [audioDragOver, setAudioDragOver] = useState(false);
  const [audioAssetId, setAudioAssetId] = useState<string | null>(null);
  const [loadedAudioAssetId, setLoadedAudioAssetId] = useState<string | null>(null);
  const [draftKaraokeId, setDraftKaraokeId] = useState<string | null>(null);
  const [audioRemovedBanner, setAudioRemovedBanner] = useState(false);
  const [audioChecking, setAudioChecking] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [duplicatePrompt, setDuplicatePrompt] = useState<{ file: File; durationSec: number | null; asset: PublicAsset } | null>(null);
  const [pendingUpload, setPendingUpload] = useState<{
    file: File;
    durationSec: number | null;
    title: string;
    artist: string;
    isPublic: boolean;
    rightsConfirmed: boolean;
  } | null>(null);

  const [title, setTitle] = useState('');
  const [artist, setArtist] = useState('');
  const [description, setDescription] = useState('');
  const [genres, setGenres] = useState<string[]>([]);
  const [coverImage, setCoverImage] = useState<string | undefined>();
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const [coverSaving, setCoverSaving] = useState(false);

  // Lyrics & timing
  const [rawText, setRawText] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [stampCursor, setStampCursor] = useState(0);

  // Unified preview playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackTime, setPlaybackTime] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<1 | 0.75>(1);
  const playbackTimeRef = useRef(0);

  // Appearance
  const [font, setFont] = useState('Onest');
  const [fontFile, setFontFile] = useState<string | undefined>();
  const [googleName, setGoogleName] = useState('');
  const [activeColor, setActiveColor] = useState('#ffb547');
  const [textColor, setTextColor] = useState('#f4f4f5');
  const [backgroundColor, setBackgroundColor] = useState('#15142b');
  const [fontSize, setFontSize] = useState(32);
  const [fillAnimation, setFillAnimation] = useState(true);
  const [aspectRatio, setAspectRatio] = useState<'v' | 'h'>('v');
  const [textY, setTextY] = useState(50);

  // Visibility & publish
  const [visibility, setVisibility] = useState<Visibility>('public');
  const [rightsConfirmed, setRightsConfirmed] = useState(!!editId);

  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadShare, setUploadShare] = useState<number | null>(null);
  const [uploadPhase, setUploadPhase] = useState<'compress' | 'upload'>('upload');

  const [alignerOnline, setAlignerOnline] = useState<boolean | null>(null);
  const [aligning, setAligning] = useState(false);
  const [lineConfidence, setLineConfidence] = useState<Record<string, number>>({});

  const audioEl = useRef<HTMLAudioElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const blockRef = useRef<HTMLDivElement | null>(null);
  const dragGrab = useRef<number | null>(null);
  const toastTimer = useRef<NodeJS.Timeout | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), Math.max(2800, msg.length * 60));
  };

  const uploadBlockedUntil = activeRestrictionUntilMs(user, 'upload');
  const [editState, setEditState] = useState<'none' | 'loaded' | 'denied'>('none');
  const [originalVisibility, setOriginalVisibility] = useState<Visibility>('public');

  useEffect(() => {
    if (!editId || isLoading) return;
    let alive = true;
    void (async () => {
      const k = getKaraokeById(editId) ?? (await fetchKaraokeById(editId));
      if (!alive) return;
      if (!k || !user || (k.authorId !== user.id && user.role !== 'admin')) {
        setEditState('denied');
        return;
      }
      setTitle(k.title);
      setArtist(k.artist);
      setDescription(k.description || '');
      setGenres(k.tags.filter((t) => t !== 'караоке'));
      setCoverImage(k.style.coverImage);
      const removedAudio =
        k.visibility === 'restricted' &&
        typeof k.restrictedReason === 'string' &&
        k.restrictedReason.startsWith('audio_removed:');
      setAudioRemovedBanner(removedAudio);
      setAudioAssetId(removedAudio ? null : (k.audioAssetId ?? null));
      setLoadedAudioAssetId(k.audioAssetId ?? null);

      if (k.audioUrl && !removedAudio) {
        setAudioRef(k.audioUrl);
        setAudioName('Загруженный трек');
        const resolved = await resolveBlobUrl(k.audioUrl);
        if (alive) setAudioUrl(resolved);
      } else if (!k.audioUrl && !removedAudio) {
        setDemoAudio(true);
      }
      setAudioDuration(k.duration || 0);
      const loaded = k.lyrics.map((l, i) => ({
        id: l.id || `l-${i}`,
        text: l.text,
        time: l.time,
        end: l.end ?? k.lyrics[i + 1]?.time ?? l.time + 4,
      }));
      setLines(loaded);
      setRawText(loaded.map((l) => l.text).join('\n'));
      setFont(k.style.font || 'Onest');
      setFontFile(k.style.fontFile);
      if (k.style.fontFile) void loadCustomFont(k.style.font, k.style.fontFile).catch(() => {});
      else loadGoogleFont(k.style.font || 'Onest');
      setActiveColor(k.style.activeColor);
      setTextColor(k.style.textColor);
      setBackgroundColor(k.style.backgroundColor);
      setFontSize(k.style.fontSizePx || 32);
      setFillAnimation(k.style.fillAnimation !== false);
      setAspectRatio(k.style.aspectRatio === '16:9' || k.style.aspectRatio === 'h' ? 'h' : 'v');
      setTextY(k.style.textY ?? 50);
      setVisibility(k.visibility);
      setOriginalVisibility(k.visibility);
      setRightsConfirmed(true);
      setEditState('loaded');
    })();
    return () => {
      alive = false;
    };
  }, [editId, isLoading, user]);

  const knownArtists = useMemo(
    () => (typeof window === 'undefined' ? [] : [...new Set(getKaraokes().map((k) => k.artist))]),
    []
  );

  useEffect(() => () => { if (audioUrl && audioUrl.startsWith('blob:')) URL.revokeObjectURL(audioUrl); }, [audioUrl]);
  useEffect(() => () => { synthPlayer?.stop(); }, []);

  const previewDuration = useMemo(() => {
    const lastEnd = lines[lines.length - 1]?.end ?? 0;
    return Math.max(audioDuration || 0, lastEnd, 15);
  }, [audioDuration, lines]);

  // Smooth RAF timeline sync for both <audio> and demo synth playback
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;
    let lastTs = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastTs) / 1000;
      lastTs = now;
      if (audioUrl && audioEl.current) {
        const cur = audioEl.current.currentTime;
        playbackTimeRef.current = cur;
        setPlaybackTime(cur);
        if (!audioEl.current.paused) {
          rafId = requestAnimationFrame(tick);
        } else {
          setIsPlaying(false);
        }
      } else {
        const next = playbackTimeRef.current + dt * playbackRate;
        if (next >= previewDuration) {
          playbackTimeRef.current = 0;
          setPlaybackTime(0);
          synthPlayer?.stop();
          setIsPlaying(false);
          return;
        }
        playbackTimeRef.current = next;
        setPlaybackTime(next);
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, audioUrl, playbackRate, previewDuration]);

  const seekTo = (seconds: number) => {
    const clamped = Math.max(0, Math.min(previewDuration, round1(seconds)));
    playbackTimeRef.current = clamped;
    setPlaybackTime(clamped);
    if (audioUrl && audioEl.current) {
      audioEl.current.currentTime = clamped;
    }
  };

  const togglePlay = () => {
    if (isPlaying) {
      audioEl.current?.pause();
      synthPlayer?.stop();
      setIsPlaying(false);
      return;
    }
    if (audioUrl && audioEl.current) {
      audioEl.current.playbackRate = playbackRate;
      if (playbackTimeRef.current >= (audioEl.current.duration || previewDuration)) {
        audioEl.current.currentTime = 0;
        playbackTimeRef.current = 0;
        setPlaybackTime(0);
      }
      void audioEl.current.play().catch(() => {
        showToast('Не удалось запустить воспроизведение');
        setIsPlaying(false);
      });
      setIsPlaying(true);
      return;
    }
    if (!demoAudio && !audioRef_) setDemoAudio(true);
    synthPlayer?.playPreset('pop', playbackTimeRef.current);
    setIsPlaying(true);
  };

  const togglePlaybackRate = () => {
    const next: 1 | 0.75 = playbackRate === 1 ? 0.75 : 1;
    setPlaybackRate(next);
    if (audioEl.current) audioEl.current.playbackRate = next;
  };

  const jumpLine = (delta: -1 | 1) => {
    const targetList = lines.length > 0 ? lines : [
      { time: 0 },
      { time: 3.5 },
      { time: 7 },
      { time: 11 },
    ];
    let curIdx = 0;
    for (let i = 0; i < targetList.length; i++) {
      if (playbackTimeRef.current >= targetList[i].time) curIdx = i;
    }
    const nextIdx = Math.max(0, Math.min(targetList.length - 1, curIdx + delta));
    seekTo(targetList[nextIdx].time);
  };

  // ---------- Audio & Cover ----------
  const applyLibraryAsset = (asset: PublicAsset) => {
    audioEl.current?.pause();
    synthPlayer?.stop();
    setIsPlaying(false);
    playbackTimeRef.current = 0;
    setPlaybackTime(0);

    setAudioError(null);
    setPendingUpload(null);
    setDuplicatePrompt(null);
    setAudioAssetId(asset.id);
    setAudioRef(asset.url);
    setAudioUrl(asset.url);
    setAudioName(asset.title);
    setAudioDuration(asset.durationSec ?? 0);
    setDemoAudio(false);
    if (!title.trim()) setTitle(asset.title);
    if (!artist.trim() && asset.artist) setArtist(asset.artist);
  };

  const handleAudio = async (file?: File) => {
    if (!file) return;
    if (!(file.type.startsWith('audio/') || AUDIO_EXT.test(file.name))) {
      showToast('Нужен аудиофайл: mp3, wav, ogg, m4a, aac или flac');
      return;
    }
    if (file.size > AUDIO_SOURCE_MAX_BYTES) {
      showToast('Файл слишком большой — максимум 250 МБ');
      return;
    }
    if (!user) return openAuthPrompt('Чтобы загрузить песню, войдите или зарегистрируйтесь.');
    if (uploadBlockedUntil) {
      return showToast(`Загрузка треков ограничена до ${new Date(uploadBlockedUntil).toLocaleDateString('ru-RU')}`);
    }
    if (!(await ensureVerified())) return showToast('Подтвердите email по ссылке из письма, чтобы загружать песни');

    synthPlayer?.stop();
    setIsPlaying(false);
    playbackTimeRef.current = 0;
    setPlaybackTime(0);
    setAudioError(null);
    setPendingUpload(null);
    setDuplicatePrompt(null);

    if (needsCompression(file)) {
      setBusy(true);
      setUploadPhase('compress');
      setUploadShare(0);
      try {
        file = await compressAudio(file, setUploadShare);
      } catch {
        // keep original if browser compression fails
      } finally {
        setBusy(false);
        setUploadShare(null);
      }
    }
    if (file.size > AUDIO_MAX_BYTES) {
      showToast('Файл слишком большой даже после сжатия — максимум 40 МБ');
      return;
    }

    setAudioChecking(true);
    try {
      const sha256 = await computeSha256Hex(file);
      if (sha256) {
        const checkRes = await authedFetch<{ exists: boolean; asset?: PublicAsset }>('/api/audio/check', {
          method: 'POST',
          body: JSON.stringify({ sha256 }),
        });
        if (!checkRes.ok) {
          if (checkRes.code === 'blocked_hash' || checkRes.code === 'asset_unavailable' || checkRes.code === 'rate_limited') {
            const msg = mapAudioApiError(checkRes.code, checkRes.error);
            setAudioError(msg);
            showToast(msg);
            return;
          }
        } else if (checkRes.data?.exists && checkRes.data.asset) {
          const durationSec = await probeAudioDurationSec(file);
          setDuplicatePrompt({ file, durationSec, asset: checkRes.data.asset });
          return;
        }
      }
    } catch {
      // If SHA-256 check fails client-side, proceed to upload and let the server hash it
    } finally {
      setAudioChecking(false);
    }

    const durationSec = await probeAudioDurationSec(file);
    const defaultTitle = file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
    setPendingUpload({
      file,
      durationSec,
      title: defaultTitle || 'Без названия',
      artist: artist.trim(),
      isPublic: false,
      rightsConfirmed: false,
    });
  };

  const submitPendingUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingUpload) return;
    const cleanTitle = pendingUpload.title.trim();
    const cleanArtist = pendingUpload.artist.trim();
    if (!cleanTitle) {
      showToast('Укажите название песни');
      return;
    }
    if (pendingUpload.isPublic && !pendingUpload.rightsConfirmed) {
      showToast('Подтвердите права на публикацию файла в общую библиотеку');
      return;
    }

    setBusy(true);
    setUploadPhase('upload');
    setUploadShare(0);
    setAudioError(null);
    try {
      const ref = await putBlob(pendingUpload.file, 'audio', setUploadShare);
      const storagePath = extractStoragePathFromPublicUrl(ref);
      if (storagePath) {
        const regRes = await authedFetch<{ assetId: string; url: string; deduplicated: boolean }>('/api/audio/register', {
          method: 'POST',
          body: JSON.stringify({
            storagePath,
            title: cleanTitle,
            artist: cleanArtist,
            durationSec: pendingUpload.durationSec,
            isPublic: pendingUpload.isPublic,
            rightsConfirmed: pendingUpload.rightsConfirmed,
          }),
        });
        if (!regRes.ok || !regRes.data) {
          const msg = mapAudioApiError(regRes.code, 'Не удалось сохранить аудио. Попробуйте ещё раз.');
          setAudioError(msg);
          showToast(msg);
          setPendingUpload(null);
          return;
        }
        setAudioAssetId(regRes.data.assetId);
        setAudioRef(regRes.data.url);
        setAudioUrl(URL.createObjectURL(pendingUpload.file));
        setAudioName(cleanTitle);
        if (pendingUpload.durationSec) setAudioDuration(pendingUpload.durationSec);
        setDemoAudio(false);
        if (!title.trim()) setTitle(cleanTitle);
        if (!artist.trim() && cleanArtist) setArtist(cleanArtist);
        setPendingUpload(null);
        return;
      }

      if (isBlobRef(ref)) showToast('Не удалось загрузить песню в облако: пока она будет слышна только в этом браузере');
      setAudioAssetId(null);
      setAudioRef(ref);
      setAudioUrl(URL.createObjectURL(pendingUpload.file));
      setAudioName(cleanTitle);
      if (pendingUpload.durationSec) setAudioDuration(pendingUpload.durationSec);
      setDemoAudio(false);
      if (!title.trim()) setTitle(cleanTitle);
      if (!artist.trim() && cleanArtist) setArtist(cleanArtist);
      setPendingUpload(null);
    } catch (err) {
      const msg = err instanceof StorageRefusedError ? err.message : 'Не удалось сохранить аудио. Попробуйте ещё раз.';
      setAudioError(msg);
      showToast(msg);
    } finally {
      setBusy(false);
      setUploadShare(null);
    }
  };

  const clearAudio = () => {
    audioEl.current?.pause();
    synthPlayer?.stop();
    setIsPlaying(false);
    playbackTimeRef.current = 0;
    setPlaybackTime(0);
    setAudioAssetId(null);
    setAudioRef(null);
    setAudioUrl(null);
    setAudioName('');
    setAudioDuration(0);
    setDemoAudio(false);
    setPendingUpload(null);
    setDuplicatePrompt(null);
    setAudioError(null);
  };

  const enableDemoAudio = () => {
    clearAudio();
    setDemoAudio(true);
    showToast('Включена демо-мелодия — нажмите Play на мониторе справа');
  };

  const handleCover = async (file?: File) => {
    if (!file) return;
    if (!looksLikeImage(file)) return showToast('Для обложки нужно изображение: JPG, PNG или WebP');
    if (!user) return openAuthPrompt('Чтобы загрузить обложку, войдите или зарегистрируйтесь.');
    try {
      setCropSrc(await openImageFile(file));
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не удалось открыть картинку');
    }
  };

  const closeCrop = () => {
    if (cropSrc) URL.revokeObjectURL(cropSrc);
    setCropSrc(null);
  };

  const applyCrop = async (rect: CropRect) => {
    if (!cropSrc) return;
    setCoverSaving(true);
    try {
      setCoverImage(await saveCover(await cropToBlob(cropSrc, rect)));
      closeCrop();
      showToast('Обложка сохранена');
    } catch {
      showToast('Не удалось сохранить обложку, попробуйте ещё раз');
    } finally {
      setCoverSaving(false);
    }
  };

  const hasAudio = !!audioRef_ || demoAudio;
  const basicsOk = hasAudio && title.trim().length > 0;

  // ---------- Lyrics & Timing ----------
  const onTextChange = (v: string) => {
    setRawText(v);
    const texts = v.split('\n').map((s) => s.trim()).filter(Boolean);
    setLines((prev) => {
      let cursor = prev.length ? prev[prev.length - 1].end + 0.5 : 0;
      return texts.map((t, i) => {
        if (prev[i]) return { ...prev[i], text: t };
        const line = { id: `l-${Date.now()}-${i}`, text: t, time: round1(cursor), end: round1(cursor + 3.5) };
        cursor += 4;
        return line;
      });
    });
  };

  const addEmptyLine = () => {
    const start = lines.length > 0 ? round1(lines[lines.length - 1].end + 0.4) : round1(playbackTimeRef.current);
    const next = [...lines, { id: `l-${Date.now()}`, text: 'Новая строка', time: start, end: round1(start + 3.5) }];
    setLines(next);
    setRawText(next.map((l) => l.text).join('\n'));
    setStampCursor(next.length - 1);
  };

  // Check local aligner availability once when the timing tab opens
  useEffect(() => {
    if (activeTab !== 1) return;
    let alive = true;
    void localAccessState().then(async (state) => {
      if (state === 'granted' || state === 'unknown') {
        const ok = await isAlignerOnline();
        if (alive) setAlignerOnline(ok);
      }
    });
    return () => {
      alive = false;
    };
  }, [activeTab]);

  const runAutoTiming = async () => {
    if (!audioUrl || lines.length === 0) return showToast('Нужны аудиофайл и текст песни');
    if ((await localAccessState()) === 'denied') return showToast(LOCAL_ACCESS_HINT);
    const online = await isAlignerOnline(60_000);
    setAlignerOnline(online);
    if (!online) {
      return showToast(
        (await localAccessState()) === 'denied'
          ? LOCAL_ACCESS_HINT
          : 'Авто-тайминг сейчас недоступен — расставьте тайминги вручную или загрузите файл .lrc'
      );
    }
    if (lines.some((l) => l.time > 0) && !window.confirm('Заменить текущие тайминги автоматическими?')) return;
    setAligning(true);
    try {
      const blob = await (await fetch(audioUrl)).blob();
      const res = await alignLyrics(blob, audioName, lines.map((l) => l.text));
      const r2 = (n: number) => Math.round(n * 100) / 100;
      setLines((prev) => prev.map((l, i) => (res.lines[i] ? { ...l, time: r2(res.lines[i].time), end: r2(res.lines[i].end) } : l)));
      setLineConfidence(Object.fromEntries(lines.map((l, i) => [l.id, res.lines[i]?.confidence ?? 0])));
      const weak = res.lines.filter((l) => l.confidence < 0.5).length;
      showToast(
        `Готово за ${Math.round(res.elapsedMs / 1000)} с.` + (weak ? ` Проверьте строки с пометкой «?»: ${weak}` : ' Все строки распознаны')
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Авто-тайминг не удался');
    } finally {
      setAligning(false);
    }
  };

  const patchLine = (i: number, patch: Partial<Line>) =>
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  const removeLine = (i: number) => {
    const next = lines.filter((_, idx) => idx !== i);
    setLines(next);
    setRawText(next.map((l) => l.text).join('\n'));
    setStampCursor((c) => Math.max(0, Math.min(c, next.length - 1)));
  };

  const markNow = (i: number, field: 'time' | 'end') => {
    const t = round1(playbackTimeRef.current);
    patchLine(i, { [field]: t } as Partial<Line>);
  };

  const safeStampIdx = lines.length > 0 ? clamp(stampCursor, 0, lines.length - 1) : 0;

  const stampNextLineStart = () => {
    if (lines.length === 0) return;
    const t = round1(playbackTimeRef.current);
    setLines((prev) =>
      prev.map((line, idx) => {
        if (idx === safeStampIdx) {
          const nextStart = prev[idx + 1]?.time;
          const nextEnd = nextStart && nextStart > t ? nextStart : Math.max(line.end, round1(t + 3.5));
          return { ...line, time: t, end: nextEnd };
        }
        if (idx === safeStampIdx - 1 && t > line.time) {
          return { ...line, end: t };
        }
        return line;
      })
    );
    if (safeStampIdx < lines.length - 1) setStampCursor(safeStampIdx + 1);
  };

  const handleLrcFile = (file?: File) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = parseLrc(String(reader.result || ''));
      if (parsed.length === 0) return showToast('В файле не найдено строк с таймингами [мм:сс.xx]');
      setLines(parsed);
      setRawText(parsed.map((l) => l.text).join('\n'));
      setStampCursor(0);
      showToast(`Загружено строк: ${parsed.length}`);
    };
    reader.readAsText(file);
  };

  const timingProblems = lines.filter((l) => l.end <= l.time).length;

  const activeLineIdx = useMemo(() => {
    if (lines.length === 0) return -1;
    let a = -1;
    for (let i = 0; i < lines.length; i++) {
      if (playbackTime >= lines[i].time) a = i;
      else break;
    }
    return a;
  }, [lines, playbackTime]);

  // ---------- Fonts & Style ----------
  const pickFont = (name: string) => {
    setFont(name);
    setFontFile(undefined);
    loadGoogleFont(name);
  };

  const handleFontFile = async (file?: File) => {
    if (!file) return;
    if (!user) return openAuthPrompt('Чтобы загрузить свой шрифт, войдите или зарегистрируйтесь.');
    if (!(await looksLikeFont(file))) {
      showToast(`Принимаются только файлы шрифтов (${FONT_FILE_ACCEPT}) до ${FONT_FILE_MAX_BYTES / 1024 / 1024} МБ`);
      return;
    }
    try {
      const ref = await putBlob(file);
      const family = `custom-${uid()}`;
      await loadCustomFont(family, ref);
      setFont(family);
      setFontFile(ref);
      showToast('Шрифт загружен');
    } catch {
      showToast('Не удалось прочитать шрифт — файл повреждён');
    }
  };

  const applyGoogleFont = async () => {
    const name = googleName.trim();
    if (!GOOGLE_FONT_NAME.test(name)) return showToast('Введите название шрифта латиницей, например «Caveat»');
    loadGoogleFont(name);
    const timeout = new Promise<never[]>((r) => setTimeout(() => r([]), 4000));
    const faces = await Promise.race([document.fonts.load(`16px "${name}"`), timeout]);
    if (faces.length === 0) return showToast(`Шрифт «${name}» не найден в Google Fonts`);
    setFont(name);
    setFontFile(undefined);
    showToast(`Шрифт «${name}» подключён`);
  };

  const applyThemePreset = (preset: (typeof THEME_PRESETS)[number]) => {
    setBackgroundColor(preset.bg);
    setTextColor(preset.text);
    setActiveColor(preset.active);
  };

  // ---------- Lyrics block vertical drag ----------
  const blockHeightPct = () => {
    const f = frameRef.current;
    const b = blockRef.current;
    return f && b ? (b.offsetHeight / f.offsetHeight) * 100 : 30;
  };

  const clampCenter = (c: number) => {
    const half = blockHeightPct() / 2;
    const lo = ZONE_TOP + half;
    const hi = ZONE_BOTTOM - half;
    return lo > hi ? (ZONE_TOP + ZONE_BOTTOM) / 2 : clamp(c, lo, hi);
  };

  const onDragStart = (e: React.PointerEvent) => {
    const f = frameRef.current;
    const b = blockRef.current;
    if (!f || !b) return;
    const rect = f.getBoundingClientRect();
    const center = rect.top + (textY / 100) * rect.height;
    dragGrab.current = e.clientY - center;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onDragMove = (e: React.PointerEvent) => {
    if (dragGrab.current === null || !frameRef.current) return;
    const rect = frameRef.current.getBoundingClientRect();
    setTextY(clampCenter(((e.clientY - dragGrab.current - rect.top) / rect.height) * 100));
  };

  const onDragEnd = () => {
    dragGrab.current = null;
  };

  const onBlockKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowUp') setTextY((y) => clampCenter(y - 2));
    else if (e.key === 'ArrowDown') setTextY((y) => clampCenter(y + 2));
    else return;
    e.preventDefault();
  };

  // ---------- Publish & Preview Data ----------
  const finalLines: LyricLine[] = useMemo(
    () =>
      lines.map((l, i) => ({
        id: l.id,
        time: l.time,
        end: l.end > l.time ? l.end : lines[i + 1]?.time ?? l.time + 4,
        text: l.text,
      })),
    [lines]
  );

  const previewItems: PreviewLineItem[] = useMemo(
    () => finalLines.map((l) => ({ id: l.id, text: l.text, time: l.time, end: l.end ?? l.time + 4 })),
    [finalLines]
  );

  const styleObj = {
    font,
    fontFile,
    textColor,
    activeColor,
    backgroundColor,
    fontSize: 'md' as const,
    fontSizePx: fontSize,
    textY: Math.round(textY),
    fillAnimation,
    aspectRatio: (aspectRatio === 'v' ? '9:16' : '16:9') as '9:16' | '16:9',
    coverImage,
  };

  const tagList = genres.slice(0, MAX_GENRES);
  const genreOptions = [...getGenres(), ...genres.filter((g) => !getGenres().includes(g))];
  const toggleGenre = (g: string) =>
    setGenres((cur) => (cur.includes(g) ? cur.filter((x) => x !== g) : cur.length >= MAX_GENRES ? cur : [...cur, g]));

  const previewKaraoke: Karaoke = {
    id: editId || 'preview',
    title: title.trim() || 'Без названия',
    artist: artist.trim() || 'Исполнитель',
    description,
    tags: tagList,
    duration: Math.ceil(previewDuration) || 40,
    audioUrl: audioRef_ ?? undefined,
    audioPreset: 'pop',
    style: styleObj,
    authorId: user?.id || 'guest',
    authorName: user?.name || 'Гость',
    likesCount: 0,
    viewsCount: 0,
    recommendationScore: 0,
    visibility: 'private',
    status: 'active',
    createdAt: new Date().toISOString(),
    lyrics: finalLines,
  };

  const handlePublish = async () => {
    if (!user) return openAuthPrompt('Чтобы опубликовать караоке, войдите или зарегистрируйтесь.');
    if (!editId && !(await ensureVerified())) return showToast('Подтвердите email по ссылке из письма, чтобы публиковать караоке');
    if (pendingUpload) {
      showToast('Завершите загрузку выбранного аудиофайла');
      setActiveTab(0);
      return;
    }
    if (audioError) {
      showToast(audioError);
      setActiveTab(0);
      return;
    }
    if (!hasAudio) {
      showToast('Загрузите аудио или выберите демо-мелодию');
      setActiveTab(0);
      return;
    }
    if (!title.trim()) {
      showToast('Введите название песни');
      setActiveTab(0);
      return;
    }
    if (finalLines.length === 0) {
      showToast('Добавьте текст песни на вкладке «Текст и тайминг»');
      setActiveTab(1);
      return;
    }
    if (visibility !== 'private' && !rightsConfirmed) {
      showToast('Подтвердите соблюдение авторских прав и правил платформы');
      setActiveTab(3);
      return;
    }
    if (!editId && uploadBlockedUntil) {
      return showToast(`Создание и загрузка треков ограничены до ${new Date(uploadBlockedUntil).toLocaleDateString('ru-RU')}`);
    }

    const existingArtist = knownArtists.find((a) => artistSlug(a) === artistSlug(artist));
    const existingTargetId = editId || draftKaraokeId;

    if (existingTargetId) {
      try {
        await updateKaraokeAsync(existingTargetId, {
          title: title.trim(),
          artist: existingArtist ?? (artist.trim() || 'Неизвестный исполнитель'),
          description: description.trim(),
          tags: tagList.length ? tagList : ['караоке'],
          duration: Math.ceil(audioDuration || (finalLines[finalLines.length - 1].end ?? 0) + 4) || 40,
          ...(audioAssetId ? {} : { audioUrl: audioRef_ ?? undefined }),
          style: styleObj,
          lyrics: finalLines,
        });
      } catch {
        showToast('Не удалось сохранить изменения трека');
        return;
      }

      if (
        editId &&
        visibility !== originalVisibility &&
        (visibility === 'public' || visibility === 'unlisted' || visibility === 'private')
      ) {
        const visRes = await authedFetch('/api/karaokes/visibility', {
          method: 'POST',
          body: JSON.stringify({ karaokeId: existingTargetId, visibility }),
        });
        if (visRes.ok) applyLocalKaraokeVisibility(existingTargetId, visibility);
        else showToast(visRes.error || 'Не удалось обновить видимость трека');
      }

      if (audioAssetId && audioAssetId !== loadedAudioAssetId) {
        const attachRes = await authedFetch<{ ok: boolean; audioUrl: string }>('/api/audio/attach', {
          method: 'POST',
          body: JSON.stringify({ karaokeId: existingTargetId, audioAssetId }),
        });
        if (!attachRes.ok) {
          const msg = mapAudioApiError(attachRes.code, 'Не удалось сохранить аудио. Попробуйте ещё раз.');
          setAudioError(msg);
          showToast(msg);
          return;
        }
        setLoadedAudioAssetId(audioAssetId);
        setAudioRemovedBanner(false);
      } else if (!audioAssetId && loadedAudioAssetId) {
        const detachRes = await authedFetch('/api/audio/detach', {
          method: 'POST',
          body: JSON.stringify({ karaokeId: existingTargetId }),
        });
        if (detachRes.ok) setLoadedAudioAssetId(null);
      } else if (!audioAssetId && audioRef_ && isCloudFileUrl(audioRef_)) {
        const syncRes = await authedFetch('/api/karaokes/sync-audio', {
          method: 'POST',
          body: JSON.stringify({ karaokeId: existingTargetId }),
        });
        if (!syncRes.ok && syncRes.status === 422) {
          showToast(syncRes.error || 'Этот файл ранее был удалён по жалобе на авторские права');
          return;
        }
      }

      showToast(editId ? 'Изменения сохранены' : 'Сохранено!');
      setTimeout(() => router.push(editId ? '/studio/content' : `/karaoke/${encodeURIComponent(existingTargetId)}`), 700);
      return;
    }

    const newId =
      (title.toLowerCase().trim().replace(/[^a-z0-9а-яё]+/gi, '-').replace(/^-+|-+$/g, '') || 'karaoke') +
      '-' +
      uid();

    const newKaraoke: Karaoke = {
      id: newId,
      title: title.trim(),
      artist: existingArtist ?? (artist.trim() || 'Неизвестный исполнитель'),
      description: description.trim(),
      tags: tagList.length ? tagList : ['караоке'],
      duration: Math.ceil(audioDuration || (finalLines[finalLines.length - 1].end ?? 0) + 4) || 40,
      audioUrl: audioRef_ ?? undefined,
      audioAssetId: null,
      audioPreset: 'pop',
      style: styleObj,
      authorId: user.id,
      authorName: user.name,
      authorAvatar: user.avatar,
      likesCount: 0,
      viewsCount: 0,
      recommendationScore: initialRecommendationScore(user.id),
      visibility,
      status: 'active',
      createdAt: new Date().toISOString(),
      lyrics: finalLines,
    };

    try {
      await saveKaraokeAsync(newKaraoke);
      setDraftKaraokeId(newKaraoke.id);
    } catch {
      showToast('Не удалось сохранить караоке. Проверьте соединение');
      return;
    }

    if (audioAssetId) {
      const attachRes = await authedFetch<{ ok: boolean; audioUrl: string }>('/api/audio/attach', {
        method: 'POST',
        body: JSON.stringify({ karaokeId: newKaraoke.id, audioAssetId }),
      });
      if (!attachRes.ok) {
        const msg = mapAudioApiError(attachRes.code, 'Не удалось сохранить аудио. Попробуйте ещё раз.');
        setAudioError(msg);
        showToast(msg);
        return;
      }
      setLoadedAudioAssetId(audioAssetId);
    } else if (audioRef_ && isCloudFileUrl(audioRef_)) {
      const syncRes = await authedFetch('/api/karaokes/sync-audio', {
        method: 'POST',
        body: JSON.stringify({ karaokeId: newKaraoke.id }),
      });
      if (!syncRes.ok && syncRes.status === 422) {
        showToast(syncRes.error || 'Этот файл ранее был удалён по жалобе на авторские права');
        return;
      }
    }

    showToast(
      visibility === 'public'
        ? 'Опубликовано!'
        : visibility === 'unlisted'
          ? 'Сохранено: доступно по ссылке'
          : 'Сохранено: видите только вы'
    );
    setTimeout(() => router.push(`/karaoke/${encodeURIComponent(newKaraoke.id)}`), 900);
  };

  const onTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (idx + TABS.length - 1) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    if (next === -1) return;
    e.preventDefault();
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  };

  if (isLoading) return <div style={{ minHeight: '60vh' }} />;

  if (editId && editState === 'denied') {
    return (
      <div className="pg" style={{ maxWidth: 520 }}>
        <h1 className="pg-h">Караоке недоступно</h1>
        <p className="pg-sub">Его нет, или оно принадлежит другому автору.</p>
        <Link href="/studio/content" className="bt pr">В Creator Studio</Link>
      </div>
    );
  }
  if (editId && editState !== 'loaded') return <div style={{ minHeight: '60vh' }} />;

  const readyToPublish = basicsOk && finalLines.length > 0 && (visibility === 'private' || rightsConfirmed);

  return (
    <>
      <audio
        ref={audioEl}
        src={audioUrl ?? undefined}
        preload="metadata"
        hidden
        onLoadedMetadata={(e) => setAudioDuration(e.currentTarget.duration || 0)}
        onEnded={() => {
          setIsPlaying(false);
          synthPlayer?.stop();
        }}
      />

      {cropSrc && <CoverCropModal src={cropSrc} busy={coverSaving} onCancel={closeCrop} onDone={applyCrop} />}

      {libraryOpen && (
        <AudioLibraryModal
          onClose={() => setLibraryOpen(false)}
          onSelect={applyLibraryAsset}
        />
      )}

      {duplicatePrompt && (
        <div
          className="mdl"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDuplicatePrompt(null);
          }}
        >
          <div role="dialog" aria-modal="true" aria-labelledby="dup-audio-title">
            <h3 id="dup-audio-title">Файл уже в библиотеке</h3>
            <p>
              {duplicatePrompt.asset.artist
                ? `Этот файл уже есть в библиотеке: ${duplicatePrompt.asset.title} — ${duplicatePrompt.asset.artist}. Использовать готовый, чтобы не загружать заново?`
                : `Этот файл уже есть в библиотеке: ${duplicatePrompt.asset.title}. Использовать готовый, чтобы не загружать заново?`}
            </p>
            <div className="row">
              <button
                type="button"
                className="bt pr"
                onClick={() => applyLibraryAsset(duplicatePrompt.asset)}
              >
                Использовать готовый
              </button>
              <button
                type="button"
                className="bt gh"
                onClick={() => setDuplicatePrompt(null)}
              >
                Отмена
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="st-shell">
        <header className="st-topbar">
          <div className="st-top-left">
            {editId && (
              <Link href="/studio/content" className="st-back-link">
                ← Студия
              </Link>
            )}
            <div className="st-title-wrap">
              <h1 className="st-title">{editId ? (title.trim() || 'Редактирование трека') : 'Студия караоке'}</h1>
              <div className="st-status-row">
                <span className={`st-status-pill ${hasAudio ? 'ok' : ''}`}>
                  {hasAudio ? <CheckCircle2 className="ic" aria-hidden="true" /> : <Music className="ic" aria-hidden="true" />}
                  {audioName ? 'Аудио готово' : demoAudio ? 'Демо-мелодия' : 'Без аудио'}
                </span>
                <span className={`st-status-pill ${finalLines.length > 0 && timingProblems === 0 ? 'ok' : timingProblems > 0 ? 'warn' : ''}`}>
                  {timingProblems > 0 ? <AlertCircle className="ic" aria-hidden="true" /> : <AlignLeft className="ic" aria-hidden="true" />}
                  {finalLines.length > 0
                    ? pluralRu(finalLines.length, 'строка', 'строки', 'строк', true)
                    : 'Нет текста'}
                </span>
              </div>
            </div>
          </div>

          <div className="st-top-actions">
            <button
              type="button"
              className="bt sm"
              onClick={() => startDownload(previewKaraoke, aspectRatio === 'h' ? 'landscape' : 'reel')}
              disabled={finalLines.length === 0}
              title={finalLines.length === 0 ? 'Сначала добавьте текст песни' : 'Скачать видео в выбранном формате'}
            >
              <Download className="ic" aria-hidden="true" />
              <span>Скачать видео</span>
            </button>
            <button type="button" className="bt sm pr" onClick={handlePublish}>
              {editId ? <Check className="ic" aria-hidden="true" /> : <Upload className="ic" aria-hidden="true" />}
              <span>{editId ? 'Сохранить' : visibility === 'public' ? 'Опубликовать' : 'Сохранить'}</span>
            </button>
          </div>
        </header>

        {audioRemovedBanner && (
          <p className="card sm err" role="alert" style={{ marginBottom: 16 }}>
            Аудиофайл этого караоке удалён. Выберите другой файл, чтобы вернуть его в каталог.
          </p>
        )}

        {uploadBlockedUntil && (
          <p className="card sm err" role="alert" style={{ marginBottom: 16 }}>
            Загрузка и публикация новых треков ограничена до {new Date(uploadBlockedUntil).toLocaleDateString('ru-RU')}.
          </p>
        )}

        <div className="st-grid">
          <div className="st-editor">
            <div className="st-tabs" role="tablist" aria-label="Разделы студии караоке">
              {TABS.map(({ id, label, Icon }) => (
                <button
                  key={id}
                  ref={(el) => { tabRefs.current[id] = el; }}
                  type="button"
                  id={`st-tab-${id}`}
                  role="tab"
                  aria-selected={activeTab === id}
                  aria-controls={`st-panel-${id}`}
                  tabIndex={activeTab === id ? 0 : -1}
                  className="st-tab"
                  onClick={() => setActiveTab(id)}
                  onKeyDown={(e) => onTabKeyDown(e, id)}
                >
                  <Icon className="ic" aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {/* ---------------- TAB 1: TRACK & COVER ---------------- */}
            <section
              id="st-panel-0"
              role="tabpanel"
              aria-labelledby="st-tab-0"
              hidden={activeTab !== 0}
              className="st-panel"
            >
              <div className="st-card">
                <div className="st-card-head">
                  <h2>Аудиодорожка</h2>
                  <div className="row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="bt sm"
                      onClick={() => {
                        if (!user) return openAuthPrompt('Чтобы открыть библиотеку аудио, войдите или зарегистрируйтесь.');
                        setLibraryOpen(true);
                      }}
                    >
                      <Music className="ic" aria-hidden="true" />
                      <span>Выбрать из библиотеки</span>
                    </button>
                    {hasAudio && (
                      <button type="button" className="lk sm" onClick={clearAudio}>
                        Сбросить
                      </button>
                    )}
                  </div>
                </div>

                <label
                  className={`st-dropzone ${audioDragOver ? 'drag' : ''} ${hasAudio ? 'loaded' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setAudioDragOver(true);
                  }}
                  onDragLeave={() => setAudioDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setAudioDragOver(false);
                    void handleAudio(e.dataTransfer.files?.[0]);
                  }}
                >
                  <Upload className="ic st-drop-ic" aria-hidden="true" />
                  <div className="st-drop-copy">
                    {audioChecking ? (
                      <>
                        <b>Проверяем файл…</b>
                        <span>Сверяем контрольную сумму с библиотекой</span>
                      </>
                    ) : busy ? (
                      <>
                        <b>{uploadPhase === 'compress' ? 'Сжимаю аудио' : 'Загрузка в облако'}… {Math.round((uploadShare ?? 0) * 100)}%</b>
                        <span
                          className="up-bar"
                          role="progressbar"
                          aria-label="Загрузка аудио"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round((uploadShare ?? 0) * 100)}
                        >
                          <i style={{ width: `${Math.round((uploadShare ?? 0) * 100)}%` }} />
                        </span>
                      </>
                    ) : audioName ? (
                      <>
                        <b>{audioName}</b>
                        <span>{audioDuration > 0 ? `Длительность ${formatClock(audioDuration)} · нажмите, чтобы заменить` : 'Нажмите или перетащите другой файл'}</span>
                      </>
                    ) : demoAudio ? (
                      <>
                        <b>Выбрана демо-мелодия</b>
                        <span>Нажмите или перетащите MP3/WAV, когда захотите загрузить свой трек</span>
                      </>
                    ) : (
                      <>
                        <b>Перетащите аудиофайл сюда или выберите на устройстве</b>
                        <span>MP3, WAV, OGG, M4A, AAC, FLAC · длинные WAV сожмутся автоматически</span>
                      </>
                    )}
                  </div>
                  <input
                    type="file"
                    hidden
                    accept="audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac"
                    onChange={(e) => {
                      void handleAudio(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                </label>

                {audioError && (
                  <p className="err sm" role="alert" style={{ margin: 0 }}>
                    {audioError}
                  </p>
                )}

                {pendingUpload && !busy && (
                  <form className="st-meta-form" onSubmit={(e) => void submitPendingUpload(e)}>
                    <div className="st-form-2">
                      <label className="fld">
                        Название песни
                        <input
                          type="text"
                          value={pendingUpload.title}
                          onChange={(e) => setPendingUpload({ ...pendingUpload, title: e.target.value })}
                          maxLength={120}
                          required
                        />
                      </label>
                      <label className="fld">
                        Исполнитель (необязательно)
                        <input
                          type="text"
                          value={pendingUpload.artist}
                          onChange={(e) => setPendingUpload({ ...pendingUpload, artist: e.target.value })}
                          maxLength={120}
                        />
                      </label>
                    </div>

                    <label className="st-toggle-row">
                      <input
                        type="checkbox"
                        checked={pendingUpload.isPublic}
                        onChange={(e) =>
                          setPendingUpload({
                            ...pendingUpload,
                            isPublic: e.target.checked,
                            rightsConfirmed: e.target.checked ? pendingUpload.rightsConfirmed : false,
                          })
                        }
                        style={{ accentColor: 'var(--ac)', width: 18, height: 18, marginTop: 2, flex: 'none' }}
                      />
                      <span>Добавить файл в общую библиотеку, чтобы другие могли выбрать его без загрузки</span>
                    </label>

                    {pendingUpload.isPublic && (
                      <label className="st-toggle-row">
                        <input
                          type="checkbox"
                          checked={pendingUpload.rightsConfirmed}
                          onChange={(e) => setPendingUpload({ ...pendingUpload, rightsConfirmed: e.target.checked })}
                          style={{ accentColor: 'var(--ac)', width: 18, height: 18, marginTop: 2, flex: 'none' }}
                          required
                        />
                        <span>Я подтверждаю, что имею право делиться этим файлом</span>
                      </label>
                    )}

                    <div className="row" style={{ gap: 8 }}>
                      <button
                        type="submit"
                        className="bt sm pr"
                        disabled={!pendingUpload.title.trim() || (pendingUpload.isPublic && !pendingUpload.rightsConfirmed)}
                      >
                        Загрузить файл
                      </button>
                      <button type="button" className="bt sm gh" onClick={() => setPendingUpload(null)}>
                        Отмена
                      </button>
                    </div>
                  </form>
                )}

                {!audioRef_ && !demoAudio && !pendingUpload && (
                  <div className="st-inline-note">
                    <span>Нет файла под рукой?</span>
                    <button type="button" className="bt sm gh" onClick={enableDemoAudio}>
                      <Sparkles className="ic" aria-hidden="true" />
                      <span>Включить демо-мелодию</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="st-card">
                <h2>Информация и обложка</h2>
                <div className="st-form-2">
                  <label className="fld">
                    Название песни *
                    <input
                      type="text"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="Ночной автобус"
                    />
                  </label>
                  <label className="fld">
                    Исполнитель
                    <input
                      type="text"
                      list="artists"
                      value={artist}
                      onChange={(e) => setArtist(e.target.value)}
                      placeholder="Лиза Ветер"
                    />
                    <datalist id="artists">{knownArtists.map((a) => <option key={a} value={a} />)}</datalist>
                  </label>
                </div>

                <label className="fld">
                  Описание
                  <textarea
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Короткая заметка о версии, тональности или альбоме"
                  />
                </label>

                <div className="st-cover-row">
                  <div className="st-cover-thumb" aria-hidden="true">
                    {safeMediaUrl(coverImage) ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={safeMediaUrl(coverImage)} alt="" />
                    ) : (
                      <Disc3 className="ic" />
                    )}
                  </div>
                  <div className="st-cover-meta">
                    <b>Обложка пластинки</b>
                    <span>Появится в каталоге и на виниле в центре кадра</span>
                    <div className="row" style={{ gap: 8, marginTop: 6 }}>
                      <label className="bt sm" style={{ cursor: 'pointer' }}>
                        <ImagePlus className="ic" aria-hidden="true" />
                        <span>{coverImage ? 'Заменить' : 'Выбрать фото'}</span>
                        <input
                          type="file"
                          hidden
                          accept="image/*,.heic,.heif"
                          onChange={(e) => {
                            void handleCover(e.target.files?.[0]);
                            e.target.value = '';
                          }}
                        />
                      </label>
                      {coverImage && (
                        <button type="button" className="bt sm gh" onClick={() => setCoverImage(undefined)}>
                          Убрать
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="fld">
                  <span>
                    Жанры <span className="sm">· {genres.length} из {MAX_GENRES}</span>
                  </span>
                  <div className="chips" role="group" aria-label="Жанры проекта">
                    {genreOptions.map((g) => {
                      const on = genres.includes(g);
                      return (
                        <button
                          key={g}
                          type="button"
                          className="chip"
                          aria-pressed={on}
                          disabled={!on && genres.length >= MAX_GENRES}
                          onClick={() => toggleGenre(g)}
                        >
                          {g}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>

            {/* ---------------- TAB 2: LYRICS & TIMING ---------------- */}
            <section
              id="st-panel-1"
              role="tabpanel"
              aria-labelledby="st-tab-1"
              hidden={activeTab !== 1}
              className="st-panel"
            >
              <div className="st-card">
                <div className="st-card-head">
                  <h2>Текст песни</h2>
                  <div className="st-tool-row">
                    <label className="bt sm" style={{ cursor: 'pointer' }}>
                      <FileText className="ic" aria-hidden="true" />
                      <span>Загрузить .lrc</span>
                      <input type="file" hidden accept=".lrc,.txt" onChange={(e) => handleLrcFile(e.target.files?.[0])} />
                    </label>
                    <button type="button" className="bt sm gh" onClick={() => onTextChange(SAMPLE_TEXT)}>
                      Пример текста
                    </button>
                    <button
                      type="button"
                      className="bt sm"
                      onClick={runAutoTiming}
                      disabled={aligning || !audioUrl || lines.length === 0}
                      aria-busy={aligning}
                      title={
                        !audioUrl
                          ? 'Авто-тайминг работает с загруженным аудиофайлом'
                          : alignerOnline === false
                            ? 'Сервис авто-тайминга сейчас не запущен'
                            : 'Расставить тайминги по аудио автоматически'
                      }
                    >
                      <Wand2 className="ic" aria-hidden="true" />
                      <span>{aligning ? 'Выравниваю…' : 'Авто-тайминг'}</span>
                    </button>
                  </div>
                </div>

                <textarea
                  rows={5}
                  value={rawText}
                  onChange={(e) => onTextChange(e.target.value)}
                  placeholder="Вставьте слова песни — каждая новая строка станет отдельной строкой караоке…"
                />

                {alignerOnline === false && (
                  <p className="mu sm" style={{ margin: 0 }}>
                    Локальный авто-тайминг не обнаружен — используйте живую разметку ниже или загрузите .lrc.
                  </p>
                )}
              </div>

              {lines.length > 0 && (
                <div className="st-card">
                  <div className="st-stamp-bar">
                    <div className="st-stamp-info">
                      <b>Живая разметка</b>
                      <span>
                        Строка #{safeStampIdx + 1}: «{lines[safeStampIdx]?.text.slice(0, 34)}
                        {(lines[safeStampIdx]?.text.length ?? 0) > 34 ? '…' : ''}»
                      </span>
                    </div>
                    <button type="button" className="bt sm pr" onClick={stampNextLineStart}>
                      <Timer className="ic" aria-hidden="true" />
                      <span>Отметить на {playbackTime.toFixed(1)} с</span>
                    </button>
                  </div>

                  <div className="st-timing-head" aria-hidden="true">
                    <span>#</span>
                    <span>Строка</span>
                    <span>Начало, с</span>
                    <span>Конец, с</span>
                    <span />
                  </div>

                  <div className="st-timing-list">
                    {lines.map((l, i) => {
                      const isCur = i === activeLineIdx;
                      const isStampTarget = i === safeStampIdx;
                      const lowConf = lineConfidence[l.id] !== undefined && lineConfidence[l.id] < 0.5;
                      const badTiming = l.end <= l.time;
                      return (
                        <div
                          key={l.id}
                          className={`st-trow ${isCur ? 'cur' : ''} ${isStampTarget ? 'target' : ''}`}
                        >
                          <button
                            type="button"
                            className={`st-row-num ${lowConf ? 'warn' : ''}`}
                            onClick={() => {
                              setStampCursor(i);
                              seekTo(l.time);
                            }}
                            title={
                              lowConf
                                ? 'Строка плохо распознана — нажмите, чтобы проверить'
                                : 'Перейти к началу этой строки'
                            }
                          >
                            {lowConf ? '?' : i + 1}
                          </button>

                          <input
                            className="in"
                            type="text"
                            value={l.text}
                            onChange={(e) => patchLine(i, { text: e.target.value })}
                            aria-label={`Текст строки ${i + 1}`}
                          />

                          <div className="st-time-cell">
                            <input
                              className="in st-num-in"
                              type="number"
                              step="0.1"
                              min="0"
                              value={l.time}
                              onChange={(e) => patchLine(i, { time: round1(parseFloat(e.target.value) || 0) })}
                              aria-label={`Начало строки ${i + 1}`}
                            />
                            <button
                              type="button"
                              className="st-cell-btn"
                              title="Поставить текущий момент"
                              onClick={() => markNow(i, 'time')}
                              aria-label={`Отметить начало строки ${i + 1} по текущему времени`}
                            >
                              <Timer className="ic" aria-hidden="true" />
                            </button>
                          </div>

                          <div className="st-time-cell">
                            <input
                              className="in st-num-in"
                              type="number"
                              step="0.1"
                              min="0"
                              value={l.end}
                              onChange={(e) => patchLine(i, { end: round1(parseFloat(e.target.value) || 0) })}
                              aria-label={`Конец строки ${i + 1}`}
                              style={badTiming ? { borderColor: '#f87171' } : undefined}
                            />
                            <button
                              type="button"
                              className="st-cell-btn"
                              title="Воспроизвести с этой строки"
                              onClick={() => {
                                seekTo(l.time);
                                if (!isPlaying) togglePlay();
                              }}
                              aria-label={`Перейти и прослушать строку ${i + 1}`}
                            >
                              <Play className="ic" aria-hidden="true" />
                            </button>
                          </div>

                          <button
                            type="button"
                            className="st-cell-btn del"
                            onClick={() => removeLine(i)}
                            aria-label={`Удалить строку ${i + 1}`}
                            title="Удалить строку"
                          >
                            <Trash2 className="ic" aria-hidden="true" />
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  <div className="st-timing-foot">
                    <button type="button" className="bt sm gh" onClick={addEmptyLine}>
                      <Plus className="ic" aria-hidden="true" />
                      <span>Добавить строку</span>
                    </button>
                    {timingProblems > 0 ? (
                      <span className="st-warn-txt">
                        У {pluralRu(timingProblems, 'строки', 'строк', 'строк', true)} конец раньше начала
                      </span>
                    ) : (
                      <span className="mu sm">Клик по строке в мониторе перематывает трек к ней</span>
                    )}
                  </div>
                </div>
              )}
            </section>

            {/* ---------------- TAB 3: STYLE ---------------- */}
            <section
              id="st-panel-2"
              role="tabpanel"
              aria-labelledby="st-tab-2"
              hidden={activeTab !== 2}
              className="st-panel"
            >
              <div className="st-card">
                <h2>Быстрые цветовые темы</h2>
                <div className="st-presets" role="group" aria-label="Готовые цветовые палитры">
                  {THEME_PRESETS.map((preset) => {
                    const selected =
                      backgroundColor.toLowerCase() === preset.bg &&
                      textColor.toLowerCase() === preset.text &&
                      activeColor.toLowerCase() === preset.active;
                    return (
                      <button
                        key={preset.name}
                        type="button"
                        className="st-preset-btn"
                        aria-pressed={selected}
                        onClick={() => applyThemePreset(preset)}
                      >
                        <span className="st-swatches" aria-hidden="true">
                          <i style={{ background: preset.bg }} />
                          <i style={{ background: preset.text }} />
                          <i style={{ background: preset.active }} />
                        </span>
                        <span>{preset.name}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="st-color-grid">
                  <label className="fld">
                    Активная строка
                    <div className="st-color-pick">
                      <input type="color" value={activeColor} onChange={(e) => setActiveColor(e.target.value)} />
                      <span>{activeColor.toUpperCase()}</span>
                    </div>
                  </label>
                  <label className="fld">
                    Основной текст
                    <div className="st-color-pick">
                      <input type="color" value={textColor} onChange={(e) => setTextColor(e.target.value)} />
                      <span>{textColor.toUpperCase()}</span>
                    </div>
                  </label>
                  <label className="fld">
                    Фон кадра
                    <div className="st-color-pick">
                      <input type="color" value={backgroundColor} onChange={(e) => setBackgroundColor(e.target.value)} />
                      <span>{backgroundColor.toUpperCase()}</span>
                    </div>
                  </label>
                </div>
              </div>

              <div className="st-card">
                <h2>Шрифт и расположение</h2>
                <span className="mu sm">Стандартные и популярные</span>
                <div className="fontgrid">
                  {[...DEFAULT_FONTS, ...POPULAR_FONTS].map((f) => (
                    <button
                      key={f}
                      type="button"
                      className="fontbtn"
                      style={{ fontFamily: fontCss(f) }}
                      aria-pressed={font === f && !fontFile}
                      onClick={() => pickFont(f)}
                    >
                      {f === 'Mono' ? 'Моно' : f}
                    </button>
                  ))}
                </div>

                <div className="st-font-upload">
                  <div className="row" style={{ flexWrap: 'nowrap', flex: '1 1 220px' }}>
                    <input
                      className="in"
                      type="text"
                      value={googleName}
                      onChange={(e) => setGoogleName(e.target.value)}
                      placeholder="Google Fonts: например Caveat"
                    />
                    <button type="button" className="bt sm" onClick={applyGoogleFont}>
                      Применить
                    </button>
                  </div>
                  <label className="bt sm" style={{ cursor: 'pointer' }}>
                    <Upload className="ic" aria-hidden="true" />
                    <span>{fontFile ? 'Файл подключён' : 'Свой шрифт'}</span>
                    <input
                      type="file"
                      hidden
                      accept={FONT_FILE_ACCEPT}
                      onChange={(e) => {
                        void handleFontFile(e.target.files?.[0]);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>

                <label className="fld">
                  <span className="st-range-head">
                    <span>Размер текста</span>
                    <span className="st-num-badge">{fontSize}px</span>
                  </span>
                  <input
                    type="range"
                    className="st-slider"
                    min={20}
                    max={56}
                    value={fontSize}
                    style={{ '--slider-progress': `${(((fontSize - 20) / 36) * 100).toFixed(1)}%` } as React.CSSProperties}
                    onChange={(e) => setFontSize(parseInt(e.target.value, 10))}
                  />
                </label>

                <label className="st-toggle-row">
                  <input
                    type="checkbox"
                    checked={fillAnimation}
                    onChange={(e) => setFillAnimation(e.target.checked)}
                    style={{ accentColor: 'var(--ac)', width: 18, height: 18, marginTop: 2, flex: 'none' }}
                  />
                  <span>
                    <b className="st-toggle-title">Плавная заливка строки слева направо</b>
                    <span className="st-toggle-sub">
                      {fillAnimation
                        ? 'Слова постепенно заполняются акцентным цветом в такт'
                        : 'Активная строка сразу целиком меняет цвет'}
                    </span>
                  </span>
                </label>

                <p className="mu sm" style={{ margin: 0 }}>
                  В вертикальном формате 9:16 блок текста можно перетаскивать вверх и вниз прямо на экране «Монитора» (или стрелками ↑ ↓).
                </p>
              </div>
            </section>

            {/* ---------------- TAB 4: PUBLISH ---------------- */}
            <section
              id="st-panel-3"
              role="tabpanel"
              aria-labelledby="st-tab-3"
              hidden={activeTab !== 3}
              className="st-panel"
            >
              <div className="st-card">
                <h2>Готовность к публикации</h2>
                <div className="st-checklist">
                  <button type="button" className={`st-check-item ${hasAudio ? 'ok' : ''}`} onClick={() => setActiveTab(0)}>
                    {hasAudio ? <CheckCircle2 className="ic" aria-hidden="true" /> : <X className="ic" aria-hidden="true" />}
                    <span>{audioName ? `Аудио: ${audioName}` : demoAudio ? 'Аудио: демо-мелодия' : 'Добавьте аудио или демо-мелодию'}</span>
                  </button>
                  <button type="button" className={`st-check-item ${title.trim() ? 'ok' : ''}`} onClick={() => setActiveTab(0)}>
                    {title.trim() ? <CheckCircle2 className="ic" aria-hidden="true" /> : <X className="ic" aria-hidden="true" />}
                    <span>{title.trim() ? `Название: «${title.trim()}»` : 'Укажите название песни'}</span>
                  </button>
                  <button type="button" className={`st-check-item ${finalLines.length > 0 ? 'ok' : ''}`} onClick={() => setActiveTab(1)}>
                    {finalLines.length > 0 ? <CheckCircle2 className="ic" aria-hidden="true" /> : <X className="ic" aria-hidden="true" />}
                    <span>
                      {finalLines.length > 0
                        ? `Текст готов (${pluralRu(finalLines.length, 'строка', 'строки', 'строк', true)})`
                        : 'Добавьте строки текста песни'}
                    </span>
                  </button>
                </div>
              </div>

              <div className="st-card">
                <h2>Кто сможет слушать</h2>
                <div className="st-choices" role="radiogroup" aria-label="Видимость караоке">
                  {(
                    [
                      ['public', 'Опубликовать в каталоге', 'Караоке появится в каталоге, на странице исполнителя и в вашем профиле.'],
                      ['unlisted', 'Доступ по ссылке', 'В общем каталоге не показывается, но открывается у всех по ссылке.'],
                      ['private', 'Приватный черновик', 'Видите только вы. Доступ можно открыть позже в Creator Studio.'],
                    ] as [Visibility, string, string][]
                  ).map(([v, label, text]) => (
                    <div
                      key={v}
                      className="choice"
                      role="radio"
                      aria-checked={visibility === v}
                      tabIndex={0}
                      onClick={() => setVisibility(v)}
                      onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && setVisibility(v)}
                    >
                      <input
                        type="radio"
                        checked={visibility === v}
                        onChange={() => setVisibility(v)}
                        style={{ accentColor: 'var(--ac)', marginTop: 4 }}
                      />
                      <div>
                        <b>{label}</b>
                        <span>{text}</span>
                      </div>
                    </div>
                  ))}
                </div>

                {visibility !== 'private' && (
                  <label className="st-toggle-row">
                    <input
                      type="checkbox"
                      checked={rightsConfirmed}
                      onChange={(e) => setRightsConfirmed(e.target.checked)}
                      style={{ accentColor: 'var(--ac)', width: 18, height: 18, marginTop: 2, flex: 'none' }}
                    />
                    <span>
                      Подтверждаю, что загружаемые материалы не нарушают права третьих лиц, и соглашаюсь с{' '}
                      <Link href="/terms" style={{ color: 'var(--ac)' }}>
                        правилами платформы
                      </Link>
                      .
                    </span>
                  </label>
                )}

                <div className="row" style={{ marginTop: 6 }}>
                  <button type="button" className="bt pr" onClick={handlePublish}>
                    {editId ? 'Сохранить изменения' : visibility === 'public' ? 'Опубликовать' : 'Сохранить'}
                  </button>
                  <button
                    type="button"
                    className="bt"
                    onClick={() => startDownload(previewKaraoke, aspectRatio === 'h' ? 'landscape' : 'reel')}
                    disabled={finalLines.length === 0}
                  >
                    <Download className="ic" aria-hidden="true" />
                    <span>Скачать видео</span>
                  </button>
                </div>

                {!user && (
                  <p className="mu sm" style={{ margin: 0 }}>
                    Предпросмотр работает без регистрации. Для сохранения в профиль и загрузки файлов понадобится вход в аккаунт.
                  </p>
                )}
                {user && !readyToPublish && (
                  <p className="mu sm" style={{ margin: 0 }}>
                    Заполните отмеченные крестиком пункты выше перед публикацией.
                  </p>
                )}
              </div>
            </section>
          </div>

          <StudioPreview
            title={title}
            artist={artist}
            coverImage={coverImage}
            lines={previewItems}
            currentTime={playbackTime}
            duration={previewDuration}
            isPlaying={isPlaying}
            hasRealAudio={!!audioUrl}
            demoAudio={demoAudio}
            audioName={audioName}
            aspectRatio={aspectRatio}
            onAspectRatioChange={setAspectRatio}
            font={font}
            fontSize={fontSize}
            activeColor={activeColor}
            textColor={textColor}
            backgroundColor={backgroundColor}
            fillAnimation={fillAnimation}
            textY={textY}
            allowDrag={activeTab === 2 && aspectRatio === 'v'}
            playbackRate={playbackRate}
            onTogglePlaybackRate={togglePlaybackRate}
            onTogglePlay={togglePlay}
            onSeek={seekTo}
            onPrevLine={() => jumpLine(-1)}
            onNextLine={() => jumpLine(1)}
            onResetTextY={() => setTextY(50)}
            frameRef={frameRef}
            blockRef={blockRef}
            onDragStart={onDragStart}
            onDragMove={onDragMove}
            onDragEnd={onDragEnd}
            onBlockKey={onBlockKey}
          />
        </div>
      </div>

      <div
        className={`ts ${toast ? 'on' : ''}`}
        id="ts"
        role="status"
        aria-live="polite"
        style={{ bottom: 24, visibility: toast ? 'visible' : 'hidden' }}
      >
        {toast}
      </div>
    </>
  );
}
