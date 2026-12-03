'use client';

import React, { useMemo } from 'react';
import {
  Disc3,
  Monitor,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  Smartphone,
} from 'lucide-react';
import { fontCss } from '@/lib/fonts';
import { safeMediaUrl } from '@/lib/format';

export interface PreviewLineItem {
  id: string;
  text: string;
  time: number;
  end: number;
}

interface StudioPreviewProps {
  title: string;
  artist: string;
  coverImage?: string;
  lines: PreviewLineItem[];
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  hasRealAudio: boolean;
  demoAudio: boolean;
  audioName?: string;
  aspectRatio: 'v' | 'h';
  onAspectRatioChange: (next: 'v' | 'h') => void;
  font: string;
  fontSize: number;
  activeColor: string;
  textColor: string;
  backgroundColor: string;
  fillAnimation: boolean;
  textY: number;
  allowDrag: boolean;
  playbackRate: number;
  onTogglePlaybackRate: () => void;
  onTogglePlay: () => void;
  onSeek: (seconds: number) => void;
  onPrevLine: () => void;
  onNextLine: () => void;
  onResetTextY: () => void;
  frameRef: React.RefObject<HTMLDivElement | null>;
  blockRef: React.RefObject<HTMLDivElement | null>;
  onDragStart: (e: React.PointerEvent) => void;
  onDragMove: (e: React.PointerEvent) => void;
  onDragEnd: () => void;
  onBlockKey: (e: React.KeyboardEvent) => void;
}

const DEMO_PREVIEW_LINES: PreviewLineItem[] = [
  { id: 'demo-1', text: 'Город гаснет за стеклом', time: 0, end: 3.5 },
  { id: 'demo-2', text: 'Фонари плывут рекой', time: 3.5, end: 7 },
  { id: 'demo-3', text: 'Я держу твой голос в кармане', time: 7, end: 11 },
  { id: 'demo-4', text: 'Как проездной на всю зиму', time: 11, end: 15 },
];

const ZONE_TOP = 14;
const ZONE_BOTTOM = 88;
const ZONES = [1, 2, 3];

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function formatClock(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function StudioPreview({
  title,
  artist,
  coverImage,
  lines,
  currentTime,
  duration,
  isPlaying,
  hasRealAudio,
  demoAudio,
  audioName,
  aspectRatio,
  onAspectRatioChange,
  font,
  fontSize,
  activeColor,
  textColor,
  backgroundColor,
  fillAnimation,
  textY,
  allowDrag,
  playbackRate,
  onTogglePlaybackRate,
  onTogglePlay,
  onSeek,
  onPrevLine,
  onNextLine,
  onResetTextY,
  frameRef,
  blockRef,
  onDragStart,
  onDragMove,
  onDragEnd,
  onBlockKey,
}: StudioPreviewProps) {
  const isSampleLines = lines.length === 0;
  const effectiveLines = isSampleLines ? DEMO_PREVIEW_LINES : lines;
  const totalSec = Math.max(
    duration || 0,
    effectiveLines[effectiveLines.length - 1]?.end ?? 0,
    15
  );

  const activeIdx = useMemo(() => {
    let idx = -1;
    for (let i = 0; i < effectiveLines.length; i++) {
      if (currentTime >= effectiveLines[i].time) idx = i;
      else break;
    }
    return idx;
  }, [effectiveLines, currentTime]);

  const visibleWindow = useMemo(() => {
    const center = activeIdx >= 0 ? activeIdx : 0;
    const [before, after] = aspectRatio === 'v' ? [-2, 3] : [-1, 2];
    const items: Array<{ line: PreviewLineItem; idx: number }> = [];
    for (let offset = before; offset <= after; offset++) {
      const idx = center + offset;
      if (idx >= 0 && idx < effectiveLines.length) {
        items.push({ line: effectiveLines[idx], idx });
      }
    }
    return items;
  }, [activeIdx, aspectRatio, effectiveLines]);

  const coverSrc = safeMediaUrl(coverImage);
  const trackProgressPct = clamp01(currentTime / totalSec) * 100;
  const vinylStyle = {
    '--vinyl-accent': activeColor,
    '--vinyl-bg': backgroundColor,
  } as React.CSSProperties;

  const statusLabel = hasRealAudio
    ? audioName || 'Аудио загружено'
    : demoAudio
      ? 'Демо-мелодия'
      : 'Предпросмотр сцены';

  const frameVars = {
    '--sb': backgroundColor,
    '--sa': activeColor,
    '--st': textColor,
    '--sf': fontCss(font),
    '--sz': fontSize,
  } as React.CSSProperties;

  const renderLyricsBlock = (customStyle?: React.CSSProperties, draggable = false) => (
    <div
      ref={draggable ? blockRef : undefined}
      className={`st-lyrics ${draggable ? 'drag' : ''}`}
      style={customStyle}
      onPointerDown={draggable ? onDragStart : undefined}
      onPointerMove={draggable ? onDragMove : undefined}
      onPointerUp={draggable ? onDragEnd : undefined}
      onPointerCancel={draggable ? onDragEnd : undefined}
      onKeyDown={draggable ? onBlockKey : undefined}
      tabIndex={draggable ? 0 : undefined}
      aria-label={
        draggable
          ? 'Блок текста: перетащите по вертикали или используйте клавиши вверх и вниз'
          : undefined
      }
    >
      {visibleWindow.map(({ line, idx }) => {
        const isCurrent = idx === activeIdx;
        const isPast = activeIdx >= 0 && idx < activeIdx;
        let fillPct = 0;
        if (isPast) fillPct = 100;
        else if (isCurrent) {
          if (!fillAnimation) fillPct = 100;
          else {
            const end = line.end > line.time ? line.end : effectiveLines[idx + 1]?.time ?? totalSec;
            fillPct = clamp01((currentTime - line.time) / Math.max(0.15, end - line.time)) * 100;
          }
        }
        return (
          <button
            key={line.id}
            type="button"
            className={`st-line ${isCurrent ? 'on' : ''} ${isPast ? 'past' : ''}`}
            onClick={() => onSeek(line.time)}
            title={`Перейти к ${formatClock(line.time)}`}
          >
            <span style={{ '--w': `${fillPct.toFixed(1)}%` } as React.CSSProperties}>
              {line.text}
            </span>
          </button>
        );
      })}
      {isSampleLines && (
        <span className="st-sample-tag">Пример текста · замените на вкладке «Текст и тайминг»</span>
      )}
    </div>
  );

  return (
    <aside className="st-monitor" aria-label="Студийный предпросмотр видео">
      <div className="st-monitor-head">
        <div className="st-monitor-meta">
          <span className="st-live-dot" data-playing={isPlaying ? 'true' : 'false'} aria-hidden="true" />
          <span className="st-monitor-title">Монитор</span>
          <span className="st-monitor-badge">{statusLabel}</span>
        </div>

        <div className="st-monitor-tools">
          {allowDrag && Math.round(textY) !== 50 && (
            <button
              type="button"
              className="st-tool-btn"
              onClick={onResetTextY}
              title="Вернуть текст в центр кадра"
            >
              <RotateCcw className="ic" aria-hidden="true" />
              <span>По центру</span>
            </button>
          )}
          <div className="st-ratio-switch" role="group" aria-label="Формат кадра">
            <button
              type="button"
              aria-pressed={aspectRatio === 'v'}
              onClick={() => onAspectRatioChange('v')}
              title="Вертикальное видео 9:16 (Reels, Shorts, TikTok)"
            >
              <Smartphone className="ic" aria-hidden="true" />
              <span>9:16</span>
            </button>
            <button
              type="button"
              aria-pressed={aspectRatio === 'h'}
              onClick={() => onAspectRatioChange('h')}
              title="Горизонтальное видео 16:9 (Пластинка+)"
            >
              <Monitor className="ic" aria-hidden="true" />
              <span>16:9</span>
            </button>
          </div>
        </div>
      </div>

      <div className="st-stage">
        <div ref={frameRef} className={`st-frame ${aspectRatio}`} style={frameVars}>
          <div className="st-plate" aria-hidden="true">
            <span className="st-plate-bars">
              <i />
              <i />
              <i />
            </span>
            <span>KaraokeCraft</span>
          </div>

          {aspectRatio === 'v' ? (
            <>
              <div className="st-vtrack" aria-hidden="true">
                <i style={{ height: `${trackProgressPct.toFixed(1)}%` }} />
              </div>

              {allowDrag &&
                ZONES.map((z, i) => (
                  <div
                    key={z}
                    className="st-zone"
                    style={{ top: `${ZONE_TOP + ((ZONE_BOTTOM - ZONE_TOP) / 3) * i}%` }}
                  >
                    <span>Зона {z}</span>
                  </div>
                ))}

              {renderLyricsBlock(
                { top: `${textY}%`, transform: 'translateY(-50%)' },
                allowDrag
              )}

              <div className="st-vinyl-row">
                <div className={`st-vinyl sm ${isPlaying ? 'spin-slow' : ''}`} style={vinylStyle} aria-hidden="true">
                  <div className="st-vinyl-label">
                    {coverSrc ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={coverSrc} alt="" />
                    ) : (
                      <Disc3 className="st-vinyl-glyph" />
                    )}
                  </div>
                </div>
                <div className="st-vinyl-info">
                  <b>{title.trim() || 'Без названия'}</b>
                  <span>{artist.trim() || 'Исполнитель'}</span>
                </div>
              </div>
            </>
          ) : (
            <div className="st-landscape-grid">
              <div className="st-landscape-left">
                <div className={`st-vinyl lg ${isPlaying ? 'spin-slow' : ''}`} style={vinylStyle} aria-hidden="true">
                  <div className="st-vinyl-label">
                    {coverSrc ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={coverSrc} alt="" />
                    ) : (
                      <Disc3 className="st-vinyl-glyph" />
                    )}
                  </div>
                </div>
                <div className="st-vinyl-info lg">
                  <b>{title.trim() || 'Без названия'}</b>
                  <span>{artist.trim() || 'Исполнитель'}</span>
                </div>
              </div>
              <div className="st-landscape-right">
                <div className="st-vtrack h" aria-hidden="true">
                  <i style={{ height: `${trackProgressPct.toFixed(1)}%` }} />
                </div>
                {renderLyricsBlock(undefined, false)}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="st-player">
        <div className="st-seek-row">
          <span className="st-time">{formatClock(currentTime)}</span>
          <input
            type="range"
            className="st-slider"
            min={0}
            max={totalSec}
            step={0.1}
            value={Math.min(currentTime, totalSec)}
            aria-label="Позиция воспроизведения"
            aria-valuetext={`${formatClock(currentTime)} из ${formatClock(totalSec)}`}
            style={{ '--slider-progress': `${trackProgressPct.toFixed(2)}%` } as React.CSSProperties}
            onChange={(e) => onSeek(parseFloat(e.target.value))}
          />
          <span className="st-time">{formatClock(totalSec)}</span>
        </div>

        <div className="st-transport">
          <div className="st-transport-group">
            <button
              type="button"
              className="st-icon-btn"
              onClick={onPrevLine}
              title="К предыдущей строке"
              aria-label="Предыдущая строка"
            >
              <SkipBack className="ic" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="st-play-btn"
              onClick={onTogglePlay}
              aria-label={isPlaying ? 'Пауза' : 'Воспроизвести превью'}
              title={isPlaying ? 'Пауза' : 'Воспроизвести превью'}
            >
              {isPlaying ? <Pause className="ic" aria-hidden="true" /> : <Play className="ic" aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="st-icon-btn"
              onClick={onNextLine}
              title="К следующей строке"
              aria-label="Следующая строка"
            >
              <SkipForward className="ic" aria-hidden="true" />
            </button>
          </div>

          <div className="st-transport-info">
            <span className="st-line-pos">
              {effectiveLines.length > 0
                ? `Строка ${Math.max(1, activeIdx + 1)} / ${effectiveLines.length}`
                : 'Нет строк'}
            </span>
            <button
              type="button"
              className="st-speed-btn"
              onClick={onTogglePlaybackRate}
              title="Скорость воспроизведения (удобно замедлить до 0.75× при ручной разметке тайминга)"
            >
              {playbackRate}×
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
