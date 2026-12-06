(()=>{function fontCss() { return "Arial, sans-serif"; }
const fillClamp01 = (v) => Math.min(1, Math.max(0, v));
/**
 * Computes 0..1 fill progress for `line` at `t` seconds.
 * Uses piecewise word-level DTW timestamps when `line.words` is present, weighted by word length
 * so the horizontal sweep matches sung words and pauses naturally on mid-line rests.
 */
function lineFillShare(line, nextLineTime, t, totalSec, fillAnimation = true) {
    if (!fillAnimation)
        return t >= line.time ? 1 : 0;
    const end = line.end ?? nextLineTime ?? totalSec;
    if (t <= line.time)
        return 0;
    if (t >= end)
        return 1;
    const words = line.words;
    if (words && words.length > 1) {
        const weights = words.map((w, i) => Math.max(1, w.text.length + (i < words.length - 1 ? 0.5 : 0)));
        const totalWeight = weights.reduce((s, w) => s + w, 0) || 1;
        let filled = 0;
        for (let i = 0; i < words.length; i++) {
            const w = words[i];
            if (t >= w.end) {
                filled += weights[i];
            }
            else if (t > w.time) {
                const span = Math.max(0.05, w.end - w.time);
                filled += weights[i] * fillClamp01((t - w.time) / span);
                break;
            }
            else {
                break;
            }
        }
        return fillClamp01(filled / totalWeight);
    }
    return fillClamp01((t - line.time) / Math.max(0.1, end - line.time));
}
/**
 * Returns a 3-dot vocal cue (`lit`: 1 -> 2 -> 3) during the last 3 seconds before an upcoming line
 * whenever there was at least 4 seconds of instrumental intro or interlude before it.
 */
function vocalCueDots(lyrics, activeIdx, t) {
    const nextIdx = activeIdx + 1;
    if (nextIdx < 0 || nextIdx >= lyrics.length)
        return null;
    const next = lyrics[nextIdx];
    const prevEnd = activeIdx >= 0 ? (lyrics[activeIdx].end ?? lyrics[activeIdx].time + 2.5) : 0;
    const gap = next.time - prevEnd;
    if (gap < 4)
        return null;
    const left = next.time - t;
    if (left <= 0 || left > 3)
        return null;
    const lit = left > 2 ? 1 : left > 1 ? 2 : 3;
    return { targetIdx: nextIdx, lit };
}
/** Picks a smart 30-second clip start (first repeated chorus line, or ~20% into the song). */
function suggestClipStart(lyrics, duration, clipSec = 30) {
    const maxStart = Math.max(0, Math.floor(duration - Math.min(duration, clipSec)));
    if (maxStart === 0)
        return 0;
    const counts = new Map();
    for (const l of lyrics) {
        const norm = l.text.toLowerCase().replace(/[^a-z0-9а-яё]+/gi, ' ').trim();
        if (norm.length < 6)
            continue;
        const prev = counts.get(norm);
        if (!prev)
            counts.set(norm, { count: 1, firstTime: l.time, secondTime: l.time });
        else
            counts.set(norm, { count: prev.count + 1, firstTime: prev.firstTime, secondTime: prev.count === 1 ? l.time : prev.secondTime });
    }
    let best = null;
    for (const item of counts.values()) {
        if (item.count >= 2) {
            const candidate = item.firstTime >= 8 ? item.firstTime : item.secondTime;
            if (!best || item.count > best.count)
                best = { count: item.count, start: candidate };
        }
    }
    const raw = best ? Math.max(0, best.start - 0.5) : Math.min(25, duration * 0.22);
    return Math.min(maxStart, Math.max(0, Math.round(raw)));
}
function parseHexRgb(hex) {
    const m = hex.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (!m)
        return null;
    const h = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function relativeLuminance([r, g, b]) {
    const chan = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}
/** WCAG 2.1 contrast ratio (1..21) between two `#rgb`/`#rrggbb` colours, or null if unparseable. */
function contrastRatio(colorA, colorB) {
    const a = parseHexRgb(colorA);
    const b = parseHexRgb(colorB);
    if (!a || !b)
        return null;
    const l1 = relativeLuminance(a);
    const l2 = relativeLuminance(b);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
}
/** Silent title card before the audio and closing card after it, in seconds (see docs/video/). */
const INTRO_SEC = 2.5;
const OUTRO_SEC = 2.5;
const FPS = 30;
/** Space between lyric lines, as a share of the font size. */
const LINE_GAP_EM = 0.05;
/** Layout size of a frame; drawing always uses these units, the quality only scales them. */
function frameSize(format) {
    return format === 'reel' ? { width: 720, height: 1280 } : { width: 1280, height: 720 };
}
const QUALITY_OPTIONS = [
    { id: '480p', label: '480p', hint: 'лёгкий файл' },
    { id: '720p', label: '720p', hint: 'HD' },
    { id: '1080p', label: '1080p', hint: 'Full HD' },
];
const QUALITY = {
    '480p': { scale: 2 / 3, bitrate: 2_500_000 },
    '720p': { scale: 1, bitrate: 5_000_000 },
    '1080p': { scale: 1.5, bitrate: 10_000_000 },
};
/** Real pixel size of the video file for a format and quality (always even, as encoders need). */
function outputSize(format, quality) {
    const { width, height } = frameSize(format);
    const even = (n) => Math.round(n / 2) * 2;
    return { width: even(width * QUALITY[quality].scale), height: even(height * QUALITY[quality].scale) };
}
const QUALITY_KEY = 'kc_video_quality';
function getPreferredQuality() {
    try {
        const q = localStorage.getItem(QUALITY_KEY);
        if (q === '480p' || q === '720p' || q === '1080p')
            return q;
    }
    catch {
        // storage blocked
    }
    return '720p';
}
function setPreferredQuality(q) {
    try {
        localStorage.setItem(QUALITY_KEY, q);
    }
    catch {
        // storage blocked
    }
}
const wordSegmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;
const graphemeSegmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const graphemes = (s) => (graphemeSegmenter ? [...graphemeSegmenter.segment(s)].map((g) => g.segment) : [...s]);
/**
 * Pieces of a word too wide for one row: word boundaries of its language first (Japanese and
 * Chinese have no spaces; "a—b" splits at the dash), single characters when even a piece is too wide.
 */
function splitWide(ctx, word, maxW) {
    const parts = wordSegmenter ? [...wordSegmenter.segment(word)].map((s) => s.segment) : [word];
    return parts.flatMap((p) => (ctx.measureText(p).width > maxW ? graphemes(p) : [p]));
}
const wrapCache = new Map();
/** Splits a lyric line into rows that fit `maxW` (uses the context's current font). */
function wrapText(ctx, text, maxW) {
    const key = `${ctx.font}|${maxW}|${text}`;
    const cached = wrapCache.get(key);
    if (cached)
        return cached;
    // Each unit goes on the row after a space (a whole word) or glued to the previous piece.
    const units = [];
    for (const w of text.split(/\s+/).filter(Boolean)) {
        if (ctx.measureText(w).width <= maxW)
            units.push({ text: w, space: true });
        else
            splitWide(ctx, w, maxW).forEach((p, i) => units.push({ text: p, space: i === 0 }));
    }
    const rows = [];
    let row = '';
    for (const u of units) {
        const next = row ? row + (u.space ? ' ' : '') + u.text : u.text;
        if (row && ctx.measureText(next).width > maxW) {
            rows.push(row);
            row = u.text;
        }
        else
            row = next;
    }
    if (row)
        rows.push(row);
    const out = rows.length ? rows : [''];
    if (wrapCache.size > 5000)
        wrapCache.clear();
    wrapCache.set(key, out);
    return out;
}
/** Shortens text with an ellipsis so it fits on one row. */
function fitText(ctx, text, maxW) {
    if (ctx.measureText(text).width <= maxW)
        return text;
    let t = text;
    while (t.length > 1 && ctx.measureText(t + '…').width > maxW)
        t = t.slice(0, -1);
    return t + '…';
}
/** Loads the cover image and the author name once per render. */
async function prepareFrameAssets(karaoke) {
    let cover = null;
    const src = await resolveBlobUrl(karaoke.style?.coverImage);
    if (src) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.src = src;
        try {
            await img.decode();
            cover = img;
        }
        catch {
            cover = null;
        }
    }
    // Read once if no page watches the profile any more (a queued video can start after leaving the track).
    const author = await getAuthorAsync(karaoke);
    return { cover, author: author.name, authorTag: author.username ? '@' + author.username : author.name };
}
/** Same colour with an alpha, for any #rgb/#rrggbb (other formats are returned as is). */
function withAlpha(color, alpha) {
    const m = color.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (!m)
        return color;
    const h = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
    const n = parseInt(h, 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}
/**
 * The KaraokeCraft mark (three equaliser bars + wordmark), drawable anywhere in any size.
 * `x, y` is the top-left corner, `h` the height of the tallest bar. Returns the width drawn.
 */
function drawBrandMark(ctx, x, y, h, { accent = '#ffb547', color = '#f4f4f5', alpha = 0.75 } = {}) {
    const barW = h * 0.24;
    const step = barW + h * 0.16;
    ctx.save();
    ctx.globalAlpha *= alpha;
    ctx.fillStyle = accent;
    [0.6, 1, 0.8].forEach((k, i) => {
        ctx.beginPath();
        ctx.roundRect(x + i * step, y + h * (1 - k), barW, h * k, barW / 2);
        ctx.fill();
    });
    const textX = x + step * 3 + h * 0.15;
    ctx.fillStyle = color;
    ctx.font = `600 ${h * 0.78}px "Onest", sans-serif`;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText('KaraokeCraft', textX, y + h * 0.9);
    const w = textX + ctx.measureText('KaraokeCraft').width - x;
    ctx.restore();
    return w;
}
/** Draws `img` covering the w×h box (like CSS object-fit: cover). */
function drawCover(ctx, img, x, y, w, h) {
    const s = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const sw = w / s;
    const sh = h / s;
    ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, x, y, w, h);
}
/** Rounded square cover (or the accent colour with a note when there is no cover). */
function drawThumb(ctx, assets, x, y, size, ac) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, size, size, size * 0.16);
    ctx.clip();
    if (assets.cover)
        drawCover(ctx, assets.cover, x, y, size, size);
    else {
        ctx.fillStyle = ac;
        ctx.fillRect(x, y, size, size);
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        ctx.font = `700 ${size * 0.45}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText('♪', x + size / 2, y + size * 0.65);
    }
    ctx.restore();
}
/** Vinyl record with the cover as its label; it turns while the song plays. */
function drawVinyl(ctx, assets, cx, cy, r, t, ac, bg, label = 0.4) {
    const angle = t * Math.PI * 2 * 0.3; // 0.3 turns per second
    ctx.save();
    // Disc and grooves.
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#121214';
    ctx.fill();
    ctx.lineWidth = 1;
    for (let rr = r * (label + 0.04); rr < r * 0.97; rr += r * 0.022) {
        ctx.beginPath();
        ctx.arc(cx, cy, rr, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255,255,255,${0.035 + 0.025 * Math.sin(rr * 0.7)})`;
        ctx.stroke();
    }
    // Label (the cover) turns with the disc.
    const lr = r * label;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.arc(0, 0, lr, 0, Math.PI * 2);
    ctx.clip();
    if (assets.cover)
        drawCover(ctx, assets.cover, -lr, -lr, lr * 2, lr * 2);
    else {
        ctx.fillStyle = ac;
        ctx.fillRect(-lr, -lr, lr * 2, lr * 2);
        ctx.fillStyle = 'rgba(0,0,0,0.3)';
        ctx.fillRect(-lr, -lr * 0.08, lr * 2, lr * 0.16); // a stripe, so the turning is visible
    }
    ctx.restore();
    // Static light reflection on top, so the disc looks glossy while the label turns.
    if (typeof ctx.createConicGradient === 'function') {
        const sheen = ctx.createConicGradient(-Math.PI / 4, cx, cy);
        sheen.addColorStop(0, 'rgba(255,255,255,0)');
        sheen.addColorStop(0.07, 'rgba(255,255,255,0.09)');
        sheen.addColorStop(0.14, 'rgba(255,255,255,0)');
        sheen.addColorStop(0.5, 'rgba(255,255,255,0)');
        sheen.addColorStop(0.57, 'rgba(255,255,255,0.07)');
        sheen.addColorStop(0.64, 'rgba(255,255,255,0)');
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = sheen;
        ctx.fill();
    }
    // Spindle hole.
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.035, 0, Math.PI * 2);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.restore();
}
/**
 * Lyrics like the player: left-aligned, one size; sung lines in the fill colour (a bit
 * transparent), the current line filling left to right, upcoming lines dimmed.
 */
function drawLyrics(ctx, karaoke, t, totalSec, box, collect) {
    const ac = karaoke.style?.activeColor || '#ffb547';
    const tx = karaoke.style?.textColor || '#f4f4f5';
    const font = fontCss(karaoke.style?.font || 'Onest');
    const { x, top: minY, bottom: maxY, width: maxW, anchor: anchorY, fontSize } = box;
    const lyrics = karaoke.lyrics;
    const rowH = fontSize * 1.15;
    const gap = fontSize * LINE_GAP_EM;
    ctx.font = `700 ${fontSize}px ${font}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    const blocks = lyrics.map((l) => {
        const rows = wrapText(ctx, l.text, maxW);
        return { rows, widths: rows.map((r) => ctx.measureText(r).width) };
    });
    const tops = [];
    let acc = 0;
    blocks.forEach((b) => {
        tops.push(acc);
        acc += b.rows.length * rowH + gap;
    });
    const activeIdx = lyrics.reduce((a, line, idx) => (t >= line.time ? idx : a), -1);
    const cue = vocalCueDots(lyrics, activeIdx, t);
    // Smooth scroll: glide from the previous line to the active one over 0.35 s.
    let offset = (tops[0] ?? 0) - rowH - gap;
    if (activeIdx >= 0) {
        const from = activeIdx > 0 ? tops[activeIdx - 1] : tops[0] - rowH - gap;
        const k = Math.min(1, (t - lyrics[activeIdx].time) / 0.35);
        offset = from + (tops[activeIdx] - from) * (1 - Math.pow(1 - k, 3));
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, minY, ctx.canvas.width, maxY - minY);
    ctx.clip();
    const fade = (maxY - minY) * 0.12; // like the player's top/bottom mask
    blocks.forEach((b, idx) => {
        const top = anchorY + tops[idx] - offset;
        if (!collect && (top + b.rows.length * rowH < minY || top > maxY))
            return;
        if (cue && cue.targetIdx === idx) {
            const dotR = Math.max(4, fontSize * 0.11);
            const dotY = top - dotR * 1.8;
            for (let d = 0; d < 3; d++) {
                ctx.globalAlpha = d < cue.lit ? 0.95 : 0.25;
                ctx.fillStyle = d < cue.lit ? ac : tx;
                ctx.beginPath();
                ctx.arc(x + dotR + d * dotR * 3.1, dotY, dotR, 0, Math.PI * 2);
                ctx.fill();
            }
        }
        let p = 0;
        let alpha = 0.3;
        if (idx < activeIdx) {
            p = 1;
            alpha = 0.6; // sung lines: fill colour, a bit transparent
        }
        else if (idx === activeIdx) {
            p = lineShare(karaoke, idx, t, totalSec);
            alpha = 1;
        }
        const total = b.widths.reduce((s, w) => s + w, 0) || 1;
        let filled = p * total;
        b.rows.forEach((row, r) => {
            const rowTop = top + r * rowH;
            const y = rowTop + fontSize * 0.9;
            const mid = rowTop + rowH / 2;
            const edge = Math.min(1, Math.max(0, Math.min(mid - minY, maxY - mid) / fade));
            ctx.globalAlpha = alpha * edge;
            const w = b.widths[r];
            const fillW = Math.max(0, Math.min(w, filled));
            filled -= w;
            if (collect) {
                collect(idx, row, x, y, fontSize, alpha * edge, fillW);
                return;
            }
            if (fillW < w) {
                ctx.fillStyle = tx;
                ctx.fillText(row, x, y);
            }
            if (fillW > 0) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(x - 4, y - fontSize * 1.2, fillW + 4, fontSize * 1.6);
                ctx.clip();
                ctx.fillStyle = ac;
                ctx.fillText(row, x, y);
                ctx.restore();
            }
        });
    });
    ctx.restore();
    ctx.globalAlpha = 1;
}
const clamp01 = (v) => Math.min(1, Math.max(0, v));
/**
 * Where TikTok, Reels and Shorts (9:16) or the YouTube player (16:9) put their own buttons and
 * captions, as shares of the frame. Everything that matters stays inside.
 */
const SAFE = {
    reel: { top: 0.12, bottom: 0.22, left: 0.06, right: 0.15 },
    landscape: { top: 0.1, bottom: 0.14, left: 0.05, right: 0.05 },
};
function safeBox(format) {
    const { width, height } = frameSize(format);
    const s = format === 'reel' ? SAFE.reel : SAFE.landscape;
    return { x0: width * s.left, x1: width * (1 - s.right), y0: height * s.top, y1: height * (1 - s.bottom) };
}
/** The progress line sits PROGRESS_GAP to the left of the lyrics. */
const PROGRESS_W = 5;
const PROGRESS_GAP = 5;
/** Vertical progress line filled top to bottom: the rest in the text colour, the filled part in the fill colour. */
function drawVerticalProgress(ctx, karaoke, x, top, bottom, share) {
    const ac = karaoke.style?.activeColor || '#ffb547';
    const tx = karaoke.style?.textColor || '#f4f4f5';
    const h = bottom - top;
    ctx.fillStyle = withAlpha(tx, 0.16);
    ctx.beginPath();
    ctx.roundRect(x, top, PROGRESS_W, h, PROGRESS_W / 2);
    ctx.fill();
    ctx.fillStyle = ac;
    ctx.beginPath();
    ctx.roundRect(x, top, PROGRESS_W, Math.max(PROGRESS_W, h * clamp01(share)), PROGRESS_W / 2);
    ctx.fill();
}
/** Width drawBrandMark takes at height `h`. */
function brandMarkWidth(ctx, h) {
    ctx.save();
    ctx.font = `600 ${h * 0.78}px "Onest", sans-serif`;
    const w = h * 0.4 * 3 + h * 0.15 + ctx.measureText('KaraokeCraft').width;
    ctx.restore();
    return w;
}
const plateWidth = (ctx, h) => brandMarkWidth(ctx, h) + h * 1.5;
/** KaraokeCraft plate: a pill in the text colour with the mark in the background colour. */
function drawPlate(ctx, karaoke, x, y, h) {
    const tx = karaoke.style?.textColor || '#f4f4f5';
    const bg = karaoke.style?.backgroundColor || '#1d1b3a';
    ctx.fillStyle = tx;
    ctx.beginPath();
    ctx.roundRect(x, y, plateWidth(ctx, h), h * 2, h);
    ctx.fill();
    drawBrandMark(ctx, x + h * 0.75, y + h * 0.5, h, { accent: bg, color: bg, alpha: 1 });
}
/** "Artist · @author". */
const subtitle = (karaoke, assets) => [karaoke.artist, assets.authorTag ?? assets.author].filter(Boolean).join(' · ');
/** Turning vinyl with the title and "artist · @author" to its right, vertically centred on `cy`. */
function drawVinylRow(ctx, karaoke, assets, x, cy, r, t, maxRight, titlePx, subPx) {
    const ac = karaoke.style?.activeColor || '#ffb547';
    const tx = karaoke.style?.textColor || '#f4f4f5';
    const bg = karaoke.style?.backgroundColor || '#1d1b3a';
    drawVinyl(ctx, assets, x + r, cy, r, t, ac, bg, 0.55);
    const textX = x + r * 2.35;
    const maxW = maxRight - textX;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = tx;
    ctx.font = `700 ${titlePx}px "Unbounded", "Onest", sans-serif`;
    ctx.fillText(fitText(ctx, karaoke.title, maxW), textX, cy - titlePx * 0.15);
    ctx.fillStyle = withAlpha(tx, 0.7);
    ctx.font = `500 ${subPx}px "Onest", sans-serif`;
    ctx.fillText(fitText(ctx, subtitle(karaoke, assets), maxW), textX, cy + subPx * 1.2);
}
/** Record player arm: `k` 0 = resting beside the disc, 1 = on the record. */
function drawTonearm(ctx, cx, cy, r, k) {
    const px = cx + r * 1.08;
    const py = cy - r * 0.95;
    const a = 0.04 + 0.38 * (1 - Math.pow(1 - clamp01(k), 3));
    const len = r * 1.25;
    const ex = px - len * Math.sin(a);
    const ey = py + len * Math.cos(a);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#3a3a3d';
    ctx.lineWidth = r * 0.045;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.translate(ex, ey);
    ctx.rotate(a);
    ctx.fillStyle = '#2b2b2e';
    ctx.fillRect(-r * 0.05, -r * 0.02, r * 0.1, r * 0.14);
    ctx.restore();
    ctx.fillStyle = '#2b2b2e';
    ctx.beginPath();
    ctx.arc(px, py, r * 0.1, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#55555a';
    ctx.beginPath();
    ctx.arc(px, py, r * 0.04, 0, Math.PI * 2);
    ctx.fill();
}
/** Share of line `idx` already sung at `t` (uses word-level DTW timings when present). */
function lineShare(karaoke, idx, t, totalSec) {
    const line = karaoke.lyrics[idx];
    return lineFillShare(line, karaoke.lyrics[idx + 1]?.time, t, totalSec, karaoke.style?.fillAnimation !== false);
}
/**
 * «Караоке-ТВ»: the lyrics go in pairs, two lines at a time, without scrolling. The pair changes
 * once both are sung; inside it a line fills left to right like in the player.
 */
function drawLinePair(ctx, karaoke, t, totalSec, box, collect) {
    const lyrics = karaoke.lyrics;
    if (!lyrics.length)
        return;
    const ac = karaoke.style?.activeColor || '#ffb547';
    const tx = karaoke.style?.textColor || '#f4f4f5';
    const font = fontCss(karaoke.style?.font || 'Onest');
    const activeIdx = lyrics.reduce((a, line, idx) => (t >= line.time ? idx : a), -1);
    const first = Math.floor(Math.max(activeIdx, 0) / 2) * 2;
    const ids = [first, first + 1].filter((i) => i < lyrics.length);
    // Long lines: shrink the font until both lines fit the box.
    let fontSize = box.fontSize;
    let blocks = [];
    let height = 0;
    for (let i = 0; i < 5; i++) {
        ctx.font = `700 ${fontSize}px ${font}`;
        blocks = ids.map((id) => wrapText(ctx, lyrics[id].text, box.width));
        height = blocks.reduce((s, b) => s + b.length * fontSize * 1.18, 0) + fontSize * 0.45 * (blocks.length - 1);
        if (height <= box.bottom - box.top)
            break;
        fontSize *= 0.88;
    }
    const rowH = fontSize * 1.18;
    const appear = activeIdx < 0 ? 0.5 : 0.35 + 0.65 * clamp01((t - lyrics[first].time) / 0.25);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    let y = (box.top + box.bottom) / 2 - height / 2;
    blocks.forEach((rows, k) => {
        const idx = ids[k];
        const p = idx < activeIdx ? 1 : idx === activeIdx ? lineShare(karaoke, idx, t, totalSec) : 0;
        const widths = rows.map((r) => ctx.measureText(r).width);
        let filled = p * (widths.reduce((s, w) => s + w, 0) || 1);
        ctx.globalAlpha = appear;
        rows.forEach((row, r) => {
            const baseline = y + r * rowH + fontSize * 0.9;
            const fillW = Math.max(0, Math.min(widths[r], filled));
            filled -= widths[r];
            if (collect) {
                collect(idx, row, box.x, baseline, fontSize, appear, fillW);
                return;
            }
            if (fillW < widths[r]) {
                ctx.fillStyle = tx;
                ctx.fillText(row, box.x, baseline);
            }
            if (fillW > 0) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(box.x - 4, baseline - fontSize * 1.2, fillW + 4, fontSize * 1.6);
                ctx.clip();
                ctx.fillStyle = ac;
                ctx.fillText(row, box.x, baseline);
                ctx.restore();
            }
        });
        y += rows.length * rowH + fontSize * 0.45;
    });
    ctx.globalAlpha = 1;
}
/** 9:16 (docs/video/vertical-v2.md): plate on top, the player's lyric column, vinyl with the title below. */
function drawReelFrame(ctx, karaoke, t, totalSec, assets) {
    const { height } = frameSize('reel');
    const { x0, x1, y0, y1 } = safeBox('reel');
    drawPlate(ctx, karaoke, x0, y0 + 16, 24);
    const top = y0 + 101;
    const bottom = y1 - 149;
    const textX = x0 + PROGRESS_W + PROGRESS_GAP;
    drawVerticalProgress(ctx, karaoke, x0, top, bottom, t / totalSec);
    const textY = karaoke.style?.textY;
    const anchor = typeof textY === 'number'
        ? Math.min(bottom - 160, Math.max(top + 40, (height * textY) / 100 - 60))
        : top + (bottom - top) * 0.3;
    drawLyrics(ctx, karaoke, t, totalSec, { x: textX, top, bottom, width: x1 - textX, anchor, fontSize: 45 });
    drawVinylRow(ctx, karaoke, assets, x0, y1 - 69, 53, t, x1, 25, 19);
}
/** 16:9 «Пластинка+»: big vinyl with a tonearm on the left, the player's lyric column on the right. */
function drawVinylFrame(ctx, karaoke, t, totalSec, assets, armK) {
    const ac = karaoke.style?.activeColor || '#ffb547';
    const tx = karaoke.style?.textColor || '#f4f4f5';
    const bg = karaoke.style?.backgroundColor || '#1d1b3a';
    const { x0, x1, y0, y1 } = safeBox('landscape');
    drawPlate(ctx, karaoke, x0, y0, 19);
    const r = 171;
    const cx = x0 + r;
    const cy = y0 + 64 + r;
    drawVinyl(ctx, assets, cx, cy, r, t, ac, bg, 0.45);
    drawTonearm(ctx, cx, cy, r, armK);
    const barX = x0 + r * 2 + 93;
    const infoW = barX - 24 - x0;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = tx;
    ctx.font = '700 32px "Unbounded", "Onest", sans-serif';
    ctx.fillText(fitText(ctx, karaoke.title, infoW), x0, cy + r + 51);
    ctx.fillStyle = withAlpha(tx, 0.7);
    ctx.font = '500 20px "Onest", sans-serif';
    ctx.fillText(fitText(ctx, subtitle(karaoke, assets), infoW), x0, cy + r + 83);
    const textX = barX + PROGRESS_W + PROGRESS_GAP;
    drawVerticalProgress(ctx, karaoke, barX, y0, y1, t / totalSec);
    drawLyrics(ctx, karaoke, t, totalSec, { x: textX, top: y0, bottom: y1, width: x1 - textX, anchor: y0 + (y1 - y0) * 0.32, fontSize: 45 });
}
/** 16:9 «Караоке-ТВ»: small vinyl with the title and the plate on top, two big lines in the middle. */
function drawTvFrame(ctx, karaoke, t, totalSec, assets) {
    const { x0, x1, y0, y1 } = safeBox('landscape');
    const plateX = x1 - plateWidth(ctx, 19);
    drawPlate(ctx, karaoke, plateX, y0 + 8, 19);
    drawVinylRow(ctx, karaoke, assets, x0, y0 + 45, 45, t, plateX - 24, 27, 19);
    const barX = x0 + 27;
    const textX = barX + PROGRESS_W + PROGRESS_GAP;
    const top = y0 + 133;
    const bottom = y1 - 27;
    drawVerticalProgress(ctx, karaoke, barX, top, bottom, t / totalSec);
    drawLinePair(ctx, karaoke, t, totalSec, { x: textX, top, bottom, width: x1 - textX - 27, fontSize: 53 });
}
/**
 * Draws the song frame at `t` seconds of the AUDIO. `armK` lowers the tonearm of «Пластинка+»
 * (0 = resting, 1 = on the record).
 */
function drawKaraokeFrame(ctx, karaoke, format, t, totalSec = karaoke.duration || 40, assets = { cover: null, author: karaoke.authorName }, armK = 1) {
    const { width, height } = frameSize(format);
    ctx.globalAlpha = 1;
    ctx.fillStyle = karaoke.style?.backgroundColor || '#1d1b3a';
    ctx.fillRect(0, 0, width, height);
    if (format === 'reel')
        drawReelFrame(ctx, karaoke, t, totalSec, assets);
    else if (format === 'landscape-tv')
        drawTvFrame(ctx, karaoke, t, totalSec, assets);
    else
        drawVinylFrame(ctx, karaoke, t, totalSec, assets, armK);
}
window.drawKaraokeFrame = drawKaraokeFrame;
// The turning shot uses the same measured baselines and playback clock as both
// export templates. Match words by lyric and index even when a line wraps.
window.drawFormatTurn = function(ctx, track, t, duration, p) {
    const mix = (a, b, fraction = p) => a + (b - a) * fraction;
    const wide = safeBox('landscape');
    const reel = safeBox('reel');
    const assets = {cover: null, author: ''};
    const wideRail = wide.x0 + 27;
    const wideTop = wide.y0 + 133;
    const wideBottom = wide.y1 - 27;
    const reelTop = reel.y0 + 101;
    const reelBottom = reel.y1 - 149;
    const wideText = wideRail + PROGRESS_W + PROGRESS_GAP;
    const reelText = reel.x0 + PROGRESS_W + PROGRESS_GAP;
    // Coordinates in a square centred on the rotating viewport.
    const wideY = 280;
    const reelX = 280;
    const words = [new Map(), new Map()];
    function collector(side) {
        const counts = [];
        return (idx, row, x, y, size, alpha, fill) => {
            let offset = 0;
            for (const word of row.split(' ')) {
                const advance = ctx.measureText(row.slice(0, offset)).width;
                const width = ctx.measureText(word).width;
                const key = idx + '/' + (counts[idx] || 0);
                counts[idx] = (counts[idx] || 0) + 1;
                words[side].set(key, {word, size, alpha, fill: clamp01((fill - advance) / width),
                    x: x + advance + (side ? reelX : 0), y: y + (side ? 0 : wideY)});
                offset += word.length + 1;
            }
        };
    }
    drawLinePair(ctx, track, t, duration, {x:wideText, top:wideTop, bottom:wideBottom,
        width:wide.x1 - wideText - 27, fontSize:53}, collector(0));
    drawLyrics(ctx, track, t, duration, {x:reelText, top:reelTop, bottom:reelBottom,
        width:reel.x1 - reelText, anchor:1280 * .45 - 60, fontSize:45}, collector(1));
    const plate = mix(19, 24);
    drawPlate(ctx, track, mix(wide.x1 - plateWidth(ctx,19), reelX + reel.x0),
        mix(wideY + wide.y0 + 8, reel.y0 + 16), plate);
    // Carry the record around the left edge of the rotating frame. A straight
    // diagonal between its two positions would pass through the active lyric.
    const arc = Math.sin(Math.PI*p);
    drawVinylRow(ctx, track, assets, mix(wide.x0, reelX + reel.x0) - 38*arc,
        mix(wideY + wide.y0 + 45, reel.y1 - 69) + 200*arc, mix(45,53), t, reelX + reel.x1, mix(27,25),19);
    ctx.save();
    ctx.translate(640 + 150*arc*(1-p),640);
    ctx.scale(1-.22*arc,1-.22*arc);
    ctx.translate(-640,-640);
    drawVerticalProgress(ctx, track, mix(wideRail, reelX + reel.x0), mix(wideY + wideTop, reelTop),
        mix(wideY + wideBottom, reelBottom), t / duration);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, mix(wideY + wideTop, reelTop), 1280, mix(wideBottom-wideTop, reelBottom-reelTop));
    ctx.clip();
    for (const [key, dest] of words[1]) {
        const src = words[0].get(key);
        if (!src && dest.alpha === 0) continue;
        const first = words[1].get(key.split('/')[0] + '/0');
        const wraps = src && dest.y > first.y + 1;
        // Drop the wrapped tail onto its next baseline before sliding it left.
        const horizontal = wraps ? p*p*p : p;
        const vertical = wraps ? 1-Math.pow(1-p,4) : p;
        const x = src ? mix(src.x, dest.x,horizontal) : dest.x;
        const y = src ? mix(src.y, first.y) + (dest.y-first.y)*vertical : dest.y + (1-p)*35;
        const size = mix(src?.size ?? dest.size, dest.size);
        ctx.globalAlpha = src ? mix(src.alpha, dest.alpha) : dest.alpha * p*p*p;
        ctx.font = '700 ' + size + 'px Arial, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = track.style.textColor;
        ctx.fillText(dest.word, x, y);
        const filled = mix(src?.fill ?? dest.fill, dest.fill);
        if (filled > 0) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(x-1, y-size, 1+ctx.measureText(dest.word).width*filled, size*1.4);
            ctx.clip();
            ctx.fillStyle = track.style.activeColor;
            ctx.fillText(dest.word, x, y);
            ctx.restore();
        }
    }
    ctx.restore();
    ctx.restore();
};
window.karaokeFrameSize = frameSize;
})();
