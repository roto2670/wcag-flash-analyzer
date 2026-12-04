"""
web.py — 깜빡임 분석 로컬 웹 UI 서버 (FastAPI).

`python web.py`로 실행하면 http://127.0.0.1:8765 가 브라우저에서 열린다. 내 PC에서만 접속된다.
분석은 engine.analyze_video 그대로이고, 여기서는 영상 받기(업로드 또는 YouTube 다운로드) · 분석 스레드 실행 ·
진행 상황을 0.1초마다 브라우저로 흘려보내기(SSE)만 한다. 화면은 web/ 폴더.
"""

import argparse
import asyncio
import base64
import contextlib
import datetime
import glob
import hashlib
import json
import os
import shutil
import socket
import tempfile
import threading
import uuid
import webbrowser

import numpy as np
import uvicorn
from fastapi import Body, FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from engine import (APP_VERSION, AREA_THRESHOLD, CHART_BANDS, CHART_PASS_LINE, CHART_YMAX, FAIL_TRANSITIONS,
                    RISK_FAIL, RISK_MAX, WINDOW_SECONDS, analyze_video)

WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
# GUI(gui.py DownloadWorker)와 같은 형식: 720p 이하 영상만, H.264 우선 — 브라우저에서도 그대로 재생된다
# 브라우저(크롬)가 바로 재생할 수 있는 조합. 그 밖(AVI, 무압축 녹화본 등)은 재생용 mp4를 따로 만든다.
PLAYABLE_FORMATS = ("mp4", "mov", "webm", "matroska")
PLAYABLE_CODECS = ("h264", "vp8", "vp9", "av1")
PREVIEW_MAX_W = 1280          # 재생용 mp4 최대 가로 — 보기 전용이라 큰 녹화본은 줄여서 빨리 만든다
YT_FORMAT = "bv[height<=720][vcodec^=avc]/bv[height<=720]/bv[height<=1080][vcodec^=avc]/bv/b"
MASK_CELL = 4             # 깜빡이는 영역 표시: 분석 해상도(가로 288)를 4×4 칸 격자로 줄여 보낸다


CAUSE_DELTA = 20          # 원인 추정: '크게 바뀐' 밝기 변화(cd/m²) — 계산식의 9프레임 변동폭 문턱과 같은 값
CAUSE_LAGS = range(2, 7)  # 원인 추정: 2~6프레임 전 상태로 돌아가면 '점멸'(켜짐-꺼짐 반복)로 본다


def _grid_mean(y):
    """휘도(cd, 분석 해상도) → MASK_CELL 칸 평균 격자 (uint8). 원인 추정에만 쓰는 가벼운 사본."""
    h, w = y.shape
    gh, gw = -(-h // MASK_CELL), -(-w // MASK_CELL)
    pad = np.pad(y.astype(np.float32), ((0, gh * MASK_CELL - h), (0, gw * MASK_CELL - w)), mode="edge")
    return np.clip(pad.reshape(gh, MASK_CELL, gw, MASK_CELL).mean(axis=(1, 3)), 0, 255).astype(np.uint8)


def _row_fraction(mask, rows):
    """위험 픽셀 마스크 → 격자 행(MASK_CELL 픽셀 높이)마다 위험 픽셀 비율 (0~255 바이트, 길이 rows)."""
    if mask is None or not mask.any():
        return bytes(rows)
    per_row = mask.mean(axis=1)                                          # 픽셀 행마다 비율
    pad = np.pad(per_row, (0, rows * MASK_CELL - len(per_row)), mode="edge")[:rows * MASK_CELL]
    return np.clip(pad.reshape(rows, MASK_CELL).mean(axis=1) * 255, 0, 255).round().astype(np.uint8).tobytes()


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _file_info(path, sha256=None):
    """증빙 문서용 파일 정보: 크기, SHA-256(검사한 파일이 정확히 어떤 파일인지), 컨테이너·코덱·해상도."""
    import av
    info = {"size": os.path.getsize(path), "sha256": sha256 or _sha256(path),
            "container": "", "codec": "", "width": 0, "height": 0}
    try:
        with av.open(path) as c:
            info["container"] = c.format.long_name or c.format.name
            if c.streams.video:
                cc = c.streams.video[0].codec_context
                info.update(codec=cc.name, width=cc.width, height=cc.height)
    except Exception:
        pass
    return info


def _browser_playable(path):
    """크롬 <video>가 그대로 재생할 수 있는 파일인지 (컨테이너와 영상 코덱으로 판단)."""
    import av
    try:
        with av.open(path) as c:
            fmt = c.format.name.split(",")
            vs = c.streams.video
            return bool(vs) and any(f in PLAYABLE_FORMATS for f in fmt) and vs[0].codec_context.name in PLAYABLE_CODECS
    except Exception:
        return True               # 열지도 못하면 분석 쪽에서 오류를 알린다 — 여기서는 판단하지 않는다


def _make_preview(src, dst, should_stop):
    """재생용 mp4(H.264) 만들기. 화면에 보여주기 전용 — 분석·판정은 언제나 원본 파일로 한다."""
    import av
    with av.open(src) as inp:
        vs = inp.streams.video[0]
        vs.thread_type = "AUTO"
        rate = vs.average_rate or vs.guessed_rate or 30
        w, h = vs.codec_context.width, vs.codec_context.height
        if w > PREVIEW_MAX_W:
            w, h = PREVIEW_MAX_W, round(h * PREVIEW_MAX_W / w)
        w, h = w - w % 2, h - h % 2                       # yuv420p는 가로세로가 짝수여야 한다
        with av.open(dst, "w", options={"movflags": "+faststart"}) as out:
            os_ = out.add_stream("libx264", rate=rate)
            os_.width, os_.height, os_.pix_fmt = w, h, "yuv420p"
            os_.options = {"crf": "18", "preset": "veryfast"}
            for i, frame in enumerate(inp.decode(vs)):
                if should_stop():
                    raise RuntimeError("중지")
                f = frame.reformat(width=w, height=h, format="yuv420p")
                f.pts = i                                       # 프레임 순서 그대로 — 분석의 프레임 시간과 맞게
                for pkt in os_.encode(f):
                    out.mux(pkt)
            for pkt in os_.encode():
                out.mux(pkt)


def _unpack_mask(b64, shape):
    if not b64:
        return np.zeros(shape, bool)
    bits = np.unpackbits(np.frombuffer(base64.b64decode(b64), np.uint8))
    return bits[: shape[0] * shape[1]].reshape(shape).astype(bool)


def _pack_mask(m):
    """위험 픽셀(bool, 분석 해상도) → 4×4 칸마다 하나라도 있으면 1인 격자를 비트로 묶은 base64. 없으면 ''."""
    if m is None or not m.any():
        return ""
    h, w = m.shape
    gh, gw = -(-h // MASK_CELL), -(-w // MASK_CELL)
    pad = np.zeros((gh * MASK_CELL, gw * MASK_CELL), bool)
    pad[:h, :w] = m
    grid = pad.reshape(gh, MASK_CELL, gw, MASK_CELL).any(axis=(1, 3))
    return base64.b64encode(np.packbits(grid.ravel())).decode("ascii")


def _runs(times, mask):
    """mask가 True인 연속 구간의 (시작 인덱스, 끝 인덱스) 리스트."""
    d = np.diff(np.concatenate([[0], np.asarray(mask, np.int8), [0]]))
    return list(zip(np.flatnonzero(d == 1), np.flatnonzero(d == -1) - 1))


def _segments(m, dt):
    """FAIL·경고 구간 — GUI(gui.py _get_risk_segments)와 같은 규칙.
    FAIL = 판정 전환 수 ≥7, 경고 = 위험도 0.1~0.4(FAIL 아님). 구간마다
    peak: 위험도 최고 프레임 시간, channel: 그 프레임에서 더 높은 쪽(lum 휘도 / red 적색),
    transitions: 구간 안 그 채널의 최대 1초 전환 수, area: 최고 프레임의 깜빡임 면적(판정 창 대비 비율)."""
    t = m["times"]
    risk = np.maximum(m["lum_risk"], m["red_risk"])
    fail = np.maximum(m["lum_window"], m["red_window"]) >= FAIL_TRANSITIONS
    warn = (risk > 0) & ~fail
    segs = []
    for kind, mask in (("FAIL", fail), ("WARN", warn)):
        for a, b in _runs(t, mask):
            peak = a + int(np.argmax(risk[a:b + 1]))
            red = m["red_risk"][peak] > m["lum_risk"][peak]
            raw = m["red_window_raw"] if red else m["lum_window_raw"]
            area = m["red_area"] if red else m["lum_area"]
            segs.append({"kind": kind, "start": round(float(t[a]), 3), "end": round(float(t[b]), 3),
                         "duration": round(float(t[b] - t[a] + dt), 3),
                         "peak": round(float(t[peak]), 3), "risk": round(float(risk[peak]), 1),
                         "channel": "red" if red else "lum",
                         "transitions": int(raw[a:b + 1].max()), "area": round(float(area[peak]), 3)})
    return segs


def _overview(m, dt):
    """영상 전체 요약: PASS·경고·FAIL 시간, 최고 위험도와 시각, 최대 전환 수, 최대 깜빡임 면적."""
    t = m["times"]
    risk = np.maximum(m["lum_risk"], m["red_risk"])
    fail = np.maximum(m["lum_window"], m["red_window"]) >= FAIL_TRANSITIONS
    warn = (risk > 0) & ~fail
    n = len(t)
    top = int(np.argmax(risk)) if n else 0
    area = np.maximum(m["lum_area"], m["red_area"])
    return {
        "duration": round(n * dt, 3),
        "fail_sec": round(float(fail.sum()) * dt, 3),
        "warn_sec": round(float(warn.sum()) * dt, 3),
        "max_risk": round(float(risk[top]), 1) if n else 0.0,
        "max_risk_at": round(float(t[top]), 3) if n else 0.0,
        "max_transitions": int(max(m["lum_window_raw"].max(), m["red_window_raw"].max())) if n else 0,
        "max_area": round(float(area.max()), 3) if n else 0.0,
        "area_threshold": AREA_THRESHOLD,
    }


def _r(a, nd=3):
    return [round(float(v), nd) for v in a]


class Job:
    """영상 하나의 분석. 별도 스레드에서 (URL이면 먼저 다운로드하고) analyze_video를 돌리고 결과를 쌓아 둔다.
    업로드 파일은 브라우저가 원본을 직접 재생하므로 분석 후 지운다. YouTube 영상은 재생용으로 남겨 두고
    다음 작업이 시작되거나 서버가 꺼질 때 지운다."""

    def __init__(self, path=None, name="", url=None, sha256=None):
        self.path, self.name, self.url = path, name, url
        self.sha256 = sha256      # 업로드 때 저장하면서 계산해 둔 SHA-256 (YouTube는 내려받은 뒤 계산)
        self.info = None
        self.dl_dir = None
        self.preview_dir = None
        self.preview = None       # None(필요 없음) / "making" / "ready" / "failed" — 브라우저가 못 여는 형식의 재생용 mp4
        self._parts = 1           # 원본 파일을 쓰는 일(분석, 재생용 mp4 만들기)이 몇 개 남았나 — 0이 되면 업로드 원본 삭제
        self.stage = "download" if url else "analyze"
        self.dl_pct = 0.0
        self.rows = []            # [시간, 휘도 위험도, 적색 위험도, 휘도 전환 수, 적색 전환 수]
        self.masks = {}           # 프레임 번호 → [휘도, 적색] 위험 픽셀 격자 (위험 픽셀이 있는 프레임만)
        self.mask_shape = None    # 격자 (세로, 가로) 칸 수
        self.mask_size = None     # 분석 해상도 (세로, 가로) 픽셀 — 격자 한 칸 = MASK_CELL 픽셀
        self.ygrid = []           # 프레임별 휘도 칸 평균 격자 — 깜빡임 원인 추정용
        self.bright = []          # 프레임별 화면 세로 위치(격자 행)마다 평균 휘도(cd, uint8) — 밝기 지도용
        self.flash = []           # 프레임별 격자 행마다 위험 픽셀 비율(0~255) [휘도 행들 + 적색 행들] — 밝기 지도 위 깜빡임 표시
        self.total = 0
        self.stop = False
        self.done = False
        self.result = None
        self.error = None
        self.lock = threading.Lock()

    def start(self):
        threading.Thread(target=self._run, daemon=True).start()

    def _download(self):
        import yt_dlp                  # 웹 UI에서 YouTube를 쓸 때만 불러온다

        self.dl_dir = tempfile.mkdtemp(prefix="wcag_flash_yt_")

        def hook(d):
            if self.stop:
                raise yt_dlp.utils.DownloadCancelled("중지")
            if d["status"] == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                if total:
                    self.dl_pct = 100.0 * d.get("downloaded_bytes", 0) / total

        opts = {"format": YT_FORMAT, "noplaylist": True, "quiet": True, "no_warnings": True, "noprogress": True,
                "outtmpl": os.path.join(self.dl_dir, "video.%(ext)s"), "progress_hooks": [hook]}
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(self.url, download=True)
            self.name = info.get("title") or self.url
        files = [os.path.join(self.dl_dir, f) for f in os.listdir(self.dl_dir)]
        if not files:
            raise RuntimeError("내려받은 파일을 찾을 수 없습니다")
        self.path = max(files, key=os.path.getsize)

    def _on_masks(self, i, lum, red, y=None):
        if y is not None:
            g = _grid_mean(y)
            rows = g.shape[0]
            fl = _row_fraction(lum, rows) + _row_fraction(red, rows)
            with self.lock:
                self.ygrid.append(g)
                self.bright.append(g.mean(axis=1).round().astype(np.uint8).tobytes())
                self.flash.append(fl)
        if lum is None:
            return
        if self.mask_shape is None:
            self.mask_shape = (-(-lum.shape[0] // MASK_CELL), -(-lum.shape[1] // MASK_CELL))
            self.mask_size = lum.shape
        packed = [_pack_mask(lum), _pack_mask(red)]
        if packed[0] or packed[1]:
            self.masks[i] = packed

    def _cause(self, seg, times, fps):
        """구간의 깜빡임 원인 추정 (최고 위험 프레임까지 1초 동안, 칸 평균 휘도로).
          red    — 적색 깜빡임 구간
          cut    — 화면 전체 칸의 절반 이상이 한 프레임에 크게(>20 cd) 바뀐 순간(장면 전환)이 2번 이상.
                   컷 한 번으로는 1초 전환 7회를 못 채워서, 한 번뿐이면 다른 원인과 함께 있는 것으로 본다.
          repeat — 위험 칸(ROI)의 절반 이상이 크게 바뀐 뒤 2~6프레임 전 상태로 돌아가는 일이 3번 이상:
                   같은 부분이 켜졌다 꺼짐, 회전하는 빛, 반복 무늬
          move   — 그 밖: 움직이는 물체·빛·무늬가 지나가며 생긴 깜빡임
        scope: 위험 칸이 화면 격자의 절반 이상이면 'full', 아니면 'part'.
        실제 장면(test_vid 구간 프레임)과 대조해 정한 규칙이라 '추정'으로 표시한다."""
        if not self.ygrid or self.mask_shape is None:
            return {"cause": "red" if seg["channel"] == "red" else "move", "scope": "", "cuts": 0, "returns": 0}
        idx = lambda t: int(np.clip(np.searchsorted(times, t - 1e-6), 0, len(self.ygrid) - 1))
        i0, i1, ip = idx(seg["start"]), idx(seg["end"]), idx(seg["peak"])
        k = 1 if seg["channel"] == "red" else 0
        roi = np.zeros(self.mask_shape, bool)
        for i in range(i0, i1 + 1):
            if i in self.masks:
                roi |= _unpack_mask(self.masks[i][k], self.mask_shape)
        if not roi.any():
            roi[:] = True
        cuts = returns = 0
        for i in range(max(1, ip - int(round(fps))), ip + 1):
            y = self.ygrid[i].astype(np.int16)
            changed = np.abs(y - self.ygrid[i - 1]) > CAUSE_DELTA
            if changed.mean() > 0.5:
                cuts += 1
            if changed[roi].mean() > 0.5:
                back = [(np.abs(y - self.ygrid[i - L])[roi] > CAUSE_DELTA).mean() for L in CAUSE_LAGS if i - L >= 0]
                if back and min(back) < 0.25:
                    returns += 1
        cause = ("red" if seg["channel"] == "red" else "cut" if cuts >= 2
                 else "repeat" if returns >= 3 else "move")
        return {"cause": cause, "scope": "full" if roi.mean() >= 0.5 else "part", "cuts": cuts, "returns": returns}

    def _on_frame(self, d):
        row = [round(d["time"], 3), round(d["lum_risk"], 1), round(d["red_risk"], 1),
               int(d["lum_window_raw_count"]), int(d["red_window_raw_count"])]
        with self.lock:
            self.rows.append(row)
            self.total = d["total"]

    def _release(self):
        """원본을 쓰는 일 하나가 끝남. 모두 끝나면 업로드 원본을 지운다 (YouTube 파일은 cleanup에서)."""
        with self.lock:
            self._parts -= 1
            last = self._parts == 0
        if last and not self.url and self.path:
            try:
                os.remove(self.path)
            except OSError:
                pass

    def _start_preview(self):
        if _browser_playable(self.path):
            return
        self.preview = "making"
        self.preview_dir = tempfile.mkdtemp(prefix="wcag_flash_pv_")
        with self.lock:
            self._parts += 1

        def run():
            try:
                _make_preview(self.path, os.path.join(self.preview_dir, "preview.mp4"), lambda: self.stop)
                self.preview = "ready"
            except Exception:
                self.preview = "failed"
            finally:
                self._release()

        threading.Thread(target=run, daemon=True).start()

    def preview_path(self):
        return os.path.join(self.preview_dir, "preview.mp4") if self.preview == "ready" else None

    def _run(self):
        try:
            if self.url:
                self._download()
                if self.stop:
                    return
                self.stage = "analyze"
            self.info = _file_info(self.path, self.sha256)
            self._start_preview()
            m = analyze_video(self.path, on_frame=self._on_frame, should_stop=lambda: self.stop, on_masks=self._on_masks)
            if m is not None:
                s = m["summary"]
                dt = 1.0 / float(s["effective_fps"])
                self.result = {
                    "verdict": s["verdict"],
                    "fps": round(float(s["fps"]), 3),
                    "frames": int(s["frames_processed"]),
                    "flash_max": int(s["flash_max_per_window"]),
                    "fail_transitions": FAIL_TRANSITIONS,
                    "luminance_fail": bool(s["luminance_fail"]),
                    "red_fail": bool(s["red_fail"]),
                    "extended_warn": bool(s["extended_flash_warn"]),
                    "series": {"t": _r(m["times"]), "lr": _r(m["lum_risk"], 1), "rr": _r(m["red_risk"], 1),
                               "lc": [int(v) for v in m["lum_window_raw"]], "rc": [int(v) for v in m["red_window_raw"]],
                               "ext": _r(m["extended_series"])},
                    "segments": [dict(g, **self._cause(g, m["times"], float(s["effective_fps"])))
                                 for g in _segments(m, dt)],
                    "overview": _overview(m, dt),
                    # 증빙 문서용: 검사한 파일, 분석 시각·설정, 도구 버전
                    "file": self.info,
                    "analyzed_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
                    "settings": {"area_threshold": AREA_THRESHOLD, "window_seconds": WINDOW_SECONDS,
                                 "downsample": 1, "frames_skipped": 0},
                    "version": APP_VERSION,
                }
        except Exception as e:            # 영상을 못 여는 경우, 다운로드 실패 등 — 브라우저에 그대로 알린다
            if not self.stop:
                self.error = str(e)
        finally:
            self.done = True
            self._release()

    def cleanup(self):
        self.stop = True              # 아직 만들고 있는 재생용 mp4도 멈춘다
        for d in (self.dl_dir, self.preview_dir):
            if d:
                shutil.rmtree(d, ignore_errors=True)


def _new_job(job):
    """새 작업을 등록하고, 끝난 이전 작업(내려받은 YouTube 파일 포함)은 정리한다 — 한 사람이 쓰는 로컬 도구."""
    for jid, old in list(JOBS.items()):
        if old.done:
            old.cleanup()
            JOBS.pop(jid, None)
    job_id = uuid.uuid4().hex
    JOBS[job_id] = job
    job.start()
    return job_id


@contextlib.asynccontextmanager
async def _lifespan(app):
    # 켤 때: 지난번에 정리되지 못한 YouTube 다운로드·재생용 mp4 폴더 삭제 / 끌 때: 지금 남은 작업 정리.
    # (uvicorn은 종료 신호를 다시 일으켜 프로세스를 끝내서 atexit가 돌지 않는다)
    for d in (glob.glob(os.path.join(tempfile.gettempdir(), "wcag_flash_yt_*"))
              + glob.glob(os.path.join(tempfile.gettempdir(), "wcag_flash_pv_*"))):
        shutil.rmtree(d, ignore_errors=True)
    yield
    for job in JOBS.values():
        job.stop = True
        job.cleanup()


JOBS = {}
app = FastAPI(title="WCAG Flash Analyzer", lifespan=_lifespan)


@app.get("/api/config")
def chart_config():
    """그래프 그리는 규칙 — GUI와 같은 engine.py 값을 화면에 넘긴다."""
    return {"ymax": CHART_YMAX, "bands": list(CHART_BANDS), "pass_line": CHART_PASS_LINE,
            "risk_fail": RISK_FAIL, "risk_max": RISK_MAX, "fail_transitions": FAIL_TRANSITIONS}


@app.post("/api/analyze")
def start_analysis(file: UploadFile = File(...)):
    """업로드한 영상을 임시 파일로 저장하고 분석을 시작한다 → 작업 id."""
    suffix = os.path.splitext(file.filename or "")[1]
    fd, path = tempfile.mkstemp(prefix="wcag_flash_", suffix=suffix)
    h = hashlib.sha256()
    with os.fdopen(fd, "wb") as out:                     # 저장하면서 SHA-256도 같이 계산 (파일을 두 번 읽지 않게)
        for chunk in iter(lambda: file.file.read(1 << 20), b""):
            h.update(chunk)
            out.write(chunk)
    return {"id": _new_job(Job(path, file.filename, sha256=h.hexdigest())), "name": file.filename}


@app.post("/api/analyze-url")
def start_url_analysis(url: str = Body(..., embed=True)):
    """YouTube 주소 → 내려받아 분석한다 → 작업 id."""
    url = url.strip()
    if "youtube.com/" not in url and "youtu.be/" not in url:
        raise HTTPException(400, "YouTube 영상 주소를 넣어 주세요 (youtube.com 또는 youtu.be).")
    return {"id": _new_job(Job(url=url)), "name": url}


@app.get("/api/jobs/{job_id}/masks")
def job_masks(job_id: str):
    """프레임별 깜빡이는 영역(위험 픽셀) 격자 — 영상 위에 겹쳐 그리기용. 분석이 끝난 작업만."""
    job = JOBS.get(job_id)
    if job is None or not job.done or job.result is None:
        raise HTTPException(404, "분석 결과가 없습니다")
    h, w = job.mask_shape or (0, 0)
    ph, pw = job.mask_size or (0, 0)
    return {"rows": h, "cols": w, "cell": MASK_CELL, "height": ph, "width": pw, "frames": job.masks}


@app.get("/api/jobs/{job_id}/video")
def job_video(job_id: str):
    """브라우저 재생용 영상 (탐색을 위해 Range 요청 지원): 재생용 mp4가 있으면 그것, 없으면 내려받은 YouTube 영상."""
    job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(404, "재생할 영상이 없습니다")
    pv = job.preview_path()
    if pv and os.path.exists(pv):
        return FileResponse(pv, media_type="video/mp4")
    if not job.url or job.stage != "analyze" or not job.path or not os.path.exists(job.path):
        raise HTTPException(404, "재생할 영상이 없습니다")
    return FileResponse(job.path)


@app.get("/api/jobs/{job_id}/preview")
def job_preview(job_id: str):
    """재생용 mp4 상태: none / making / ready / failed."""
    job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(404, "작업이 없습니다")
    state = job.preview or "none"
    return {"state": state, "src": f"/api/jobs/{job_id}/video" if state == "ready" else None}


@app.post("/api/jobs/{job_id}/stop")
def stop_analysis(job_id: str):
    job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(404, "작업이 없습니다")
    job.stop = True
    return {"ok": True}


@app.get("/api/jobs/{job_id}/events")
async def job_events(job_id: str):
    """진행 상황 스트림(SSE): (YouTube면 download 진행률 → video 재생 준비) → frames(0.1초 묶음) …
    끝에 done / stopped / failed 하나.
    ('error'는 EventSource의 연결 오류 이벤트 이름과 겹쳐서 'failed'로 보낸다.)"""
    job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(404, "작업이 없습니다")

    def ev(name, data):
        return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    async def stream():
        sent, last_pct, ready_sent, preview_sent = 0, -1, False, False
        try:
            while True:
                with job.lock:
                    rows, total, finished = job.rows[sent:], job.total, job.done
                    bright = b"".join(job.bright[sent:sent + len(rows)])
                    flash = b"".join(job.flash[sent:sent + len(rows)])
                    bright_rows = len(job.bright[0]) if job.bright else 0
                if job.stage == "download" and int(job.dl_pct) != last_pct:
                    last_pct = int(job.dl_pct)
                    yield ev("download", {"pct": last_pct})
                if job.url and job.stage == "analyze" and not ready_sent:
                    ready_sent = True
                    yield ev("video", {"name": job.name, "src": f"/api/jobs/{job_id}/video"})
                if job.preview and not preview_sent:     # 브라우저가 못 여는 형식 → 재생용 mp4를 만드는 중
                    preview_sent = True
                    yield ev("preview", {"state": job.preview})
                if rows:
                    sent += len(rows)
                    yield ev("frames", {"total": total, "rows": rows, "brightRows": bright_rows,
                                        "bright": base64.b64encode(bright).decode("ascii"),
                                        "flash": base64.b64encode(flash).decode("ascii")})
                if finished and sent >= len(job.rows):
                    if job.result is not None:
                        yield ev("done", job.result)
                    elif job.error is not None:
                        yield ev("failed", {"message": job.error})
                    else:
                        yield ev("stopped", {})
                    break
                await asyncio.sleep(0.1)
        finally:
            if not job.done:              # 브라우저가 연결을 끊으면(창 닫기·새로고침) 분석도 멈춘다
                job.stop = True

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})


@app.middleware("http")
async def _no_stale_assets(request, call_next):
    """화면 파일(html·js·css)은 매번 최신인지 확인하게 — 업데이트 후 예전 파일이 캐시에서 쓰이지 않도록."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")


def _free_port(port):
    """port가 비어 있으면 그대로, 쓰는 중이면 OS가 골라 주는 빈 포트."""
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
            return port
        except OSError:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]


def main():
    ap = argparse.ArgumentParser(description="깜빡임 분석 로컬 웹 UI")
    ap.add_argument("--port", type=int, default=8765, help="포트 (기본 8765)")
    ap.add_argument("--no_browser", action="store_true", help="브라우저를 자동으로 열지 않음")
    args = ap.parse_args()
    port = _free_port(args.port)
    if port != args.port:
        print(f"포트 {args.port}은(는) 다른 프로그램이 쓰고 있어 {port}을(를) 씁니다.", flush=True)
    url = f"http://127.0.0.1:{port}"
    print(f"웹 UI: {url}  (종료: Ctrl+C)", flush=True)
    if not args.no_browser:
        threading.Timer(1.0, webbrowser.open, args=(url,)).start()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main()
