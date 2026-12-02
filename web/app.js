"use strict";
// 깜빡임 검수 화면. 흐름: 영상 넣기(파일 또는 YouTube 주소) → 업로드/다운로드 · 분석(SSE로 실시간)
// → 판정 요약 · 영상 + 위험도 띠 · 문제 목록 · 그래프. 띠·그래프·문제 목록을 누르면 영상이 그 시점으로 이동한다.
// 내 파일은 브라우저가 직접 재생하고, YouTube 영상은 서버가 내려받은 파일을 받아 재생한다.

const $ = (id) => document.getElementById(id);
const el = {
  empty: $("empty"), workspace: $("workspace"), dropzone: $("dropzone"), overlay: $("drop-overlay"),
  input: $("file-input"), input2: $("file-input-2"), fileName: $("file-name"), btnStop: $("btn-stop"), btnNew: $("btn-new"),
  urlForm: $("url-form"), urlInput: $("url-input"), urlForm2: $("url-form-2"), urlInput2: $("url-input-2"),
  verdict: $("verdict"), line: $("summary-line"), sub: $("summary-sub"), progress: $("progress"), bar: $("progress-bar"),
  video: $("video"), videoNote: $("video-note"), strip: $("strip"), time: $("readout-time"), risk: $("readout-risk"),
  list: $("issue-list"), listEmpty: $("issues-empty"), title: $("issues-title"), showWarn: $("show-warn"),
  prev: $("btn-prev"), next: $("btn-next"), chart: $("chart"), legend: $("legend"), details: $("details"),
  overview: $("overview"), mFail: $("m-fail"), mRisk: $("m-risk"), mFlash: $("m-flash"), mArea: $("m-area"),
  distBar: $("dist-bar"), distLegend: $("dist-legend"), flags: $("flags"),
  detail: $("detail"), dKind: $("d-kind"), dRange: $("d-range"), dMeta: $("d-meta"), thumbs: $("thumbs"), gauges: $("gauges"),
};
const thumbImgs = [0, 1, 2].map((i) => $(`th-${i}`));
const thumbCaps = [0, 1, 2].map((i) => $(`tc-${i}`));

let CFG = { ymax: 3.5, pass_line: 0.45, risk_fail: 0.5, risk_max: 3.4, fail_transitions: 7, bands: [0.25, 0.45, 0.65] };
fetch("/api/config").then((r) => r.json()).then((c) => { CFG = c; redraw(); }).catch(() => {});

const S = {
  file: null, url: null, jobId: null, es: null, phase: "empty",     // empty | running | done | stopped | error
  t: [], lr: [], rr: [], lc: [], rc: [], ext: null,
  total: 0, dt: 0, duration: 0, segments: [], visible: [], current: -1,
  hidden: new Set(), result: null,
};

// ── 시간 ──
function fmt(sec, dec = 2) {
  sec = Math.max(0, sec || 0);
  let m = Math.floor(sec / 60);
  let s = sec - m * 60;
  if (dec === 0) return `${m}:${String(Math.floor(s)).padStart(2, "0")}`;
  s = Number(s.toFixed(dec));
  if (s >= 60) { m += 1; s = 0; }
  return `${m}:${s.toFixed(dec).padStart(3 + dec, "0")}`;
}
const xMax = () => Math.max(1, S.duration || (S.t.length ? S.t[S.t.length - 1] + S.dt : 0) || el.video.duration || 1);

function indexAt(time) {                     // time 이하인 마지막 프레임 (이분 탐색)
  const t = S.t;
  let lo = 0, hi = t.length - 1;
  if (hi < 0 || time < t[0]) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (t[mid] <= time) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// ── 영상 넣기 ──
function busy() {
  if (S.phase !== "running") return false;
  el.sub.textContent = "분석 중에는 다른 영상을 넣을 수 없어요. 분석을 중지하거나 끝난 뒤에 넣어 주세요.";
  return true;
}
// 구간 썸네일은 화면에 없는 보조 비디오로 찍는다 (메인 영상의 재생 위치를 건드리지 않게)
const thumbVideo = document.createElement("video");
thumbVideo.muted = true;
thumbVideo.preload = "auto";
thumbVideo.playsInline = true;
const thumbCache = new Map();
let thumbQueue = Promise.resolve(), thumbToken = 0;

function setVideo(src) {
  if (S.url) { URL.revokeObjectURL(S.url); S.url = null; }
  el.videoNote.hidden = true;
  el.video.hidden = false;
  if (src) el.video.src = src; else el.video.removeAttribute("src");
  el.video.load();
  setThumbSource(src);
}
function setThumbSource(src) {
  thumbCache.clear();
  if (src) thumbVideo.src = src; else thumbVideo.removeAttribute("src");
  thumbVideo.load();
}
function pick(f) {
  if (!f || busy()) return;
  S.file = f;
  setVideo(null);
  S.url = URL.createObjectURL(f);
  el.video.src = S.url;
  setThumbSource(S.url);
  el.fileName.textContent = f.name;
  start({ file: f });
}
function pickUrl(url) {
  url = url.trim();
  if (!url || busy()) return;
  S.file = null;
  setVideo(null);
  el.fileName.textContent = url;
  start({ url });
}
el.urlForm.addEventListener("submit", (e) => { e.preventDefault(); pickUrl(el.urlInput.value); });
el.urlForm2.addEventListener("submit", (e) => { e.preventDefault(); pickUrl(el.urlInput2.value); el.urlInput2.value = ""; });
el.input.addEventListener("change", () => { pick(el.input.files[0]); el.input.value = ""; });
el.input2.addEventListener("change", () => { pick(el.input2.files[0]); el.input2.value = ""; });
el.dropzone.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.input.click(); } });

let dragDepth = 0;
window.addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; if (S.phase !== "running") el.overlay.hidden = false; });
window.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) el.overlay.hidden = true; });
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => { e.preventDefault(); dragDepth = 0; el.overlay.hidden = true; pick(e.dataTransfer.files[0]); });

el.video.addEventListener("error", () => { if (el.video.getAttribute("src")) { el.video.hidden = true; el.videoNote.hidden = false; } });
el.video.addEventListener("loadedmetadata", redraw);

// ── 화면 단계 ──
function setPhase(phase) {
  S.phase = phase;
  document.body.className = `is-${phase}`;
  el.empty.hidden = phase !== "empty";
  el.workspace.hidden = phase === "empty";
  el.btnStop.hidden = phase !== "running";
  el.btnNew.hidden = phase === "running" || phase === "empty";
  el.urlForm2.hidden = phase === "running" || phase === "empty";
  el.progress.hidden = phase !== "running";
  el.overview.hidden = phase !== "done";
  el.detail.hidden = true;
}
function setVerdict(text, cls) { el.verdict.textContent = text; el.verdict.className = `verdict ${cls || ""}`; }

// ── 분석 ──
function start(src) {
  Object.assign(S, { t: [], lr: [], rr: [], lc: [], rc: [], ext: null, total: 0, dt: 0, duration: 0, segments: [], visible: [], current: -1, result: null });
  setPhase("running");
  setVerdict(src.url ? "다운로드 중" : "업로드 중", "running");
  el.line.textContent = src.url ? "YouTube 영상을 내려받고 있어요." : "영상을 분석 서버로 보내고 있어요.";
  el.sub.textContent = "";
  el.details.textContent = "";
  el.bar.style.width = "0%";
  renderIssues();
  redraw();

  const xhr = new XMLHttpRequest();
  xhr.onload = () => {
    const body = (() => { try { return JSON.parse(xhr.responseText); } catch { return {}; } })();
    if (xhr.status !== 200) return fail(body.detail || `요청에 실패했어요 (HTTP ${xhr.status}).`);
    S.jobId = body.id;
    listen();
  };
  xhr.onerror = () => fail("분석 서버에 연결할 수 없어요. 터미널에서 web.py가 실행 중인지 확인해 주세요.");
  if (src.url) {
    xhr.open("POST", "/api/analyze-url");
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.send(JSON.stringify({ url: src.url }));
    return;
  }
  const form = new FormData();
  form.append("file", src.file);
  xhr.open("POST", "/api/analyze");
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    el.bar.style.width = `${(e.loaded / e.total) * 100}%`;
    el.sub.textContent = `업로드 ${Math.round((e.loaded / e.total) * 100)}%`;
  };
  xhr.send(form);
}

function listen() {
  if (S.file) analyzing();
  const es = new EventSource(`/api/jobs/${S.jobId}/events`);
  S.es = es;
  let ended = false;
  es.addEventListener("download", (e) => {
    const { pct } = JSON.parse(e.data);
    el.bar.style.width = `${pct}%`;
    el.sub.textContent = `내려받는 중 ${pct}%`;
  });
  es.addEventListener("video", (e) => {          // YouTube 다운로드 끝 → 서버의 파일로 재생, 분석 시작
    const d = JSON.parse(e.data);
    el.fileName.textContent = d.name;
    setVideo(d.src);
    analyzing();
  });
  es.addEventListener("frames", (e) => {
    const d = JSON.parse(e.data);
    for (const [t, lr, rr, lc, rc] of d.rows) { S.t.push(t); S.lr.push(lr); S.rr.push(rr); S.lc.push(lc); S.rc.push(rc); }
    S.total = d.total;
    const n = S.t.length;
    if (!S.dt && n > 1) S.dt = S.t[n - 1] / (n - 1);
    if (S.dt && S.total) S.duration = S.total * S.dt;
    const pct = S.total ? Math.min(100, (n / S.total) * 100) : 0;
    el.bar.style.width = `${pct}%`;
    el.sub.textContent = S.total ? `${n} / ${S.total} 프레임 (${Math.round(pct)}%)` : `${n} 프레임`;
    scheduleRedraw();
  });
  es.addEventListener("done", (e) => { ended = true; es.close(); finish(JSON.parse(e.data)); });
  es.addEventListener("stopped", () => {
    ended = true; es.close();
    setPhase("stopped");
    setVerdict("중지됨", "");
    el.line.textContent = "분석을 중지했어요.";
    el.sub.textContent = "다른 영상 분석을 누르거나 영상을 끌어다 놓으면 처음부터 다시 분석해요.";
  });
  es.addEventListener("failed", (e) => { ended = true; es.close(); fail(`영상을 분석하지 못했어요: ${JSON.parse(e.data).message}`); });
  es.onerror = () => { if (!ended) { es.close(); fail("분석 중에 서버 연결이 끊겼어요. web.py가 실행 중인지 확인해 주세요."); } };
}

function analyzing() {
  setVerdict("분석 중", "running");
  el.line.textContent = "프레임마다 깜빡임을 검사하고 있어요.";
  el.bar.style.width = "0%";
}

el.btnStop.addEventListener("click", () => {
  if (S.jobId) fetch(`/api/jobs/${S.jobId}/stop`, { method: "POST" }).catch(() => {});
  el.sub.textContent = "중지하는 중이에요.";
});

function fail(msg) {
  setPhase("error");
  setVerdict("오류", "fail");
  el.line.textContent = msg;
  el.sub.textContent = "영상 파일이 손상되지 않았는지 확인하고 다시 넣어 주세요.";
}

function finish(r) {
  const s = r.series;
  const segments = [...r.segments].sort((a, b) => a.start - b.start);      // 시간 순서 — 이전/다음이 앞뒤로 튀지 않게
  Object.assign(S, { t: s.t, lr: s.lr, rr: s.rr, lc: s.lc, rc: s.rc, ext: s.ext, segments, result: r });
  const n = s.t.length;
  S.dt = n > 1 ? s.t[n - 1] / (n - 1) : S.dt;
  S.duration = n ? s.t[n - 1] + S.dt : 0;
  setPhase("done");

  const fails = r.segments.filter((g) => g.kind === "FAIL");
  const warns = r.segments.filter((g) => g.kind === "WARN");
  setVerdict(r.verdict, r.verdict === "PASS" ? "pass" : "fail");
  if (r.verdict === "FAIL") {
    el.line.textContent = warns.length ? `FAIL 구간 ${fails.length}개, 경고 구간 ${warns.length}개가 있어요.` : `FAIL 구간 ${fails.length}개가 있어요.`;
  } else {
    el.line.textContent = warns.length ? `기준을 넘는 깜빡임은 없어요. 경고 구간 ${warns.length}개는 참고용이에요.` : "기준을 넘는 깜빡임이 없어요.";
  }
  el.sub.textContent = [                                    // 최고 위험도는 아래 요약 지표에 있다
    `영상 길이 ${fmt(S.duration, 0)}`,
    `${r.fps.toFixed(2).replace(/\.?0+$/, "")}fps, ${r.frames}프레임`,
  ].filter(Boolean).join(", ");
  renderOverview(r);
  el.details.textContent = `그래프의 전환 수는 FAIL 기준인 ${r.fail_transitions}회가 위험도 0.5 높이에 오도록 그렸어요. 세로축은 0~3.5로 고정이에요.`;
  renderIssues();
  const firstFail = S.visible.findIndex((g) => g.kind === "FAIL");
  if (S.visible.length) select(Math.max(0, firstFail), true);   // 첫 FAIL 구간(없으면 첫 경고)으로 바로 이동
  else showReadout(playhead());
  redraw();
}

// ── 영상 전체 요약 ──
const secText = (sec) => (sec < 60 ? `${sec.toFixed(2)}초` : fmt(sec));
const pctText = (x) => `${(x * 100).toFixed(x > 0 && x < 0.01 ? 1 : 0)}%`;
function metric(dd, main, small, over) {
  dd.textContent = main;
  if (small) { const sm = document.createElement("small"); sm.textContent = small; dd.appendChild(sm); }
  dd.classList.toggle("over", !!over);
}
function renderOverview(r) {
  const o = r.overview, d = Math.max(o.duration, 1e-6);
  metric(el.mFail, secText(o.fail_sec), `영상의 ${pctText(o.fail_sec / d)}`, o.fail_sec > 0);
  metric(el.mRisk, o.max_risk.toFixed(1), o.max_risk > 0 ? fmt(o.max_risk_at) : "", o.max_risk >= CFG.risk_fail);
  metric(el.mFlash, `${(o.max_transitions / 2).toFixed(1)}회`, `전환 ${o.max_transitions}회`, o.max_transitions >= r.fail_transitions);
  metric(el.mArea, pctText(o.max_area), `기준 ${pctText(o.area_threshold)}`, o.max_area > o.area_threshold);
  const fail = o.fail_sec / d, warn = o.warn_sec / d, pass = Math.max(0, 1 - fail - warn);
  const [p, w, f] = el.distBar.children;
  p.style.width = `${pass * 100}%`; w.style.width = `${warn * 100}%`; f.style.width = `${fail * 100}%`;
  el.distLegend.textContent = `PASS ${pctText(pass)}   경고 ${pctText(warn)}   FAIL ${pctText(fail)}  (영상 시간 기준)`;
  el.flags.textContent = "";
  for (const [label, on] of [["휘도 FAIL", r.luminance_fail], ["적색 FAIL", r.red_fail], ["지속 깜빡임 경고", r.extended_warn]]) {
    const span = document.createElement("span");
    span.className = `flag ${on ? "on" : ""}`;
    span.textContent = `${label} ${on ? "있음" : "없음"}`;
    el.flags.appendChild(span);
  }
}

// ── 선택한 구간 상세 ──
function gauge(label, value, frac, mark, over, note) {
  const g = document.createElement("div");
  g.className = `gauge ${over ? "over" : ""}`;
  g.innerHTML = `<div class="g-top"><span></span><b></b></div>
    <div class="g-bar"><div class="g-fill"></div><div class="g-mark"></div></div><div class="g-note"></div>`;
  g.querySelector(".g-top span").textContent = label;
  g.querySelector(".g-top b").textContent = value;
  g.querySelector(".g-fill").style.width = `${Math.min(1, frac) * 100}%`;
  g.querySelector(".g-mark").style.left = `calc(${mark * 100}% - 1px)`;
  g.querySelector(".g-note").textContent = note;
  return g;
}
function renderDetail(g) {
  if (!g || S.phase !== "done") { el.detail.hidden = true; return; }
  el.detail.hidden = false;
  el.dKind.textContent = g.kind === "FAIL" ? "FAIL" : "경고";
  el.dKind.className = `tag ${g.kind === "FAIL" ? "fail" : "warn"}`;
  el.dRange.textContent = `${fmt(g.start)} ~ ${fmt(g.end)}`;
  el.dMeta.textContent = `${g.duration.toFixed(2)}초, ${g.channel === "red" ? "적색" : "휘도"} 깜빡임`;
  const ft = S.result.fail_transitions, area = S.result.overview.area_threshold;
  el.gauges.replaceChildren(
    gauge("위험도", g.risk.toFixed(1), g.risk / CFG.risk_max, CFG.risk_fail / CFG.risk_max, g.risk >= CFG.risk_fail, `0.5 이상이면 FAIL`),
    gauge("1초 깜빡임", `${(g.transitions / 2).toFixed(1)}회`, g.transitions / 16, ft / 16, g.transitions >= ft, `전환 ${g.transitions}회, 3회 초과(전환 ${ft}회)면 위험`),
    gauge("깜빡임 면적", pctText(g.area), g.area, area, g.area > area, `시야 10° 범위 대비, ${pctText(area)} 넘으면 위험`),
  );
  const caps = [`시작 ${fmt(g.start)}`, `최고 위험 ${fmt(g.peak)}`, `끝 ${fmt(g.end)}`];
  thumbCaps.forEach((c, i) => { c.textContent = caps[i]; });
  loadThumbs(g);
}

function grabFrame(time) {
  return new Promise((resolve, reject) => {
    const onSeeked = () => {
      thumbVideo.removeEventListener("error", onError);
      const w = 320, h = Math.round((w * (thumbVideo.videoHeight || 9)) / (thumbVideo.videoWidth || 16));
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      c.getContext("2d").drawImage(thumbVideo, 0, 0, w, h);
      resolve(c.toDataURL("image/jpeg", 0.8));
    };
    const onError = () => { thumbVideo.removeEventListener("seeked", onSeeked); reject(new Error("thumb")); };
    thumbVideo.addEventListener("seeked", onSeeked, { once: true });
    thumbVideo.addEventListener("error", onError, { once: true });
    thumbVideo.currentTime = time;
  });
}
function loadThumbs(g) {
  const token = ++thumbToken;
  thumbImgs.forEach((img) => img.removeAttribute("src"));
  if (el.video.hidden || !thumbVideo.getAttribute("src")) { el.thumbs.hidden = true; return; }
  el.thumbs.hidden = false;
  const key = `${g.start}|${g.end}`;
  // 보조 비디오 하나로 차례대로 찍는다 — 빠르게 다른 구간을 누르면 앞 요청은 건너뛴다
  thumbQueue = thumbQueue.then(async () => {
    if (token !== thumbToken) return;
    let shots = thumbCache.get(key);
    if (!shots) {
      if (thumbVideo.readyState < 1) await new Promise((r) => thumbVideo.addEventListener("loadedmetadata", r, { once: true }));
      shots = [];
      for (const t of [g.start, g.peak, g.end]) {
        if (token !== thumbToken) return;
        shots.push(await grabFrame(Math.min(t + S.dt / 2, Math.max(0, thumbVideo.duration - 0.01))));
      }
      thumbCache.set(key, shots);
    }
    if (token === thumbToken) shots.forEach((u, i) => { thumbImgs[i].src = u; });
  }).catch(() => { if (token === thumbToken) el.thumbs.hidden = true; });
}

// ── 문제 목록 ──
el.showWarn.addEventListener("change", () => { renderIssues(); renderDetail(S.visible[S.current]); redraw(); });

function renderIssues() {
  const showWarn = el.showWarn.checked;
  S.visible = S.segments.filter((g) => g.kind === "FAIL" || showWarn);
  S.current = Math.min(S.current, S.visible.length - 1);
  el.list.textContent = "";
  const fails = S.segments.filter((g) => g.kind === "FAIL").length;
  const warns = S.segments.length - fails;
  el.title.textContent = S.phase === "done" ? `문제 구간 ${fails + (showWarn ? warns : 0)}개` : "문제 구간";
  el.listEmpty.hidden = S.visible.length > 0;
  el.listEmpty.textContent = S.phase !== "done" ? "분석이 끝나면 문제 구간이 여기에 나와요."
    : S.segments.length ? "FAIL 구간이 없어요. 경고 구간도 보려면 위 상자를 켜 주세요." : "문제 구간이 없어요.";
  S.visible.forEach((g, i) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.className = `issue ${g.kind === "FAIL" ? "fail" : "warn"}`;
    b.setAttribute("aria-current", i === S.current ? "true" : "false");
    const len = Math.max(S.dt, g.end - g.start + S.dt);
    b.innerHTML = `<span class="bar"></span>
      <span class="when"><b>${fmt(g.start)} ~ ${fmt(g.end)}</b>
      <small>${g.kind === "FAIL" ? "FAIL" : "경고"}, ${g.channel === "red" ? "적색" : "휘도"} 깜빡임, ${len.toFixed(2)}초</small></span>
      <span class="peak" title="구간 최고 위험도">${g.risk.toFixed(1)}</span>`;
    b.addEventListener("click", () => select(i, true));
    li.appendChild(b);
    el.list.appendChild(li);
  });
  updateNav();
}

function updateNav() {
  el.prev.disabled = S.current <= 0;
  el.next.disabled = S.current >= S.visible.length - 1;
  el.list.querySelectorAll(".issue").forEach((b, i) => b.setAttribute("aria-current", i === S.current ? "true" : "false"));
}

function select(i, seek) {
  if (i < 0 || i >= S.visible.length) return;
  S.current = i;
  updateNav();
  el.list.children[i]?.scrollIntoView({ block: "nearest" });
  const g = S.visible[i];
  if (seek !== false && !el.video.hidden) {
    el.video.pause();
    el.video.currentTime = g.peak + S.dt / 2;              // 프레임 한가운데로
  }
  showReadout(g.peak);
  renderDetail(g);
  redraw();
}
el.prev.addEventListener("click", () => select(S.current - 1, true));
el.next.addEventListener("click", () => select(S.current + 1, true));

window.addEventListener("keydown", (e) => {
  if (S.phase !== "done" || e.target.closest("input, video")) return;
  if (e.key === " " && e.target.closest("button, label")) return;   // 버튼 위 Space는 버튼 누르기
  if (e.key === "ArrowLeft") { e.preventDefault(); select(S.current - 1, true); }
  else if (e.key === "ArrowRight") { e.preventDefault(); select(S.current + 1, true); }
  else if (e.key === " " && !el.video.hidden) { e.preventDefault(); el.video.paused ? el.video.play() : el.video.pause(); }
});

// ── 재생 위치 ──
function playhead() { return el.video.hidden ? S.seek || 0 : el.video.currentTime; }
function showReadout(time) {
  el.time.textContent = fmt(time);
  const i = indexAt(time);
  if (i < 0) { el.risk.textContent = "위험도 —"; el.risk.className = "risk-chip"; return; }
  const r = Math.max(S.lr[i] || 0, S.rr[i] || 0);
  el.risk.textContent = `위험도 ${r.toFixed(1)}`;
  el.risk.className = `risk-chip ${r >= CFG.risk_fail ? "fail" : r > 0 ? "warn" : ""}`;
}
function seekTo(time) {
  time = Math.max(0, Math.min(xMax(), time));
  S.seek = time;
  if (!el.video.hidden) el.video.currentTime = time;
  showReadout(time);
  // 그 시간이 들어 있는 문제 구간을 고른다
  const i = S.visible.findIndex((g) => time >= g.start && time <= g.end + S.dt);
  if (i >= 0) { S.current = i; updateNav(); el.list.children[i]?.scrollIntoView({ block: "nearest" }); renderDetail(S.visible[i]); }
  redraw();
}
let raf = 0;
function tick() { showReadout(playhead()); drawStrip(); drawChart(); raf = el.video.paused ? 0 : requestAnimationFrame(tick); }
el.video.addEventListener("play", () => { if (!raf) raf = requestAnimationFrame(tick); });
el.video.addEventListener("seeked", () => { showReadout(playhead()); redraw(); });
el.video.addEventListener("timeupdate", () => { if (!raf) { showReadout(playhead()); redraw(); } });

function canvasX(canvas, e) { const r = canvas.getBoundingClientRect(); return ((e.clientX - r.left) / r.width) * xMax(); }
let scrubbing = false;
el.strip.addEventListener("pointerdown", (e) => { if (!S.t.length) return; scrubbing = true; el.strip.setPointerCapture(e.pointerId); seekTo(canvasX(el.strip, e)); });
el.strip.addEventListener("pointermove", (e) => { if (scrubbing) seekTo(canvasX(el.strip, e)); });
el.strip.addEventListener("pointerup", () => { scrubbing = false; });
el.chart.addEventListener("click", (e) => { if (S.t.length) seekTo(canvasX(el.chart, e)); });

// ── 그리기 ──
let pending = false;
function scheduleRedraw() { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; redraw(); }); } }
function redraw() { drawStrip(); drawChart(); }
window.addEventListener("resize", scheduleRedraw);

function setup(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return null;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  return { ctx, W, H };
}

const C = { fail: "#d7263d", warn: "#e39a0b", ink: "#17202a", muted: "#5f6b78", line: "#d3d9e0", lum: "#2f3e4f", ext: "#3b82c4" };

// 위험도 띠: 픽셀 열마다 그 시간 범위의 최고 위험도를 색으로 (경고 = 호박색 농도, FAIL = 빨강)
function drawStrip() {
  const c = setup(el.strip);
  if (!c) return;
  const { ctx, W, H } = c;
  const X = xMax();
  ctx.fillStyle = "#f3f5f7"; ctx.fillRect(0, 0, W, H);
  const n = S.t.length;
  if (n) {
    const analyzedW = Math.min(W, ((S.t[n - 1] + S.dt) / X) * W);
    ctx.fillStyle = "#e3e8ed"; ctx.fillRect(0, 0, analyzedW, H);
    const col = new Float32Array(Math.ceil(W));
    for (let i = 0; i < n; i++) {
      const x0 = Math.floor((S.t[i] / X) * W), x1 = Math.max(x0, Math.floor(((S.t[i] + S.dt) / X) * W) - 1);
      const r = Math.max(S.lr[i], S.rr[i]);
      for (let x = x0; x <= x1 && x < col.length; x++) if (r > col[x]) col[x] = r;
    }
    const showWarn = el.showWarn.checked || S.phase !== "done";
    for (let x = 0; x < col.length; x++) {
      const r = col[x];
      if (r >= CFG.risk_fail) { ctx.fillStyle = C.fail; ctx.fillRect(x, 0, 1, H); }
      else if (r > 0 && showWarn) { ctx.globalAlpha = 0.3 + Math.min(1, r / 0.4) * 0.55; ctx.fillStyle = C.warn; ctx.fillRect(x, 6, 1, H - 12); ctx.globalAlpha = 1; }
    }
  }
  const g = S.visible[S.current];
  if (g && S.phase === "done") {
    const a = (g.start / X) * W, b = ((g.end + S.dt) / X) * W;
    ctx.strokeStyle = C.ink; ctx.lineWidth = 2; ctx.strokeRect(a - 1, 1, Math.max(3, b - a + 2), H - 2);
  }
  if (n || el.video.duration) {
    const px = (playhead() / X) * W;
    ctx.fillStyle = C.ink; ctx.fillRect(Math.round(px) - 1, 0, 2, H);
    ctx.beginPath(); ctx.moveTo(px - 5, 0); ctx.lineTo(px + 5, 0); ctx.lineTo(px, 6); ctx.fill();
  }
}

function tickStep(span, width) {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
  const want = span / Math.max(1, width / 90);
  return steps.find((s) => s >= want) || steps[steps.length - 1];
}

// 위험도 그래프: 세로축 위험도. 기준선(0.5) 위는 연한 빨강, 전환 수는 7회 = 0.5 높이
function drawChart() {
  const c = setup(el.chart);
  if (!c) return;
  const { ctx, W, H } = c;
  const L = 34, B = 22, T = 6;
  const pw = W - L, ph = H - B - T;
  const X = xMax();
  const ymax = CFG.ymax;                                     // GUI와 같은 0~3.5 고정 — 그래프 높이를 그대로 비교할 수 있게
  const px = (t) => L + (t / X) * pw;
  const py = (v) => T + ph - (Math.min(v, ymax) / ymax) * ph;

  ctx.fillStyle = "#fdf2f4"; ctx.fillRect(L, T, pw, py(CFG.pass_line) - T);
  ctx.font = "12px " + getComputedStyle(document.body).fontFamily; ctx.textBaseline = "middle";

  // 세로축 눈금
  ctx.fillStyle = C.muted; ctx.textAlign = "right";
  const yt = [0, 0.5, 1, 2, 3];
  ctx.strokeStyle = "#eef1f4"; ctx.lineWidth = 1;
  for (const v of yt) {
    if (v > ymax) continue;
    const y = Math.round(py(v)) + 0.5;
    ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(W, y); ctx.stroke();
    ctx.fillText(v.toFixed(1), L - 6, y);
  }
  // 가로축 눈금
  const step = tickStep(X, pw);
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  for (let t = 0; t <= X; t += step) {
    const x = Math.round(px(t)) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke();
    ctx.fillText(fmt(t, step < 1 ? 1 : 0), x, T + ph + 5);
  }
  // FAIL 기준선
  const yl = Math.round(py(CFG.pass_line)) + 0.5;
  ctx.strokeStyle = C.fail; ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(L, yl); ctx.lineTo(W, yl); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = C.fail; ctx.textAlign = "right"; ctx.textBaseline = "bottom";
  ctx.fillText("FAIL 기준 0.5", W - 6, yl - 3);

  // 선택한 문제 구간
  const g = S.visible[S.current];
  if (g && S.phase === "done") {
    ctx.fillStyle = "rgba(23, 32, 42, 0.08)";
    ctx.fillRect(px(g.start), T, Math.max(2, px(g.end + S.dt) - px(g.start)), ph);
  }

  const k = CFG.risk_fail / CFG.fail_transitions;
  const on = (s) => !S.hidden.has(s);
  if (on("lc")) series(ctx, S.lc, (v) => v * k, C.lum, 1, null, px, py, 0.55);
  if (on("rc")) series(ctx, S.rc, (v) => v * k, C.fail, 1, null, px, py, 0.55);
  if (on("ext") && S.ext) series(ctx, S.ext, (v) => (v >= 0.8 ? v * CFG.bands[0] : 0), C.ext, 2, null, px, py, 1);
  if (on("lr")) series(ctx, S.lr, (v) => Math.min(v, CFG.risk_max), C.lum, 2.5, [1, 4], px, py, 1);
  if (on("rr")) series(ctx, S.rr, (v) => Math.min(v, CFG.risk_max), C.fail, 2.5, [1, 4], px, py, 1);

  if (S.t.length || el.video.duration) {
    const x = Math.round(px(playhead())) + 0.5;
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke();
  }
}

function series(ctx, values, f, color, width, dash, px, py, alpha) {
  const t = S.t, n = Math.min(values.length, t.length);
  if (n < 2) return;
  ctx.save();
  ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineJoin = "round";
  ctx.setLineDash(dash || []); ctx.lineCap = dash ? "round" : "butt";
  ctx.beginPath(); ctx.moveTo(px(t[0]), py(f(values[0])));
  for (let i = 1; i < n; i++) ctx.lineTo(px(t[i]), py(f(values[i])));
  ctx.stroke();
  ctx.restore();
}

el.legend.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-series]");
  if (!b) return;
  const s = b.dataset.series;
  S.hidden.has(s) ? S.hidden.delete(s) : S.hidden.add(s);
  b.classList.toggle("on", !S.hidden.has(s));
  drawChart();
});

setPhase("empty");
