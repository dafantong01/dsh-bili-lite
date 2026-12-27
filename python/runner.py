# -*- coding: utf-8 -*-
"""
dsh-bili-lite runner —— 由 DSH 宿主插件 dsh-bili-lite 以子进程方式调用。
取数逻辑来自第三方 MIT 组件（见 LICENSE-bilibili-mcp.txt）。
本文件只做三件事：按命令调用它们、把结果归一成 JSON、给画面帧算 dHash 指纹。

用法: python runner.py <command> ['<json args>']
输出: 最后一行 "___BILI_JSON___" + JSON
"""
import sys, os, json, asyncio, io, base64, uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import mcp_server as S

_c = os.environ.get('BILI_CRED_FILE')
if _c:
    S.CRED_FILE = Path(_c)

MARK = '___BILI_JSON___'


def emit(obj):
    sys.stdout.write('\n' + MARK + json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def dhash_bytes(raw, hash_size=8):
    from PIL import Image
    im = Image.open(io.BytesIO(raw)).convert('L').resize((hash_size + 1, hash_size), Image.LANCZOS)
    px = list(im.getdata())
    bits = 0
    for row in range(hash_size):
        base = row * (hash_size + 1)
        for col in range(hash_size):
            bits = (bits << 1) | (1 if px[base + col] > px[base + col + 1] else 0)
    return bits


def parts_to_json(parts):
    texts, images = [], []
    for p in parts or []:
        t = getattr(p, 'type', None)
        if t == 'image':
            data = getattr(p, 'data', '') or ''
            h, luma = '', None
            try:
                raw = base64.b64decode(data)
                h = format(dhash_bytes(raw), '016x')
                from PIL import Image as _Image, ImageStat as _ImageStat
                im = _Image.open(io.BytesIO(raw)).convert('L')
                luma = round(float(_ImageStat.Stat(im).mean[0]), 1)
            except Exception:
                pass
            images.append({'mimeType': getattr(p, 'mimeType', 'image/jpeg'), 'data': data, 'hash': h, 'luma': luma})
        elif t == 'text':
            texts.append(getattr(p, 'text', '') or '')
    return texts, images


async def _timed_subtitle(v, info, cid):
    sl = await v.get_subtitle(cid=cid)
    subs = (sl or {}).get('subtitles') or []
    if not subs:
        return {'status': 'none', 'lines': []}
    target = None
    for s in subs:
        if s.get('lan') in ('ai-zh', 'zh-CN', 'zh'):
            target = s
            break
    if target is None:
        target = subs[0]
    url = target.get('subtitle_url', '')
    if url.startswith('//'):
        url = 'https:' + url
    raw = await S._fetch_bytes(url, S._image_headers())
    data = json.loads(raw.decode('utf-8'))
    lines = []
    for item in data.get('body', []):
        text = str(item.get('content', '')).strip()
        if not text:
            continue
        lines.append({'from': round(float(item.get('from', 0)), 2), 'to': round(float(item.get('to', 0)), 2), 'text': text})
    return {'status': 'ok', 'lang': target.get('lan_doc') or target.get('lan') or '', 'lines': lines}


async def _visual_scan(v, info, cid, duration, threshold=10, max_tiles=800):
    from PIL import Image
    snap = await v.get_video_snapshot(cid=cid, json_index=True, pvideo=False) or {}
    entries = S._snapshot_entries(snap, duration)
    if not entries:
        try:
            entries = await S._entries_from_pvdata(snap)
        except Exception:
            entries = []
    sheets = snap.get('image') or []
    tw = int(snap.get('img_x_size') or 480)
    th = int(snap.get('img_y_size') or 270)
    if not entries or not sheets:
        return {'error': 'no storyboard', 'sampled': 0, 'changes': 0, 'change_times': []}
    # sample about 30 tiles evenly across the storyboard (not every tile)
    SAMPLE_TARGET = 30
    if len(entries) > SAMPLE_TARGET:
        last = len(entries) - 1
        idxs = sorted({round(i * last / (SAMPLE_TARGET - 1)) for i in range(SAMPLE_TARGET)})
        entries = [entries[i] for i in idxs]
    cache = {}

    async def load_sheet(no):
        if no not in cache:
            raw = await S._fetch_bytes(sheets[no], S._image_headers())
            cache[no] = Image.open(io.BytesIO(raw)).convert('RGB')
        return cache[no]

    first = await load_sheet(0)
    cols0 = max(1, first.width // tw)
    rows0 = max(1, first.height // th)
    cap = cols0 * rows0
    hashes = []
    times = []
    darks = []
    for ts, tile in entries:
        sheet_no, pos = divmod(tile, cap)
        if sheet_no >= len(sheets):
            continue
        img = await load_sheet(sheet_no)
        cols = max(1, img.width // tw)
        col, row = pos % cols, pos // cols
        if (row + 1) * th > img.height or (col + 1) * tw > img.width:
            continue
        tile_img = img.crop((col * tw, row * th, (col + 1) * tw, (row + 1) * th)).convert('L').resize((9, 8), Image.LANCZOS)
        px = list(tile_img.getdata())
        bits = 0
        for r in range(8):
            base = r * 9
            for c in range(8):
                bits = (bits << 1) | (1 if px[base + c] > px[base + c + 1] else 0)
        hashes.append(bits)
        times.append(ts)
        # near-black frames (fade-out / end card) are not useful scene-change samples
        darks.append((sum(px) / max(1, len(px))) < 14.0)
    changes = [round(times[i], 1) for i in range(1, len(hashes)) if (not darks[i]) and bin(hashes[i] ^ hashes[i - 1]).count('1') > threshold]
    step = round((times[-1] - times[0]) / max(1, len(times) - 1), 2) if len(times) > 1 else 0
    return {'sampled': len(hashes), 'changes': len(changes), 'change_times': changes, 'step_sec': step, 'threshold': threshold, 'dark_frames': sum(1 for d in darks if d)}


def _fmt_ts(sec):
    t = max(0, int(round(float(sec or 0))))
    return f'{t // 3600:02d}:{(t % 3600) // 60:02d}:{t % 60:02d}'


def _pick_contact_entries(entries, lo, hi, max_tiles):
    """Pick at most max_tiles evenly across storyboard entries inside [lo, hi]."""
    n = max(1, int(max_tiles or 1))
    inside = [(float(ts), tile) for ts, tile in entries if lo <= float(ts) <= hi]
    if not inside:
        return []
    if len(inside) <= n:
        return inside
    last = len(inside) - 1
    idxs = sorted({round(i * last / (n - 1)) for i in range(n)}) if n > 1 else [0]
    return [inside[i] for i in idxs]


async def contact_sheet(bvid, from_s=None, to_s=None, max_tiles=24):
    """Build one low-res timestamped contact sheet from Bilibili's storyboard.

    Downloads only the storyboard sheets needed for the selected tiles; the
    full 10h storyboard is never eagerly fetched for a probe.
    """
    from PIL import Image, ImageDraw, ImageFont
    try:
        max_n = max(1, min(36, int(max_tiles or 24)))
        cred = _maybe_cred()
        v = S.video.Video(bvid=bvid, credential=cred)
        info = await v.get_info()
        duration = float(info.get('duration') or 0)
        pages = info.get('pages') or []
        cid = info.get('cid') or ((pages or [{}])[0].get('cid') or 0)
        if not cid:
            return {'ok': True, 'status': 'unavailable', 'reason': '拿不到 cid', 'cells': [], 'images': [], 'durationSec': duration}
        covered = float(pages[0].get('duration') or duration) if pages else duration
        covered = covered or duration
        snap = {}
        entries = []
        last_err = None
        for attempt in range(2):
            try:
                snap = await v.get_video_snapshot(cid=cid, json_index=True, pvideo=False) or {}
                last_err = None
            except Exception as e:
                snap, last_err = {}, e
            entries = S._snapshot_entries(snap, covered)
            if not entries:
                entries = await S._entries_from_pvdata(snap)
            if entries and (snap.get('image') or []):
                break
            if attempt < 1:
                await asyncio.sleep(0.4)
        base = {'ok': True, 'durationSec': duration, 'coveredSec': covered, 'pages': len(pages), 'coveragePartial': covered < duration - 1, 'cells': [], 'images': []}
        if not entries or not (snap.get('image') or []):
            return {**base, 'status': 'unavailable', 'reason': '故事板不可用或为空' + (': ' + str(last_err) if last_err else '')}
        lo = max(0.0, float(from_s)) if from_s is not None else 0.0
        hi = min(covered, float(to_s)) if to_s is not None else covered
        if hi <= lo:
            return {**base, 'status': 'unavailable', 'reason': '请求范围不在故事板覆盖范围内（故事板通常只覆盖第 1P）'}
        chosen = _pick_contact_entries(entries, lo, hi, max_n)
        if not chosen:
            return {**base, 'status': 'unavailable', 'reason': '该时间范围内没有故事板画面'}
        sheets = snap.get('image') or []
        tw = int(snap.get('img_x_size') or 480)
        th = int(snap.get('img_y_size') or 270)
        cell_w, cell_h, label_h, gap = 320, 180, 22, 3
        cols = 4 if len(chosen) <= 16 else 6
        rows = max(1, -(-len(chosen) // cols))
        canvas = Image.new('RGB', (cols * (cell_w + gap) + gap, rows * (cell_h + label_h + gap) + gap), (15, 23, 42))
        draw = ImageDraw.Draw(canvas)
        try:
            font = ImageFont.truetype('arial.ttf', 15)
        except Exception:
            try:
                font = ImageFont.load_default()
            except Exception:
                font = None
        cache = {}
        cells = []
        hashes = []
        failed = 0

        async def load_sheet(no):
            if no not in cache:
                if no < 0 or no >= len(sheets):
                    raise RuntimeError('storyboard sheet out of range')
                raw = await S._fetch_bytes(sheets[no], S._image_headers())
                cache[no] = Image.open(io.BytesIO(raw)).convert('RGB')
            return cache[no]

        first = await load_sheet(0)
        cap = max(1, first.width // tw) * max(1, first.height // th)
        for ts, tile in chosen:
            try:
                sheet_no, pos = divmod(int(tile), cap)
                sheet = await load_sheet(sheet_no)
                scols = max(1, sheet.width // tw)
                col, row = pos % scols, pos // scols
                if (row + 1) * th > sheet.height or (col + 1) * tw > sheet.width:
                    raise RuntimeError('storyboard tile out of bounds')
                tile_img = sheet.crop((col * tw, row * th, (col + 1) * tw, (row + 1) * th)).convert('RGB')
                g = tile_img.convert('L').resize((9, 8), Image.LANCZOS)
                px = list(g.getdata())
                bits = 0
                for rr in range(8):
                    base_i = rr * 9
                    for cc in range(8):
                        bits = (bits << 1) | (1 if px[base_i + cc] > px[base_i + cc + 1] else 0)
                tile_img = tile_img.resize((cell_w, cell_h), Image.LANCZOS)
            except Exception:
                failed += 1
                continue
            idx = len(cells)
            r, c = divmod(idx, cols)
            x = gap + c * (cell_w + gap)
            y = gap + r * (cell_h + label_h + gap)
            canvas.paste(tile_img, (x, y))
            draw.rectangle([x, y + cell_h, x + cell_w - 1, y + cell_h + label_h - 1], fill=(15, 23, 42))
            if font is not None:
                draw.text((x + 7, y + cell_h + 2), _fmt_ts(ts), fill=(248, 250, 252), font=font)
            hashes.append(bits)
            cells.append({'index': idx, 'row': r, 'col': c, 'timeSec': round(float(ts), 1), 'timeText': _fmt_ts(ts)})
        if not cells:
            return {**base, 'status': 'unavailable', 'reason': '联络表画面全部取数失败', 'failed': failed}
        out = io.BytesIO()
        canvas.save(out, format='JPEG', quality=86, optimize=True)
        pairs = max(0, len(hashes) - 1)
        near = sum(1 for i in range(1, len(hashes)) if bin(hashes[i] ^ hashes[i - 1]).count('1') <= 4)
        return {
            **base, 'status': 'ok', 'mimeType': 'image/jpeg',
            'images': [{'mimeType': 'image/jpeg', 'data': base64.b64encode(out.getvalue()).decode('ascii')}],
            'cells': cells, 'range': [lo, hi], 'requestedTiles': len(chosen), 'failed': failed,
            'repeatSignal': {'adjacentPairs': pairs, 'nearRepeats': near, 'ratio': round(near / pairs, 3) if pairs else None},
            'note': '联络表每格左下角有 HH:MM:SS 时间码；用 bili_look 的 at 指定时间点取高清帧。故事板通常只覆盖第 1P，coveragePartial 为 true 时要如实说明画面覆盖范围。',
        }
    except Exception as e:
        return {'ok': False, 'error': type(e).__name__ + ': ' + str(e)}


def _maybe_cred():
    """Prefer a saved credential; fall back to an anonymous one so public fields still work."""
    try:
        c = S.load_credential()
        if c is not None and getattr(c, 'sessdata', None):
            return c
    except Exception:
        pass
    try:
        return S.Credential()
    except Exception:
        return None


async def overview(bvid, comments_num=12):
    cred = _maybe_cred()
    v = S.video.Video(bvid=bvid, credential=cred)
    info = await v.get_info()
    pages = info.get('pages') or []
    cid = info.get('cid') or (pages[0].get('cid') if pages else 0)
    duration = float(info.get('duration') or 0)
    stat = info.get('stat') or {}
    owner = info.get('owner') or {}
    tags = []
    try:
        raw_tags = await v.get_tags()
        for t in raw_tags or []:
            if isinstance(t, dict):
                name = t.get('tag_name') or t.get('name')
                if name:
                    tags.append(str(name))
            elif t:
                tags.append(str(t))
    except Exception:
        tags = [t.get('tag_name') for t in (info.get('tag') or []) if t.get('tag_name')]
    # /x/web-interface/view now returns empty tname/tname_v2 for these videos; resolve names from the zone table instead
    tname = str(info.get('tname') or '').strip()
    tparent = ''
    try:
        from bilibili_api import video_zone as _vz
        _a, _b = _vz.get_zone_info_by_tid(int(info.get('tid') or 0))
        if isinstance(_a, dict):
            tparent = str(_a.get('name') or '')
        _sub = str(_b.get('name') or '') if isinstance(_b, dict) else ''
        if not tname:
            tname = _sub or tparent
    except Exception:
        pass
    basic = {
        'bvid': info.get('bvid') or bvid, 'aid': info.get('aid'), 'title': info.get('title') or '',
        'description': info.get('desc') or '', 'author': owner.get('name') or '', 'authorMid': owner.get('mid'),
        'duration': duration, 'pubdate': info.get('pubdate'), 'tid': info.get('tid'), 'tname': tname, 'tparent': tparent,
        'pages': len(pages), 'tags': tags,
        'dimension': info.get('dimension') or {},
        'stat': {k: stat.get(k, 0) for k in ('view', 'danmaku', 'reply', 'favorite', 'coin', 'like', 'share')},
        'pic': info.get('pic') or '',
    }
    out = {'ok': True, 'basic': basic}

    try:
        out['subtitle'] = await _timed_subtitle(v, info, cid)
    except Exception as e:
        msg = str(e)
        out['subtitle'] = {'status': 'login_required' if ('登录' in msg or 'SESSDATA' in msg.upper()) else 'error', 'error': msg, 'lines': []}

    try:
        cj = json.loads(await S.bili_comments(bvid, int(comments_num)))
        out['comments'] = {'items': cj.get('comments') or [], 'error': cj.get('error')}
    except Exception as e:
        out['comments'] = {'items': [], 'error': str(e)}

    try:
        out['visual'] = await _visual_scan(v, info, cid, duration)
    except Exception as e:
        out['visual'] = {'error': str(e), 'sampled': 0, 'changes': 0, 'change_times': []}
    return json.dumps(out, ensure_ascii=False)


def _pick_audio_url(dl):
    dash = (dl or {}).get('dash') or {}
    best = None
    for a in dash.get('audio') or []:
        u = a.get('baseUrl') or a.get('base_url') or a.get('url') or ''
        if u:
            bw = a.get('bandwidth') or 0
            if best is None or bw > best[0]:
                best = (bw, u)
    if best:
        return best[1]
    for d in (dl or {}).get('durl') or []:
        u = d.get('url') or ''
        if u:
            return u
    return ''


async def _download_file(url, path):
    import aiohttp
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Referer': 'https://www.bilibili.com/'}
    timeout = aiohttp.ClientTimeout(total=300)
    async with aiohttp.ClientSession(timeout=timeout) as sess:
        async with sess.get(url, headers=headers) as resp:
            if resp.status not in (200, 206):
                raise RuntimeError('audio download HTTP ' + str(resp.status))
            with open(path, 'wb') as f:
                async for chunk in resp.content.iter_chunked(1 << 16):
                    f.write(chunk)


def _decode_to_wav(src, dst):
    import subprocess
    import imageio_ffmpeg
    exe = imageio_ffmpeg.get_ffmpeg_exe()
    r = subprocess.run([exe, '-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-acodec', 'pcm_s16le', dst], capture_output=True, timeout=300)
    if r.returncode != 0:
        raise RuntimeError('ffmpeg failed: ' + (r.stderr or b'').decode('utf-8', 'ignore')[-300:])


def _slice_wav(wav_path, out_dir, min_s=7.0, max_s=12.0, sr=16000):
    """Cut the 16k mono WAV into <=max_s chunks, preferring the quietest point near the end of each window."""
    import wave
    from array import array
    with wave.open(wav_path, 'rb') as w:
        if w.getnchannels() != 1 or w.getframerate() != sr or w.getsampwidth() != 2:
            raise RuntimeError('unexpected wav format: %s ch, %s Hz, %s bytes' % (w.getnchannels(), w.getframerate(), w.getsampwidth()))
        raw = w.readframes(w.getnframes())
    samples = array('h'); samples.frombytes(raw)
    total = len(samples)
    pos = 0
    spans = []
    while pos < total:
        hard_end = min(total, pos + int(max_s * sr))
        if hard_end >= total:
            spans.append((pos, total)); break
        win = int(0.25 * sr)
        earliest = min(hard_end - win, pos + int(min_s * sr))
        best_e = None; best_cut = hard_end - win // 2
        step = int(0.1 * sr)
        for c in range(earliest, hard_end - win, step):
            e = 0
            for x in samples[c:c + win:8]:
                e += x if x >= 0 else -x
            if best_e is None or e < best_e:
                best_e = e; best_cut = c + win // 2
        if best_cut <= pos + sr:
            best_cut = hard_end
        spans.append((pos, best_cut)); pos = best_cut
    chunks = []
    for i, (a, b) in enumerate(spans):
        p = os.path.join(out_dir, 'chunk_%03d.wav' % i)
        with wave.open(p, 'wb') as o:
            o.setnchannels(1); o.setsampwidth(2); o.setframerate(sr)
            o.writeframes(samples[a:b].tobytes())
        chunks.append({'path': p, 'from': round(a / sr, 2), 'to': round(b / sr, 2)})
    return {'seconds': round(total / sr, 2), 'chunks': chunks}


async def audio_chunks(bvid):
    """Download the DASH audio stream, decode to 16k mono PCM16 WAV and slice it for the Host ASR service."""
    import shutil
    work = os.path.join(str(S.CRED_FILE.parent.parent), 'tmp', 'asr_%s_%s' % (bvid, uuid.uuid4().hex[:8]))
    os.makedirs(work, exist_ok=True)
    try:
        cred = _maybe_cred()
        v = S.video.Video(bvid=bvid, credential=cred)
        info = await v.get_info()
        cid = info.get('cid') or ((info.get('pages') or [{}])[0].get('cid'))
        if not cid:
            raise RuntimeError('no cid')
        try:
            dl = await v.get_download_url(cid=cid)
        except Exception:
            try:
                dl = await v.get_download_url(page_index=0)
            except Exception:
                dl = {}
        url = _pick_audio_url(dl)
        if not url:
            raise RuntimeError('no audio stream in playurl response')
        src = os.path.join(work, 'audio.m4s')
        await _download_file(url, src)
        wav = os.path.join(work, 'audio16k.wav')
        _decode_to_wav(src, wav)
        try:
            os.remove(src)
        except Exception:
            pass
        res = _slice_wav(wav, work)
        try:
            os.remove(wav)
        except Exception:
            pass
        res['dir'] = work
        res['bvid'] = bvid
        return json.dumps(res, ensure_ascii=False)
    except Exception:
        shutil.rmtree(work, ignore_errors=True)
        raise


def _https_url(u):
    u = str(u or '')
    if u.startswith('//'):
        return 'https:' + u
    if u.startswith('http://'):
        return 'https://' + u[7:]
    return u


def _valid_bv(s):
    s = str(s or '')
    return len(s) == 12 and s.startswith('BV') and all(ch.isalnum() for ch in s[2:])


async def history(args=None):
    """Watch history (archive/video items only). Pagination: pass back the returned cursor fields."""
    from bilibili_api.user import get_self_history_new, HistoryBusinessType
    args = args or {}
    cred = S.get_cred()
    kw = {'credential': cred, 'ps': 20}
    try:
        if args.get('view_at') is not None:
            kw['view_at'] = int(args['view_at'])
        if args.get('max') is not None:
            kw['max'] = int(args['max'])
        if args.get('business'):
            kw['business'] = HistoryBusinessType(str(args['business']))
    except Exception:
        pass
    r = await get_self_history_new(**kw)
    items = []
    for it in (r.get('list') or []):
        h = it.get('history') or {}
        bvid = str(h.get('bvid') or it.get('bvid') or '')
        if not _valid_bv(bvid):
            continue
        items.append({
            'bvid': bvid, 'title': it.get('title') or '', 'author': it.get('author_name') or '',
            'cover': _https_url(it.get('cover') or ''), 'duration': int(it.get('duration') or 0),
            'viewAt': int(it.get('view_at') or 0), 'progress': int(it.get('progress') or 0),
            'part': h.get('part') or '',
        })
    c = r.get('cursor') or {}
    cursor = None
    if c.get('max') is not None and c.get('view_at') is not None:
        cursor = {'view_at': c.get('view_at'), 'max': c.get('max'), 'business': c.get('business') or ''}
    return json.dumps({'items': items, 'cursor': cursor}, ensure_ascii=False)


async def favorites(args=None):
    from bilibili_api import favorite_list as fl
    cred = S.get_cred()
    uid = int(getattr(cred, 'dedeuserid', 0) or 0)
    if not uid:
        raise RuntimeError('无法确定当前账号 UID')
    r = await fl.get_video_favorite_list(uid=uid, credential=cred)
    folders = []
    for f in (r or {}).get('list') or []:
        folders.append({'id': int(f.get('id') or 0), 'title': f.get('title') or '', 'count': int(f.get('media_count') or 0)})
    return json.dumps({'folders': folders}, ensure_ascii=False)


async def favorite_items(args):
    from bilibili_api import favorite_list as fl
    args = args or {}
    media_id = int(args.get('mediaId') or 0)
    page = max(1, int(args.get('page') or 1))
    if media_id <= 0:
        raise RuntimeError('缺少收藏夹 id')
    cred = S.get_cred()
    r = await fl.get_video_favorite_list_content(media_id=media_id, page=page, credential=cred)
    items = []
    for m in (r or {}).get('medias') or []:
        bvid = str(m.get('bvid') or m.get('bv_id') or '')
        upper = m.get('upper') or {}
        items.append({
            'bvid': bvid, 'title': m.get('title') or '', 'author': upper.get('name') or '',
            'cover': _https_url(m.get('cover') or ''), 'duration': int(m.get('duration') or 0),
            'valid': _valid_bv(bvid) and (m.get('title') or '') != '已失效视频',
        })
    info = r.get('info') if isinstance(r.get('info'), dict) else {}
    return json.dumps({'items': items, 'page': page, 'hasMore': bool(r.get('has_more')), 'total': int(info.get('media_count') or r.get('media_count') or 0)}, ensure_ascii=False)


def _luma_of(raw):
    from PIL import Image, ImageStat
    im = Image.open(io.BytesIO(raw)).convert('L')
    return round(float(ImageStat.Stat(im).mean[0]), 1)


def _clean_frame(raw, target_long=720):
    """Strip near-black pillarbox/letterbox bars and upscale small portrait content so text stays legible."""
    from PIL import Image
    im = Image.open(io.BytesIO(raw)).convert('RGB')
    w, h = im.size
    g = im.convert('L')
    sw, sh = max(1, w // 4), max(1, h // 4)
    small = g.resize((sw, sh), Image.BILINEAR)
    px = small.load()
    colmax = [max(px[x, y] for y in range(sh)) for x in range(sw)]
    rowmax = [max(px[x, y] for x in range(sw)) for y in range(sh)]

    def bars(arr, total):
        n = len(arr); lo = 0
        while lo < n and arr[lo] <= 24:
            lo += 1
        hi = n - 1
        while hi >= 0 and arr[hi] <= 24:
            hi -= 1
        if lo > n * 0.05 and (n - 1 - hi) > n * 0.05 and (hi - lo + 1) > n * 0.22:
            return int(lo / n * total), int((hi + 1) / n * total)
        return 0, total

    x0, x1 = bars(colmax, w); y0, y1 = bars(rowmax, h)
    crop = im.crop((x0, y0, x1, y1))
    cw, ch = crop.size
    if max(cw, ch) < 480:
        s = min(target_long / max(cw, ch), 4.0)
        if s > 1.05:
            crop = crop.resize((int(cw * s), int(ch * s)), Image.LANCZOS)
    out = io.BytesIO(); crop.save(out, format='JPEG', quality=88)
    return out.getvalue(), (x0, y0, x1, y1), [crop.size[0], crop.size[1]]


async def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    args = json.loads(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] else {}
    try:
        if cmd == 'overview':
            text = await overview(args['bvid'], int(args.get('comments', 12)))
            emit({'ok': True, 'text': text})
        elif cmd == 'frames':
            a = {'bvid': args['bvid'], 'num': int(args.get('num', 3))}
            if args.get('at'):
                a['at'] = args['at']
            parts = await S.bili_frames(**a)
            texts, images = parts_to_json(parts)
            for im in images:
                try:
                    raw0 = base64.b64decode(im['data'])
                    newraw, box, size = _clean_frame(raw0)
                    im['data'] = base64.b64encode(newraw).decode('ascii')
                    im['hash'] = format(dhash_bytes(newraw), '016x')
                    im['luma'] = _luma_of(newraw)
                    im['cropBox'] = list(box)
                    im['size'] = size
                except Exception:
                    pass
            meta = {}
            try:
                meta = json.loads(texts[0]) if texts else {}
            except Exception:
                meta = {}
            if isinstance(meta, dict) and meta.get('ok') is False:
                emit({'ok': False, 'error': str(meta.get('error') or 'frames failed')})
                return
            if not images:
                emit({'ok': False, 'error': 'bili_frames 没有返回任何画面'})
                return
            emit({'ok': True, 'text': '\n'.join(texts), 'images': images})
        elif cmd == 'contact_sheet':
            res = await contact_sheet(args['bvid'], args.get('from'), args.get('to'), int(args.get('maxTiles') or 24))
            emit(res)
        elif cmd == 'cover':
            parts = await S.bili_cover(args['bvid'])
            texts, images = parts_to_json(parts)
            emit({'ok': True, 'text': '\n'.join(texts), 'images': images})
        elif cmd == 'audio_chunks':
            text = await audio_chunks(args['bvid'])
            emit({'ok': True, 'text': text})
        elif cmd == 'history':
            text = await history(args)
            emit({'ok': True, 'text': text})
        elif cmd == 'favorites':
            text = await favorites(args)
            emit({'ok': True, 'text': text})
        elif cmd == 'favorite_items':
            text = await favorite_items(args)
            emit({'ok': True, 'text': text})
        elif cmd == 'whoami':
            text = await S.bili_check_credential()
            emit({'ok': True, 'text': text})
        elif cmd == 'subtitle':
            text = await S.bili_subtitle(args['bvid'])
            emit({'ok': True, 'text': text})
        else:
            emit({'ok': False, 'error': 'unknown command ' + str(cmd)})
    except Exception as e:
        emit({'ok': False, 'error': type(e).__name__ + ': ' + str(e)})


if __name__ == '__main__':
    asyncio.run(main())
