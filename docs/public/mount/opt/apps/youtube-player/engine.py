"""YouTube Player's download engine: yt-dlp running in Pyodide (engine-worker.js loads this file).

Two things yt-dlp needs from outside Python are supplied by the worker through JSPI (run_sync):
- the network: every request goes to ytdl-proxy.mjs on the user's computer (wosFetch / wosRead),
  through WosProxyRH, the request handler registered below;
- a JavaScript runtime for YouTube's challenges (WosSandboxJCP): the solver script, which runs
  YouTube's player code, goes to a sandboxed frame with no network and no storage (wosSolve).

yt-dlp downloads the chosen formats into MEMFS; joining video and audio (and MP3) is ffmpeg.wasm's
job, done by the worker afterwards.
"""
import copy
import email.message
import io
import json
import os
import re
import urllib.parse
import urllib.request

import js
from pyodide.ffi import JsException, can_run_sync, run_sync, to_js

import yt_dlp
from yt_dlp.extractor.youtube.jsc._builtin.ejs import EJSBaseJCP
from yt_dlp.extractor.youtube.jsc.provider import register_preference as register_jsc_preference
from yt_dlp.extractor.youtube.jsc.provider import register_provider as register_jsc_provider
from yt_dlp.networking.common import RequestHandler, Response, register_preference, register_rh
from yt_dlp.networking.exceptions import HTTPError, TransportError
from yt_dlp.utils import sanitize_filename

WORK = '/tmp/ytdl'
YOUTUBE_HOSTS = ('youtube.com', 'youtu.be', 'youtube-nocookie.com')
THUMB_HOSTS = ('ytimg.com', 'ggpht.com', 'googleusercontent.com')
REDIRECTS = (301, 302, 303, 307, 308)


class Cancelled(KeyboardInterrupt):
    """The user cancelled: a BaseException, so yt-dlp's retry loops let it through."""


class Refused(Exception):
    """A request the app turns down, with a message for the user."""


def _call(promise):
    """Waits for a JS promise (JSPI). A cancelled job's promise rejects with WOS_CANCELLED."""
    try:
        return run_sync(promise)
    except JsException as e:
        if 'WOS_CANCELLED' in str(e):
            raise Cancelled() from None
        raise


# ── The network: everything through the proxy ────────────────────────────────

class _Body(io.RawIOBase):
    """A response body read from the worker in the chunks the proxy sends."""

    def __init__(self, handle):
        self._handle = handle
        self._buf = b''
        self._eof = False

    def readable(self):
        return True

    def read(self, size=-1):
        # yt-dlp's Response.read passes None for "everything"; RawIOBase.read takes only ints.
        return super().read(-1 if size is None else size)

    def readinto(self, b):
        while not self._buf and not self._eof:
            chunk = _call(js.wosRead(self._handle))
            if chunk is None:
                self._eof = True
            else:
                self._buf = chunk.to_bytes()
        n = min(len(b), len(self._buf))
        b[:n] = self._buf[:n]
        self._buf = self._buf[n:]
        return n

    def close(self):
        if not self.closed:
            js.wosClose(self._handle)
        super().close()


class _Headers:
    """Response headers with repeats kept (Set-Cookie)."""

    def __init__(self, pairs):
        self._pairs = pairs

    def items(self):
        return list(self._pairs)


class _CookieResponse:
    """What http.cookiejar's extract_cookies wants from a response."""

    def __init__(self, pairs):
        self._msg = email.message.Message()
        for name, value in pairs:
            self._msg[name] = value

    def info(self):
        return self._msg


def _redirect_method(method, status):
    if status == 303 and method != 'HEAD':
        return 'GET'
    if status in (301, 302) and method == 'POST':
        return 'GET'
    return method


@register_rh
class WosProxyRH(RequestHandler):
    """Sends yt-dlp's requests to ytdl-proxy.mjs, the only way out of the browser to YouTube."""
    _SUPPORTED_URL_SCHEMES = ('http', 'https')
    _SUPPORTED_PROXY_SCHEMES = None
    _SUPPORTED_FEATURES = None

    def _check_extensions(self, extensions):
        super()._check_extensions(extensions)
        for key in ('cookiejar', 'timeout', 'legacy_ssl', 'keep_header_casing', 'impersonate'):
            extensions.pop(key, None)

    def _send(self, request):
        jar = self._get_cookiejar(request)
        timeout = self._calculate_timeout(request)
        url, method = request.url, request.method
        data = request.data
        if data is not None and not isinstance(data, (bytes, bytearray)):
            data = data.read() if hasattr(data, 'read') else b''.join(data)
        headers = self._get_headers(request)
        for _ in range(10):
            sent = {k: v for k, v in headers.items() if v is not None}
            ureq = urllib.request.Request(url, method=method, headers=sent)
            if not any(k.lower() == 'cookie' for k in sent):
                jar.add_cookie_header(ureq)
                cookie = ureq.get_header('Cookie')
                if cookie:
                    sent['Cookie'] = cookie
            try:
                meta = json.loads(str(_call(js.wosFetch(
                    method, url, json.dumps(list(sent.items())),
                    to_js(bytes(data)) if data is not None else None, timeout))))
            except Cancelled:
                raise
            except JsException as e:
                raise TransportError(cause=e) from e
            if meta.get('error'):
                raise TransportError(meta['error'])
            status, pairs = int(meta['status']), meta['headers']
            jar.extract_cookies(_CookieResponse(pairs), ureq)
            location = next((v for k, v in pairs if k.lower() == 'location'), None)
            if status in REDIRECTS and location:
                js.wosClose(meta['handle'])
                url = urllib.parse.urljoin(url, location)
                new_method = _redirect_method(method, status)
                if new_method != method:
                    method, data = new_method, None
                    headers = {k: v for k, v in headers.items() if k.lower() not in ('content-type', 'content-length')}
                continue
            response = Response(_Body(meta['handle']), url, _Headers(pairs), status)
            if not 200 <= status < 300:
                raise HTTPError(response)
            return response
        raise TransportError('Too many redirects.')


@register_preference(WosProxyRH)
def _proxy_first(handler, request):
    return 1000


# ── YouTube's challenges: the solver runs in the sandbox frame ───────────────

@register_jsc_provider
class WosSandboxJCP(EJSBaseJCP):
    PROVIDER_NAME = 'wos-sandbox'
    JS_RUNTIME_NAME = 'wos-sandbox'
    PROVIDER_VERSION = '1.0.0'
    BUG_REPORT_LOCATION = 'the web OS repository'

    def is_available(self):
        return can_run_sync() and self._available

    def _run_js_runtime(self, stdin, /):
        return str(_call(js.wosSolve(stdin)))


@register_jsc_preference(WosSandboxJCP)
def _sandbox_first(provider, requests):
    return 1000


# ── yt-dlp ───────────────────────────────────────────────────────────────────

class _Logger:
    def debug(self, msg):
        if not msg.startswith('[debug] '):
            js.wosLog('info', msg)

    def info(self, msg):
        js.wosLog('info', msg)

    def warning(self, msg):
        js.wosLog('warning', msg)

    def error(self, msg):
        js.wosLog('error', msg)


_state = {'ydl': None, 'infos': {}, 'test_origins': (), 'job': None}


def configure(test_origins):
    _state['test_origins'] = tuple(test_origins or ())


def _params(**more):
    params = {
        'quiet': True, 'noprogress': True, 'no_color': True, 'logger': _Logger(),
        'noplaylist': True, 'js_runtimes': {}, 'remote_components': [],
        'cachedir': f'{WORK}/cache', 'paths': {'home': f'{WORK}/files', 'temp': f'{WORK}/files'},
        'outtmpl': {'default': '%(id)s.f%(format_id)s.%(ext)s'},
        'format': 'bv*+ba/b', 'concurrent_fragment_downloads': 1,
        'socket_timeout': 30, 'retries': 5, 'fragment_retries': 5, 'updatetime': False,
        'progress_hooks': [_progress],
    }
    params.update(more)
    return params


def _ydl():
    if _state['ydl'] is None:
        os.makedirs(f'{WORK}/files', exist_ok=True)
        _state['ydl'] = yt_dlp.YoutubeDL(_params())
    return _state['ydl']


def check_link(url):
    u = urllib.parse.urlparse(str(url or '').strip())
    origin = f'{u.scheme}://{u.netloc}'
    if origin in _state['test_origins']:
        return
    host = (u.hostname or '').lower()
    if u.scheme not in ('http', 'https') or not any(host == h or host.endswith('.' + h) for h in YOUTUBE_HOSTS):
        raise Refused('Only YouTube links (youtube.com, youtu.be).')
    if u.path.rstrip('/') == '/playlist':
        raise Refused("That's a playlist: open one of its videos and paste that link.")


def _safe_thumb(url):
    try:
        u = urllib.parse.urlparse(str(url or ''))
    except ValueError:
        return None
    host = (u.hostname or '').lower()
    if u.scheme == 'https' and not u.username and not u.port and any(host == h or host.endswith('.' + h) for h in THUMB_HOSTS):
        return u.geturl()
    return None


def _clean_error(e):
    text = str(e)
    text = re.sub(r'^ERROR:\s*', '', text)
    text = re.sub(r'^\[[\w:-]+\]\s*([\w-]{6,}:\s*)?', '', text)
    text = text.replace('; please report this issue on  https://github.com/yt-dlp/yt-dlp/issues?q= , filling out the appropriate issue template. Confirm you are on the latest version using  yt-dlp -U', '')
    return text.strip()[:400] or 'yt-dlp failed.'


def _size(f):
    return f.get('filesize') or f.get('filesize_approx') or None


def _select(ydl, info, spec, sort):
    """The format(s) yt-dlp picks for a spec: [one format] or [video, audio]."""
    work = copy.deepcopy(info)
    ydl.params['format_sort'] = sort
    ydl.params['format_sort_force'] = False
    ydl.sort_formats(work)
    picked = ydl._select_formats(work['formats'], ydl.build_format_selector(spec))
    if not picked:
        return []
    first = picked[0]
    return list(first['requested_formats']) if first.get('requested_formats') else [first]


SPECS = {
    'audio': ('ba[ext=m4a]/ba', []),
    'mp3': ('ba/b', []),
}


def _spec_for(choice):
    if choice in SPECS:
        return SPECS[choice]
    m = re.fullmatch(r'v(\d{2,4})', choice or '')
    if not m:
        raise Refused('Pick one of the qualities offered.')
    # Height first; then H.264 + AAC where YouTube has them at that height (QuickTime, iPhones and
    # most TVs don't play VP9/AV1), else the best codec there is.
    return ('bv*+ba/b', [f'res:{int(m.group(1))}', 'vcodec:h264', 'acodec:aac', 'ext:mp4:m4a'])


def _p(f):
    """A video format's quality as YouTube names it (1080p is the short side, so wide and vertical
    videos count right): format_note's "1080p60" when there is one, else the short side."""
    m = re.match(r'(\d{3,4})p', f.get('format_note') or '')
    if m:
        return int(m.group(1))
    w, h = f.get('width'), f.get('height')
    return min(w, h) if w and h else h


def _choices(ydl, info):
    formats = info.get('formats') or []
    qualities = sorted({_p(f) for f in formats
                        if f.get('vcodec') not in (None, 'none') and (_p(f) or 0) >= 100}, reverse=True)
    out = []
    for h in qualities[:8]:
        parts = _select(ydl, info, *_spec_for(f'v{h}'))
        if not parts:
            continue
        sizes = [_size(p) for p in parts]
        out.append({'id': f'v{h}', 'label': f'{h}p', 'kind': 'video', 'height': h,
                    'size': sum(sizes) if all(sizes) else None, 'parts': len(parts)})
    audio = _select(ydl, info, *_spec_for('audio'))
    if audio and audio[0].get('vcodec') in (None, 'none'):
        a = audio[0]
        out.append({'id': 'audio', 'label': f"Audio ({a.get('ext')})", 'kind': 'audio', 'size': _size(a), 'parts': 1})
        out.append({'id': 'mp3', 'label': 'MP3', 'kind': 'audio', 'size': None, 'parts': 1})
    return out


def info(url):
    """Looks a link up: a JSON summary with the qualities on offer."""
    try:
        check_link(url)
        ydl = _ydl()
        result = ydl.extract_info(str(url).strip(), download=False)
        if result.get('_type') == 'playlist':
            raise Refused("That's a playlist: open one of its videos and paste that link.")
        if result.get('is_live') or result.get('live_status') in ('is_live', 'is_upcoming'):
            raise Refused("Live streams and premieres can't be downloaded while they're live.")
        _state['infos'][result['id']] = result
        while len(_state['infos']) > 8:
            _state['infos'].pop(next(iter(_state['infos'])))
        return json.dumps({
            'ok': True, 'id': result['id'], 'url': result.get('webpage_url') or str(url),
            'title': result.get('title') or result['id'],
            'channel': result.get('channel') or result.get('uploader') or '',
            'duration': result.get('duration'),
            'thumbnail': _safe_thumb(result.get('thumbnail')),
            'choices': _choices(ydl, result),
        })
    except Cancelled:
        return json.dumps({'ok': False, 'cancelled': True})
    except Refused as e:
        return json.dumps({'ok': False, 'error': str(e)})
    except Exception as e:  # yt-dlp's DownloadError, network errors…
        return json.dumps({'ok': False, 'error': _clean_error(e)})


def _progress(d):
    job = _state['job']
    if not job:
        return
    js.wosProgress(json.dumps({
        'status': d.get('status'), 'part': job['part'], 'parts': job['parts'], 'kind': job['kind'],
        'bytes': d.get('downloaded_bytes'), 'total': d.get('total_bytes') or d.get('total_bytes_estimate'),
        'speed': d.get('speed'), 'eta': d.get('eta'),
    }))


def _wipe():
    root = f'{WORK}/files'
    for name in os.listdir(root):
        try:
            os.remove(os.path.join(root, name))
        except OSError:
            pass


def download(job_json):
    """Downloads the chosen format(s) into MEMFS: a JSON list of the files for the worker to finish."""
    job = json.loads(job_json)
    try:
        ydl = _ydl()
        result = _state['infos'].get(job.get('video_id'))
        if result is None:
            check_link(job['url'])
            result = ydl.extract_info(job['url'], download=False)
            _state['infos'][result['id']] = result
        spec, sort = _spec_for(job['choice'])
        parts = _select(ydl, result, spec, sort)
        if not parts:
            raise Refused('That quality is no longer offered.')
        _wipe()
        files = []
        for i, fmt in enumerate(parts):
            kind = 'audio' if fmt.get('vcodec') in (None, 'none') else 'video' if fmt.get('acodec') in (None, 'none') else 'both'
            _state['job'] = {'part': i + 1, 'parts': len(parts), 'kind': kind}
            name = f"{WORK}/files/{result['id']}.f{sanitize_filename(fmt['format_id'], restricted=True)}.{fmt.get('ext') or 'bin'}"
            new_info = dict(result)
            new_info.pop('requested_formats', None)
            new_info.update(fmt)
            ok, _ = ydl.dl(name, new_info)
            if not ok or not os.path.exists(name):
                raise Refused('The download stopped before the end.')
            files.append({'path': name, 'ext': fmt.get('ext') or 'bin', 'kind': kind,
                          'vcodec': fmt.get('vcodec'), 'acodec': fmt.get('acodec')})
        title = result.get('title') or result['id']
        return json.dumps({'ok': True, 'id': result['id'], 'title': title,
                           'name': sanitize_filename(title)[:150].strip() or result['id'], 'files': files})
    except Cancelled:
        _wipe()
        return json.dumps({'ok': False, 'cancelled': True})
    except Refused as e:
        _wipe()
        return json.dumps({'ok': False, 'error': str(e)})
    except Exception as e:
        _wipe()
        return json.dumps({'ok': False, 'error': _clean_error(e)})
    finally:
        _state['job'] = None
