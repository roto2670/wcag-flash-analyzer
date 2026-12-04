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
  advice: $("advice"),
  framePrev: $("btn-frame-prev"), frameNext: $("btn-frame-next"), speed: $("speed"), loop: $("btn-loop"),
  zoomIn: $("btn-zoom-in"), zoomOut: $("btn-zoom-out"), zoomReset: $("btn-zoom-reset"), zoomRange: $("zoom-range"),
  btnReport: $("btn-report"), overlay: $("overlay"), area: $("btn-area"),
  map: $("map"), detailEmpty: $("detail-empty"),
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
  view: null,                 // 그래프가 보여주는 시간 범위 [시작, 끝] (null = 전체)
  loop: false,                // 선택한 구간 반복 재생
  masks: null,                // 프레임별 깜빡이는 영역 격자 (/api/jobs/{id}/masks)
  bright: new Uint8Array(0),  // 밝기 지도: 프레임마다 화면 세로 위치(brightRows칸)별 평균 휘도(cd), 이어 붙임
  brightRows: 0,
  flash: new Uint8Array(0),   // 프레임마다 [휘도 위험 픽셀 비율 brightRows칸, 적색 brightRows칸] (0~255)
  showArea: true,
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
  S.srcUrl = null;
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
  S.srcUrl = url;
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

const NOTE_CANT_PLAY = "이 형식은 브라우저에서 재생할 수 없어요. 분석 결과와 그래프는 그대로 볼 수 있어요.";
const NOTE_MAKING = "브라우저에서 재생할 수 없는 형식이라 재생용 영상을 만들고 있어요. 판정은 원본 파일로 계산해요.";
function showVideoNote(text) {
  el.videoNote.textContent = text;
  el.video.hidden = true;
  el.videoNote.hidden = false;
  updateLoopButton();
}
el.video.addEventListener("error", () => {
  if (el.video.getAttribute("src")) showVideoNote(S.preview === "making" ? NOTE_MAKING : NOTE_CANT_PLAY);
});
// 재생용 mp4: 서버가 다 만들 때까지 기다렸다가 그 영상으로 바꾼다 (보기 전용 — 판정에는 쓰지 않는다)
function waitPreview(jobId) {
  S.preview = "making";
  showVideoNote(NOTE_MAKING);
  const poll = () => {
    if (S.jobId !== jobId) return;                           // 그새 다른 영상을 넣었으면 그만
    fetch(`/api/jobs/${jobId}/preview`).then((r) => (r.ok ? r.json() : { state: "failed" })).then((d) => {
      if (S.jobId !== jobId) return;
      S.preview = d.state;
      if (d.state === "making") { setTimeout(poll, 700); return; }
      if (d.state === "ready") {
        const at = playhead();                                 // 영상이 숨어 있던 동안 고른 위치(S.seek)를 이어받는다
        setVideo(d.src);
        el.video.addEventListener("loadedmetadata", () => { el.video.currentTime = at; redraw(); }, { once: true });
        if (S.phase === "done") renderDetail(S.visible[S.current]);
      } else {
        showVideoNote(NOTE_CANT_PLAY);
      }
    }).catch(() => setTimeout(poll, 1500));
  };
  poll();
}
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
  el.btnReport.hidden = phase !== "done";
  el.detail.hidden = true;
  el.detailEmpty.hidden = false;
  updateLoopButton();
}
function setVerdict(text, cls) { el.verdict.textContent = text; el.verdict.className = `verdict ${cls || ""}`; }

// ── 분석 ──
function start(src) {
  Object.assign(S, { t: [], lr: [], rr: [], lc: [], rc: [], ext: null, total: 0, dt: 0, duration: 0, segments: [], visible: [], current: -1, result: null, view: null });
  setLoop(false);
  updateZoomLabel();
  S.masks = null;
  maskCache.clear();
  drawOverlay();
  S.preview = null;
  S.bright = new Uint8Array(0);
  S.flash = new Uint8Array(0);
  S.brightRows = 0;
  mapCache = null;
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
  es.addEventListener("preview", () => waitPreview(S.jobId));
  es.addEventListener("frames", (e) => {
    const d = JSON.parse(e.data);
    for (const [t, lr, rr, lc, rc] of d.rows) { S.t.push(t); S.lr.push(lr); S.rr.push(rr); S.lc.push(lc); S.rc.push(rc); }
    if (d.bright) appendBright(d.bright, d.flash, d.brightRows);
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
  // 한 문장 판정: 몇 개가 아니라 '언제'를 먼저
  const earliest = fails.slice().sort((a, b) => a.start - b.start)[0];
  if (r.verdict === "FAIL" && earliest) {
    el.line.textContent = fails.length > 1
      ? `${fmt(earliest.start)} 등 ${fails.length}곳에서 기준을 넘는 깜빡임이 있어요.`
      : `${fmt(earliest.start)}에 기준을 넘는 깜빡임이 있어요.`;
  } else {
    el.line.textContent = "기준을 넘는 깜빡임이 없어요.";
  }
  el.sub.textContent = [                                    // 최고 위험도는 옆 요약 지표에 있다
    warns.length ? `경고 구간 ${warns.length}개(판정 영향 없음)` : null,
    `영상 길이 ${fmt(S.duration, 0)}`,
    `${r.fps.toFixed(2).replace(/\.?0+$/, "")}fps, ${r.frames}프레임`,
  ].filter(Boolean).join(", ");
  renderOverview(r);
  fetch(`/api/jobs/${S.jobId}/masks`).then((res) => (res.ok ? res.json() : null))
    .then((m) => { S.masks = m; maskCache.clear(); drawOverlay(); }).catch(() => {});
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

// ── 깜빡임 원인(추정)과 통과 조건 ──
// 원인은 서버가 구간의 밝기 변화 패턴으로 추정한다(web.py Job._cause). 통과 조건은 계산식에서 나온다:
// 1초 전환 6회 이하면 위험 픽셀이 생기지 않고, 위험 면적 25% 이하면 위험도 점수가 FAIL에 닿지 않는다.
const CAUSES = {
  cut: ["장면 전환형", "1초 안에 밝기가 크게 다른 장면으로 여러 번 바뀌어요. 장면을 더 오래 보여 주거나, 이어지는 장면끼리 밝기 차이를 줄이세요."],
  repeat: ["반복 점멸형", "같은 부분이 밝아졌다 어두워지기를 반복해요(점멸, 회전하는 빛, 반복 무늬). 반복을 느리게 하거나, 밝기 차이를 줄이거나, 그 부분을 작게 하세요."],
  move: ["움직임형", "밝거나 어두운 물체·빛·무늬가 빠르게 지나가며 깜빡임으로 잡혔어요. 움직임을 느리게 하거나, 배경과의 밝기 차이를 줄이거나, 화면에서 차지하는 크기를 줄이세요."],
  red: ["적색 점멸형", "채도 높은 빨강이 깜빡여요. 빨강의 채도를 낮추거나, 깜빡임을 느리게 하세요."],
};
const causeName = (g) => (CAUSES[g.cause] || CAUSES.move)[0];
function causeClues(g) {
  const c = [g.scope === "full" ? "화면 전체" : g.scope === "part" ? "화면 일부" : null];
  if (g.cuts) c.push(`장면 전환 ${g.cuts}번`);
  if (g.returns) c.push(`되돌아가는 변화 ${g.returns}번`);
  return c.filter(Boolean).join(", ");
}
function passSteps(g) {                                    // FAIL 구간: 하나만 만족해도 통과하는 조건
  const ft = S.result.fail_transitions, area = S.result.overview.area_threshold;
  const steps = [
    `1초 깜빡임 ${(g.transitions / 2).toFixed(1)}회 → 3회 이하 (전환 ${g.transitions}회 → ${ft - 1}회 이하)`,
    `깜빡임 면적 ${pctText(g.area)} → ${pctText(area)} 이하`,
  ];
  if (g.channel === "red") steps.push("빨강 비율 80% 미만 (빨강 채도 낮추기)");
  return steps;
}
function renderAdvice(g) {
  const [name, tip] = CAUSES[g.cause] || CAUSES.move;
  const cause = document.createElement("section");
  cause.innerHTML = `<h3></h3><p></p><p class="clue"></p>`;
  cause.querySelector("h3").innerHTML = `원인 <small>(추정)</small>`;
  cause.querySelector("h3").append(` ${name}`);
  cause.querySelector("p").textContent = tip;
  cause.querySelector(".clue").textContent = causeClues(g) ? `근거: ${causeClues(g)}` : "";
  const fix = document.createElement("section");
  if (g.kind === "FAIL") {
    fix.innerHTML = `<h3>통과하려면 <small>하나만 만족해도 돼요</small></h3><ul></ul>`;
    for (const step of passSteps(g)) { const li = document.createElement("li"); li.textContent = step; fix.querySelector("ul").appendChild(li); }
  } else {
    fix.innerHTML = `<h3>판정 영향 없음</h3><p>경고 구간은 FAIL 기준 미만이라 고치지 않아도 돼요. 다른 환경에서는 결과가 달라질 수 있으니 위험도 0.4 구간은 눈여겨보세요.</p>`;
  }
  el.advice.replaceChildren(cause, fix);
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
  if (!g || S.phase !== "done") { el.detail.hidden = true; el.detailEmpty.hidden = false; return; }
  el.detail.hidden = false;
  el.detailEmpty.hidden = true;
  el.dKind.textContent = g.kind === "FAIL" ? "FAIL" : "경고";
  el.dKind.className = `tag ${g.kind === "FAIL" ? "fail" : "warn"}`;
  el.dRange.textContent = `${fmt(g.start)} ~ ${fmt(g.end)}`;
  el.dMeta.textContent = `${g.duration.toFixed(2)}초, ${g.channel === "red" ? "적색" : "휘도"} 깜빡임, ${causeName(g)}(추정)`;
  const ft = S.result.fail_transitions, area = S.result.overview.area_threshold;
  el.gauges.replaceChildren(
    gauge("위험도", g.risk.toFixed(1), g.risk / CFG.risk_max, CFG.risk_fail / CFG.risk_max, g.risk >= CFG.risk_fail, `0.5 이상이면 FAIL`),
    gauge("1초 깜빡임", `${(g.transitions / 2).toFixed(1)}회`, g.transitions / 16, ft / 16, g.transitions >= ft, `전환 ${g.transitions}회, 3회 초과(전환 ${ft}회)면 위험`),
    gauge("깜빡임 면적", pctText(g.area), g.area, area, g.area > area, `시야 10° 범위 대비, ${pctText(area)} 넘으면 위험`),
  );
  renderAdvice(g);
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
const canThumb = () => !el.video.hidden && !!thumbVideo.getAttribute("src");
// 구간의 시작·최고 위험·끝 장면 [3장]. 보조 비디오 하나로 차례대로 찍는다(큐). isStale()이 참이면 건너뛴다.
function getThumbs(g, isStale = () => false) {
  const key = `${g.start}|${g.end}`;
  const job = thumbQueue.then(async () => {
    if (thumbCache.has(key)) return thumbCache.get(key);
    if (isStale()) return null;
    if (thumbVideo.readyState < 1) await new Promise((r) => thumbVideo.addEventListener("loadedmetadata", r, { once: true }));
    const shots = [];
    for (const t of [g.start, g.peak, g.end]) {
      if (isStale()) return null;
      shots.push(await grabFrame(Math.min(t + S.dt / 2, Math.max(0, thumbVideo.duration - 0.01))));
    }
    thumbCache.set(key, shots);
    return shots;
  });
  thumbQueue = job.catch(() => null);
  return job;
}
function loadThumbs(g) {
  const token = ++thumbToken;
  thumbImgs.forEach((img) => img.removeAttribute("src"));
  if (!canThumb()) { el.thumbs.hidden = true; return; }
  el.thumbs.hidden = false;
  // 빠르게 다른 구간을 누르면 앞 요청은 건너뛴다
  getThumbs(g, () => token !== thumbToken)
    .then((shots) => { if (shots && token === thumbToken) shots.forEach((u, i) => { thumbImgs[i].src = u; }); })
    .catch(() => { if (token === thumbToken) el.thumbs.hidden = true; });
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
      <small>${g.kind === "FAIL" ? "FAIL" : "경고"}, ${causeName(g)}, ${len.toFixed(2)}초</small></span>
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
  if (seek !== false && el.video.hidden) S.seek = g.peak + S.dt / 2;   // 영상이 아직 없으면(재생용 mp4 준비 중) 위치만 기억
  if (seek !== false && !el.video.hidden) {
    if (S.loop) {                                          // 반복 중이면 새 구간을 처음부터 반복
      el.video.currentTime = loopRange()[0];
      el.video.play();
    } else {
      el.video.pause();
      el.video.currentTime = g.peak + S.dt / 2;            // 프레임 한가운데로
    }
  }
  ensureVisible(g.peak);
  showReadout(g.peak);
  renderDetail(g);
  updateLoopButton();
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
  else if (e.key === ",") { e.preventDefault(); stepFrame(-1); }
  else if (e.key === ".") { e.preventDefault(); stepFrame(1); }
  else if (e.key === "l" || e.key === "L") { e.preventDefault(); if (!el.loop.disabled) setLoop(!S.loop); }
  else if (e.key === "a" || e.key === "A") { e.preventDefault(); setArea(!S.showArea); }
});

// ── 깜빡이는 영역: 분석이 위험 픽셀로 본 칸을 영상 위에 칠한다 (노랑 휘도, 청록 적색) ──
const maskCache = new Map();
const AREA_COLORS = ["rgba(255, 214, 0, 0.45)", "rgba(0, 214, 230, 0.5)"];
function maskBits(b64) {
  if (!b64) return null;
  let bits = maskCache.get(b64);
  if (!bits) {
    const raw = atob(b64);
    bits = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bits[i] = raw.charCodeAt(i);
    maskCache.set(b64, bits);
    if (maskCache.size > 400) maskCache.delete(maskCache.keys().next().value);
  }
  return bits;
}
function drawOverlay() {
  const cv = el.overlay;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const m = S.masks, v = el.video;
  if (!S.showArea || !m || !m.rows || el.video.hidden || !v.videoWidth) return;
  const f = m.frames[indexAt(v.currentTime)];
  if (!f) return;
  // 영상이 화면 안에 실제로 그려진 영역(object-fit: contain)
  const sc = Math.min(W / v.videoWidth, H / v.videoHeight);
  const dw = v.videoWidth * sc, dh = v.videoHeight * sc, ox = (W - dw) / 2, oy = (H - dh) / 2;
  const cw = (dw * m.cell) / m.width, chh = (dh * m.cell) / m.height;
  f.forEach((b64, k) => {
    const bits = maskBits(b64);
    if (!bits) return;
    ctx.fillStyle = AREA_COLORS[k];
    for (let r = 0; r < m.rows; r++) {
      let run = -1;
      for (let c = 0; c <= m.cols; c++) {                 // 가로로 이어진 칸은 한 번에 칠한다
        const idx = r * m.cols + c;
        const on = c < m.cols && (bits[idx >> 3] >> (7 - (idx & 7))) & 1;
        if (on && run < 0) run = c;
        else if (!on && run >= 0) {
          ctx.fillRect(ox + run * cw, oy + r * chh, (c - run) * cw, Math.min(chh, dh - r * chh));
          run = -1;
        }
      }
    }
  });
}
function setArea(on) {
  S.showArea = on;
  el.area.setAttribute("aria-pressed", on ? "true" : "false");
  drawOverlay();
}
el.area.addEventListener("click", () => setArea(!S.showArea));

// ── 재생 제어: 프레임 이동 · 속도 · 구간 반복 ──
const frameDt = () => S.dt || 1 / 30;
function stepFrame(dir) {
  if (el.video.hidden) return;
  el.video.pause();
  el.video.currentTime = Math.max(0, Math.min(el.video.duration || xMax(), el.video.currentTime + dir * frameDt()));
}
el.framePrev.addEventListener("click", () => stepFrame(-1));
el.frameNext.addEventListener("click", () => stepFrame(1));

el.speed.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-rate]");
  if (!b) return;
  el.video.playbackRate = Number(b.dataset.rate);
  for (const x of el.speed.children) x.classList.toggle("on", x === b);
});

const LOOP_PAD = 0.3;                                      // 구간 앞뒤 여유 (초) — 깜빡임 전후 장면도 보이게
function loopRange() {
  const g = S.visible[S.current];
  if (!g) return null;
  return [Math.max(0, g.start - LOOP_PAD), Math.min(el.video.duration || xMax(), g.end + S.dt + LOOP_PAD)];
}
function updateLoopButton() {
  el.loop.disabled = el.video.hidden || S.phase !== "done" || !S.visible[S.current];
  if (el.loop.disabled && S.loop) setLoop(false);
}
function setLoop(on) {
  S.loop = on;
  el.loop.setAttribute("aria-pressed", on ? "true" : "false");
  if (on) {
    const r = loopRange();
    if (!r) return setLoop(false);
    el.video.currentTime = r[0];
    el.video.play();
  }
}
el.loop.addEventListener("click", () => setLoop(!S.loop));
function enforceLoop() {
  if (!S.loop || el.video.paused) return;
  const r = loopRange();
  if (r && (el.video.currentTime >= r[1] || el.video.currentTime < r[0] - 0.05)) el.video.currentTime = r[0];
}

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
  ensureVisible(time);
  const lr = S.loop && loopRange();                        // 반복 구간 밖을 누르면 반복을 끈다
  if (lr && (time < lr[0] || time > lr[1])) setLoop(false);
  if (!el.video.hidden) el.video.currentTime = time;
  showReadout(time);
  // 그 시간이 들어 있는 문제 구간을 고른다
  const i = S.visible.findIndex((g) => time >= g.start && time <= g.end + S.dt);
  if (i >= 0) { S.current = i; updateNav(); el.list.children[i]?.scrollIntoView({ block: "nearest" }); renderDetail(S.visible[i]); }
  redraw();
}
let raf = 0;
function tick() {
  enforceLoop();
  if (S.view && !S.loop) ensureVisible(playhead());        // 재생 중 화면 밖으로 나가면 따라간다
  showReadout(playhead()); drawMap(); drawStrip(); drawChart(); drawOverlay();
  raf = el.video.paused ? 0 : requestAnimationFrame(tick);
}
el.video.addEventListener("play", () => { if (!raf) raf = requestAnimationFrame(tick); });
el.video.addEventListener("seeked", () => { showReadout(playhead()); redraw(); });
el.video.addEventListener("timeupdate", () => { if (!raf) { showReadout(playhead()); redraw(); } });

function canvasX(canvas, e) {                              // 파형 위 마우스 위치 → 시간 (왼쪽 여백 STRIP_L 제외)
  const r = canvas.getBoundingClientRect();
  return Math.max(0, ((e.clientX - r.left - STRIP_L) / Math.max(1, r.width - STRIP_L)) * xMax());
}
let scrubbing = false;
el.strip.addEventListener("pointerdown", (e) => { if (!S.t.length) return; scrubbing = true; el.strip.setPointerCapture(e.pointerId); seekTo(canvasX(el.strip, e)); });
el.strip.addEventListener("pointermove", (e) => { if (scrubbing) seekTo(canvasX(el.strip, e)); });
el.strip.addEventListener("pointerup", () => { scrubbing = false; });
el.map.addEventListener("pointerdown", (e) => { if (!S.t.length) return; scrubbing = true; el.map.setPointerCapture(e.pointerId); seekTo(canvasX(el.map, e)); });
el.map.addEventListener("pointermove", (e) => { if (scrubbing) seekTo(canvasX(el.map, e)); });
el.map.addEventListener("pointerup", () => { scrubbing = false; });
// ── 그래프 확대 · 이동 ──
const CHART_L = 34, CHART_B = 22, CHART_T = 6;            // 그래프 여백 (왼쪽 눈금, 아래 눈금, 위)
const MIN_SPAN = 0.5;                                      // 가장 많이 확대했을 때 보이는 시간 (초)
function viewRange() { return S.view || [0, xMax()]; }
function chartTime(e) {                                    // 그래프 위 마우스 위치 → 시간
  const r = el.chart.getBoundingClientRect();
  const [v0, v1] = viewRange();
  return v0 + ((e.clientX - r.left - CHART_L) / Math.max(1, r.width - CHART_L)) * (v1 - v0);
}
function setView(x0, x1) {
  const full = xMax();
  let span = Math.max(MIN_SPAN, Math.min(full, x1 - x0));
  if (span >= full - 1e-6) { S.view = null; }
  else {
    x0 = Math.max(0, Math.min(full - span, x0));
    S.view = [x0, x0 + span];
  }
  updateZoomLabel();
  scheduleRedraw();
}
function zoomAt(center, factor) {
  const [v0, v1] = viewRange();
  const span = Math.max(MIN_SPAN, Math.min(xMax(), (v1 - v0) * factor));
  const f = (center - v0) / Math.max(1e-6, v1 - v0);    // 커서 아래 시간이 그대로 있게
  setView(center - f * span, center - f * span + span);
}
function ensureVisible(time) {                             // 확대 비율은 그대로, 화면 밖이면 그 시간을 가운데로
  if (!S.view) return;
  const [v0, v1] = S.view;
  if (time < v0 || time > v1) { const half = (v1 - v0) / 2; setView(time - half, time + half); }
}
function updateZoomLabel() {
  el.zoomRange.textContent = S.view ? `${fmt(S.view[0], 1)} ~ ${fmt(S.view[1], 1)} 보는 중` : "";
  el.zoomReset.disabled = !S.view;
}
const zoomCenter = () => { const [v0, v1] = viewRange(); const p = playhead(); return p >= v0 && p <= v1 ? p : (v0 + v1) / 2; };
el.zoomIn.addEventListener("click", () => zoomAt(zoomCenter(), 0.5));
el.zoomOut.addEventListener("click", () => zoomAt(zoomCenter(), 2));
el.zoomReset.addEventListener("click", () => setView(0, xMax()));
el.chart.addEventListener("wheel", (e) => {
  if (!S.t.length) return;
  e.preventDefault();
  zoomAt(chartTime(e), e.deltaY > 0 ? 1.25 : 0.8);
}, { passive: false });

// 끌면 좌우 이동, 짧게 누르면 그 시점으로 이동
let drag = null;
el.chart.addEventListener("pointerdown", (e) => {
  if (!S.t.length) return;
  drag = { x: e.clientX, view: viewRange(), moved: false };
  el.chart.setPointerCapture(e.pointerId);
});
el.chart.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (!drag.moved && Math.abs(dx) < 4) return;
  if (!S.view) return;                                     // 전체 보기에서는 옮길 곳이 없다
  drag.moved = true;
  el.chart.classList.add("panning");
  const [v0, v1] = drag.view;
  const dt = (-dx / Math.max(1, el.chart.clientWidth - CHART_L)) * (v1 - v0);
  setView(v0 + dt, v1 + dt);
});
el.chart.addEventListener("pointerup", (e) => {
  if (drag && !drag.moved) seekTo(chartTime(e));
  drag = null;
  el.chart.classList.remove("panning");
});

// ── 그리기 ──
let pending = false;
function scheduleRedraw() { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; redraw(); }); } }
function redraw() { drawMap(); drawStrip(); drawChart(); drawOverlay(); }
window.addEventListener("resize", scheduleRedraw);

function setup(canvas, size) {                             // size = {w, h}: 화면에 없는 캔버스(보고서 이미지)용
  const dpr = size ? 2 : window.devicePixelRatio || 1;
  const W = size ? size.w : canvas.clientWidth, H = size ? size.h : canvas.clientHeight;
  if (!W || !H) return null;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  return { ctx, W, H };
}

// 그리기 색: 화면은 어두운 테마, 보고서 이미지(opt.still)는 인쇄용 밝은 테마
const DARK = { fail: "#ff4d5e", warn: "#f5a524", ink: "#e6ebf0", muted: "#8b98a7", grid: "#232d39", lum: "#d5dee8", ext: "#5aa9ff",
  bg: null, failZone: "rgba(255, 77, 94, 0.045)", select: "rgba(230, 235, 240, 0.08)", idle: "#2b3643", activity: "rgba(213, 222, 232, 0.16)" };
const LIGHT = { fail: "#d7263d", warn: "#e39a0b", ink: "#17202a", muted: "#5f6b78", grid: "#eef1f4", lum: "#2f3e4f", ext: "#3b82c4",
  bg: "#ffffff", failZone: "#fdf2f4", select: "rgba(23, 32, 42, 0.08)", idle: "#d3d9e0", activity: "rgba(47, 62, 79, 0.12)" };
const STRIP_L = 34;                                          // 파형도 그래프와 같은 왼쪽 여백 — 두 시간축이 세로로 맞게

// 위험도 파형: 픽셀 열마다 그 시간 범위의 최고 위험도를 위아래 대칭 막대로 (높이 = √(위험도/3.4)).
// 빨강 = FAIL, 호박색 = 경고, 옅은 회색 = 깜빡임 활동(1초 전환 수). 점선 = FAIL 기준 0.5 높이.
// opt.still: 보고서용 — 재생 위치·선택·확대 범위 표시 없이, opt.warn으로 경고 표시 여부
function drawStrip(target = el.strip, opt = {}) {
  const c = setup(target, opt.size);
  if (!c) return;
  const { ctx, W, H } = c;
  const P = opt.still ? LIGHT : DARK;
  const X = xMax(), L = STRIP_L, pw = W - L, mid = H / 2, half = H / 2 - 4;
  const sx = (t) => L + (t / X) * pw;
  if (P.bg) { ctx.fillStyle = P.bg; ctx.fillRect(0, 0, W, H); }
  const amp = (r) => half * Math.sqrt(Math.min(r, CFG.risk_max) / CFG.risk_max);
  // 기준선(0.5)과 가운데 축
  ctx.strokeStyle = P.fail; ctx.globalAlpha = 0.45; ctx.setLineDash([3, 4]); ctx.lineWidth = 1;
  for (const y of [mid - amp(CFG.risk_fail), mid + amp(CFG.risk_fail)]) { ctx.beginPath(); ctx.moveTo(L, Math.round(y) + 0.5); ctx.lineTo(W, Math.round(y) + 0.5); ctx.stroke(); }
  ctx.setLineDash([]); ctx.globalAlpha = 1;
  ctx.fillStyle = P.idle; ctx.fillRect(L, Math.round(mid), pw, 1);
  ctx.fillStyle = P.muted; ctx.font = "11px " + getComputedStyle(document.body).fontFamily; ctx.textAlign = "right"; ctx.textBaseline = "middle";
  ctx.fillText("0.5", L - 6, mid - amp(CFG.risk_fail));

  const n = S.t.length;
  if (n) {
    const cols = Math.ceil(pw);
    const risk = new Float32Array(cols), act = new Float32Array(cols);
    for (let i = 0; i < n; i++) {
      const x0 = Math.floor((S.t[i] / X) * pw), x1 = Math.max(x0, Math.floor(((S.t[i] + S.dt) / X) * pw) - 1);
      const r = Math.max(S.lr[i], S.rr[i]), a = Math.max(S.lc[i] || 0, S.rc[i] || 0);
      for (let x = x0; x <= x1 && x < cols; x++) { if (r > risk[x]) risk[x] = r; if (a > act[x]) act[x] = a; }
    }
    const showWarn = opt.still ? opt.warn : el.showWarn.checked || S.phase !== "done";
    ctx.fillStyle = P.activity;                              // 깜빡임 활동: 1초 전환 14회 = 기준선 높이의 두 배까지
    for (let x = 0; x < cols; x++) if (act[x] > 0) { const h = amp(CFG.risk_fail) * Math.min(2, act[x] / CFG.fail_transitions); ctx.fillRect(L + x, mid - h, 1, h * 2); }
    for (let x = 0; x < cols; x++) {
      const r = risk[x];
      if (r <= 0 || (r < CFG.risk_fail && !showWarn)) continue;
      ctx.fillStyle = r >= CFG.risk_fail ? P.fail : P.warn;
      const h = Math.max(2, amp(r));
      ctx.fillRect(L + x, mid - h, 1, h * 2);
    }
  }
  if (opt.still) return;
  if (S.view) {                                            // 그래프가 확대해서 보고 있는 범위
    const a = sx(S.view[0]), b = sx(S.view[1]);
    ctx.fillStyle = "rgba(18, 24, 32, 0.6)";
    ctx.fillRect(L, 0, a - L, H); ctx.fillRect(b, 0, W - b, H);
    ctx.strokeStyle = "rgba(230, 235, 240, 0.5)"; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    ctx.strokeRect(a + 0.5, 0.5, Math.max(2, b - a - 1), H - 1); ctx.setLineDash([]);
  }
  const g = S.visible[S.current];
  if (g && S.phase === "done") {
    const a = sx(g.start), b = sx(g.end + S.dt);
    ctx.strokeStyle = P.ink; ctx.lineWidth = 1.5; ctx.strokeRect(a - 2, 1, Math.max(4, b - a + 4), H - 2);
  }
  if (n || el.video.duration) {
    const x = sx(playhead());
    ctx.fillStyle = P.ink; ctx.fillRect(Math.round(x) - 1, 0, 2, H);
    ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 6); ctx.fill();
  }
}

// ── 밝기 지도: 가로 = 시간, 세로 = 화면 위→아래, 밝기 = 그 순간 그 높이의 평균 밝기 ──
// 프레임마다 화면을 세로 한 줄로 압축해 이어 붙인 그림. 깜빡임은 밝고 어두운 줄무늬, 장면 전환은 경계선으로 보인다.
let mapCache = null;                                         // { n, canvas } — 프레임 수가 그대로면 다시 만들지 않는다
function b64bytes(b64) {
  const raw = atob(b64 || "");
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function concatBytes(a, b) { const all = new Uint8Array(a.length + b.length); all.set(a); all.set(b, a.length); return all; }
function appendBright(brightB64, flashB64, rows) {
  S.bright = concatBytes(S.bright, b64bytes(brightB64));
  S.flash = concatBytes(S.flash, b64bytes(flashB64));
  S.brightRows = rows;
}
// 회색 바탕 = 밝기(영상마다 2~98% 범위로 늘려서 밝은 영상도 구분되게, 최대 190으로 눌러 색 표시가 돋보이게)
// 색 = 그 높이에서 깜빡임 위험 픽셀이 있는 정도: 노랑 = 휘도, 청록 = 적색 (영상 위 '깜빡이는 영역'과 같은 색)
function mapImage() {
  const rows = S.brightRows, n = rows ? Math.floor(S.bright.length / rows) : 0;
  if (!n) return null;
  if (mapCache && mapCache.n === n) return mapCache;
  const hist = new Uint32Array(256);
  for (let i = 0; i < n * rows; i++) hist[S.bright[i]]++;
  const pick = (q) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= q * n * rows) return v; } return 255; };
  const lo = pick(0.02), hi = Math.max(lo + 8, pick(0.98));
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = 18 + 172 * Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
  const c = document.createElement("canvas");
  c.width = n; c.height = rows;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(n, rows);
  const hasFlash = S.flash.length >= n * rows * 2;
  for (let f = 0; f < n; f++) {
    for (let r = 0; r < rows; r++) {
      const g = lut[S.bright[f * rows + r]], o = (r * n + f) * 4;
      let R = g, G = g, B = g;
      if (hasFlash) {
        const fl = S.flash[f * rows * 2 + r] / 255, fr = S.flash[f * rows * 2 + rows + r] / 255;
        const al = Math.min(1, Math.sqrt(fl) * 1.4), ar = Math.min(1, Math.sqrt(fr) * 1.4);
        if (al > 0) { R += (255 - R) * al; G += (208 - G) * al; B += (40 - B) * al; }
        if (ar > 0) { R += (40 - R) * ar; G += (220 - G) * ar; B += (230 - B) * ar; }
      }
      img.data[o] = R; img.data[o + 1] = G; img.data[o + 2] = B; img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  mapCache = { n, canvas: c };
  return mapCache;
}
function drawMap(target = el.map, opt = {}) {
  const c = setup(target, opt.size);
  if (!c) return;
  const { ctx, W, H } = c;
  const P = opt.still ? LIGHT : DARK;
  const X = xMax(), L = STRIP_L, pw = W - L, top = 10, mh = H - top;
  const sx = (t) => L + (t / X) * pw;
  if (P.bg) { ctx.fillStyle = P.bg; ctx.fillRect(0, 0, W, H); }
  ctx.fillStyle = opt.still ? "#e3e8ed" : "#0b1016";
  ctx.fillRect(L, top, pw, mh);
  ctx.fillStyle = P.muted; ctx.font = "11px " + getComputedStyle(document.body).fontFamily; ctx.textAlign = "right";
  ctx.textBaseline = "top"; ctx.fillText("위", L - 6, top);
  ctx.textBaseline = "bottom"; ctx.fillText("아래", L - 6, H);
  const m = mapImage();
  if (m) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(m.canvas, 0, 0, m.n, m.canvas.height, L, top, Math.max(1, Math.min(pw, sx(m.n * (S.dt || 1 / 30)) - L)), mh);
  }
  // 문제 구간 표식: 위쪽 가장자리에 색 막대(지도 자체는 가리지 않는다), 선택한 구간은 전체 높이 괄호
  const segs = opt.still ? S.segments.filter((g) => g.kind === "FAIL" || opt.warn) : S.visible;
  for (const g of segs) {
    const a = sx(g.start), b = Math.max(a + 3, sx(g.end + S.dt));
    ctx.fillStyle = g.kind === "FAIL" ? P.fail : P.warn;
    ctx.fillRect(a, 0, b - a, top - 3);
  }
  if (opt.still) return;
  const g = S.visible[S.current];
  if (g && S.phase === "done") {
    const a = sx(g.start), b = Math.max(a + 3, sx(g.end + S.dt));
    ctx.strokeStyle = P.ink; ctx.lineWidth = 1.5; ctx.strokeRect(a - 2, 1, b - a + 4, H - 2);
  }
  if (S.t.length || el.video.duration) {
    const x = sx(playhead());
    ctx.fillStyle = P.ink; ctx.fillRect(Math.round(x) - 1, top, 2, mh);
  }
}

function tickStep(span, width) {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
  const want = span / Math.max(1, width / 90);
  return steps.find((s) => s >= want) || steps[steps.length - 1];
}

// 위험도 그래프: 세로축 위험도. 기준선(0.5) 위는 연한 빨강, 전환 수는 7회 = 0.5 높이
// opt.still: 보고서용 — 영상 전체 범위, 재생 위치·선택 표시 없음
function drawChart(target = el.chart, opt = {}) {
  const c = setup(target, opt.size);
  if (!c) return;
  const { ctx, W, H } = c;
  const L = CHART_L, B = CHART_B, T = CHART_T;
  const pw = W - L, ph = H - B - T;
  const range = opt.still ? [0, xMax()] : viewRange();
  const [X0, X1] = range;
  const ymax = CFG.ymax;                                     // GUI와 같은 0~3.5 고정 — 그래프 높이를 그대로 비교할 수 있게
  const px = (t) => L + ((t - X0) / (X1 - X0)) * pw;
  const py = (v) => T + ph - (Math.min(v, ymax) / ymax) * ph;

  const P = opt.still ? LIGHT : DARK;
  if (P.bg) { ctx.fillStyle = P.bg; ctx.fillRect(0, 0, W, H); }
  ctx.fillStyle = P.failZone; ctx.fillRect(L, T, pw, py(CFG.pass_line) - T);
  ctx.font = "12px " + getComputedStyle(document.body).fontFamily; ctx.textBaseline = "middle";

  // 세로축 눈금
  ctx.fillStyle = P.muted; ctx.textAlign = "right";
  const yt = [0, 0.5, 1, 2, 3];
  ctx.strokeStyle = P.grid; ctx.lineWidth = 1;
  for (const v of yt) {
    if (v > ymax) continue;
    const y = Math.round(py(v)) + 0.5;
    ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(W, y); ctx.stroke();
    ctx.fillText(v.toFixed(1), L - 6, y);
  }
  // 가로축 눈금
  const step = tickStep(X1 - X0, pw);
  ctx.textAlign = "center"; ctx.textBaseline = "top";
  for (let t = Math.ceil(X0 / step) * step; t <= X1 + 1e-9; t += step) {
    const x = Math.round(px(t)) + 0.5;
    ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke();
    ctx.fillText(fmt(t, step < 0.5 ? 2 : step < 1 ? 1 : 0), x, T + ph + 5);
  }
  // FAIL 기준선
  const yl = Math.round(py(CFG.pass_line)) + 0.5;
  ctx.strokeStyle = P.fail; ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(L, yl); ctx.lineTo(W, yl); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = P.fail; ctx.textAlign = "right"; ctx.textBaseline = "bottom";
  ctx.fillText(opt.en ? "Threshold 0.5" : "FAIL 기준 0.5", W - 6, yl - 3);

  ctx.save();                                               // 그래프 영역 밖(눈금 자리)으로 선이 나가지 않게
  ctx.beginPath(); ctx.rect(L, 0, pw, T + ph); ctx.clip();
  // 선택한 문제 구간
  const g = opt.still ? null : S.visible[S.current];
  if (g && S.phase === "done") {
    ctx.fillStyle = P.select;
    ctx.fillRect(px(g.start), T, Math.max(2, px(g.end + S.dt) - px(g.start)), ph);
  }

  const k = CFG.risk_fail / CFG.fail_transitions;
  const on = (s) => opt.still || !S.hidden.has(s);          // 보고서에는 선을 모두 그린다
  if (on("lc")) series(ctx, S.lc, (v) => v * k, P.lum, 1, null, px, py, 0.45, range);
  if (on("rc")) series(ctx, S.rc, (v) => v * k, P.fail, 1, null, px, py, 0.45, range);
  if (on("ext") && S.ext) series(ctx, S.ext, (v) => (v >= 0.8 ? v * CFG.bands[0] : 0), P.ext, 2, null, px, py, 1, range);
  if (on("lr")) series(ctx, S.lr, (v) => Math.min(v, CFG.risk_max), P.lum, 2.5, [1, 4], px, py, 1, range);
  if (on("rr")) series(ctx, S.rr, (v) => Math.min(v, CFG.risk_max), P.fail, 2.5, [1, 4], px, py, 1, range);

  if (!opt.still && (S.t.length || el.video.duration)) {
    const x = Math.round(px(playhead())) + 0.5;
    ctx.strokeStyle = P.ink; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke();
  }
  ctx.restore();
}

function series(ctx, values, f, color, width, dash, px, py, alpha, range) {
  const t = S.t, n = Math.min(values.length, t.length);
  if (n < 2) return;
  const [v0, v1] = range;                                  // 보이는 범위(+앞뒤 한 점)만 그린다
  const i0 = Math.max(0, indexAt(v0) - 1), i1 = Math.min(n - 1, Math.max(0, indexAt(v1)) + 1);
  ctx.save();
  ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineJoin = "round";
  ctx.setLineDash(dash || []); ctx.lineCap = dash ? "round" : "butt";
  ctx.beginPath(); ctx.moveTo(px(t[i0]), py(f(values[i0])));
  for (let i = i0 + 1; i <= i1; i++) ctx.lineTo(px(t[i]), py(f(values[i])));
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

// ── 보고서: 미리보기 → 인쇄(PDF로 저장) 또는 HTML 파일로 저장 ──
const rp = {
  box: $("report"), page: $("rp-page"), warn: $("rp-warn"), status: $("rp-status"),
  print: $("rp-print"), html: $("rp-html"), close: $("rp-close"),
  kindQa: $("rp-kind-qa"), kindEv: $("rp-kind-ev"), fields: $("rp-fields"), warnWrap: $("rp-warn-wrap"),
};
let rpKind = "qa";                                           // qa = 검수 보고서, ev = 적합성 증빙(영문)
function setReportKind(kind) {
  rpKind = kind;
  rp.kindQa.classList.toggle("on", kind === "qa"); rp.kindQa.setAttribute("aria-pressed", kind === "qa");
  rp.kindEv.classList.toggle("on", kind === "ev"); rp.kindEv.setAttribute("aria-pressed", kind === "ev");
  rp.fields.hidden = kind !== "ev";
  rp.warnWrap.hidden = kind === "ev";
  buildReport();
}
let rpToken = 0;
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

el.btnReport.addEventListener("click", () => { rp.warn.checked = el.showWarn.checked; rp.box.hidden = false; buildReport(); });
rp.close.addEventListener("click", () => { rp.box.hidden = true; rpToken++; });
rp.warn.addEventListener("change", buildReport);
rp.kindQa.addEventListener("click", () => setReportKind("qa"));
rp.kindEv.addEventListener("click", () => setReportKind("ev"));
let titleBeforePrint = "";
rp.print.addEventListener("click", () => {
  titleBeforePrint = document.title;                       // PDF 파일 이름은 문서 제목을 따른다
  document.title = rpKind === "ev" ? `${evDocId(S.result)}_${reportBase()}` : `${reportBase()}_깜빡임검사보고서`;
  document.body.classList.add("printing");
  window.print();
});
window.addEventListener("afterprint", () => { document.body.classList.remove("printing"); if (titleBeforePrint) document.title = titleBeforePrint; });
rp.html.addEventListener("click", saveReportHtml);

function reportImage(draw, w, h, opt) {
  const c = document.createElement("canvas");
  draw(c, { size: { w, h }, still: true, ...opt });
  return c.toDataURL("image/png");
}

async function buildReport() {
  const token = ++rpToken, r = S.result;
  if (!r) return;
  if (rpKind === "ev") { buildEvidence(); return; }
  const o = r.overview, d = Math.max(o.duration, 1e-6), withWarn = rp.warn.checked;
  const segs = S.segments.filter((g) => g.kind === "FAIL" || withWarn);
  const fails = S.segments.filter((g) => g.kind === "FAIL").length;
  const yn = (b) => (b ? "<b>있음</b>" : "없음");
  const metric = (label, value, note, over) => `<div><dt>${label}</dt><dd class="${over ? "over" : ""}">${value}<small>${note}</small></dd></div>`;
  const issue = (g, i) => `
    <section class="rp-issue ${g.kind === "FAIL" ? "fail" : ""}" data-i="${i}">
      <div class="rp-issue-head"><span class="n">#${i + 1}</span><span class="rp-tag">${g.kind === "FAIL" ? "FAIL" : "경고"}</span>
        <b>${fmt(g.start)} ~ ${fmt(g.end)}</b><span>${g.duration.toFixed(2)}초, ${g.channel === "red" ? "적색" : "휘도"} 깜빡임</span></div>
      <div class="rp-thumbs" hidden>${["시작", "최고 위험", "끝"].map((lab, k) => `<figure><img alt="${lab} 장면"><figcaption>${lab} ${fmt([g.start, g.peak, g.end][k])}</figcaption></figure>`).join("")}</div>
      <dl class="rp-nums">
        <div><dt>위험도</dt><dd class="${g.risk >= CFG.risk_fail ? "over" : ""}">${g.risk.toFixed(1)} <small>기준 0.5</small></dd></div>
        <div><dt>1초 깜빡임</dt><dd class="${g.transitions >= r.fail_transitions ? "over" : ""}">${(g.transitions / 2).toFixed(1)}회 <small>전환 ${g.transitions}회, 기준 3회 초과</small></dd></div>
        <div><dt>깜빡임 면적</dt><dd class="${g.area > o.area_threshold ? "over" : ""}">${pctText(g.area)} <small>기준 ${pctText(o.area_threshold)}</small></dd></div>
      </dl>
      <div class="rp-advice">
        <div><b>원인(추정): ${causeName(g)}</b>${esc((CAUSES[g.cause] || CAUSES.move)[1])}${causeClues(g) ? ` <small>근거: ${esc(causeClues(g))}</small>` : ""}</div>
        <div>${g.kind === "FAIL" ? `<b>통과하려면 (하나만 만족해도 돼요)</b><ul>${passSteps(g).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "<b>판정 영향 없음</b>경고 구간은 FAIL 기준 미만이에요."}</div>
      </div>
    </section>`;

  rp.page.innerHTML = `
    <h1>깜빡임 검사 보고서</h1>
    <dl class="rp-meta">
      <dt>영상</dt><dd>${esc(el.fileName.textContent)}</dd>
      ${S.srcUrl ? `<dt>주소</dt><dd>${esc(S.srcUrl)}</dd>` : ""}
      <dt>영상 정보</dt><dd>길이 ${fmt(o.duration, 0)}, ${r.fps.toFixed(2).replace(/\.?0+$/, "")}fps, ${r.frames}프레임</dd>
      <dt>검사 기준</dt><dd>WCAG 2.3.1 Three Flashes or Below Threshold</dd>
      <dt>분석 일시</dt><dd>${esc(new Date().toLocaleString("ko-KR"))}</dd>
    </dl>
    <div class="rp-verdict"><div class="rp-badge ${r.verdict === "PASS" ? "pass" : "fail"}">${r.verdict}</div><p>${esc(el.line.textContent)}</p></div>
    <dl class="rp-metrics">
      ${metric("FAIL 시간", secText(o.fail_sec), `영상의 ${pctText(o.fail_sec / d)}`, o.fail_sec > 0)}
      ${metric("최고 위험도", o.max_risk.toFixed(1), o.max_risk > 0 ? `${fmt(o.max_risk_at)}, 기준 0.5` : "기준 0.5", o.max_risk >= CFG.risk_fail)}
      ${metric("최대 1초 깜빡임", `${(o.max_transitions / 2).toFixed(1)}회`, `전환 ${o.max_transitions}회, 기준 3회 초과`, o.max_transitions >= r.fail_transitions)}
      ${metric("최대 깜빡임 면적", pctText(o.max_area), `기준 ${pctText(o.area_threshold)}`, o.max_area > o.area_threshold)}
    </dl>
    <p class="rp-flags">휘도 FAIL ${yn(r.luminance_fail)}, 적색 FAIL ${yn(r.red_fail)}, 지속 깜빡임 경고 ${yn(r.extended_warn)}.
      영상 시간 중 PASS ${pctText(Math.max(0, 1 - (o.fail_sec + o.warn_sec) / d))}, 경고 ${pctText(o.warn_sec / d)}, FAIL ${pctText(o.fail_sec / d)}.</p>

    <h2>위험도 타임라인</h2>
    <figure class="rp-fig"><img alt="밝기 지도" src="${reportImage(drawMap, 1000, 150, { warn: withWarn })}">
      <figcaption>깜빡임 지도: 가로는 시간, 세로는 화면 위에서 아래예요. 회색은 그 높이의 평균 밝기(장면 전환은 세로 경계선으로 보여요), 노랑은 휘도 깜빡임, 청록은 적색 깜빡임이 일어난 위치예요. 위쪽 색 막대가 문제 구간이에요.</figcaption></figure>
    <figure class="rp-fig"><img alt="위험도 띠" src="${reportImage(drawStrip, 1000, 90, { warn: withWarn })}">
      <figcaption>영상 전체의 위험도 파형. 막대가 클수록 위험하고, 빨강은 FAIL, 호박색은 경고${withWarn ? "" : "(이 보고서에서는 숨김)"}, 옅은 회색은 깜빡임 활동이에요. 점선이 FAIL 기준 0.5 높이예요.</figcaption></figure>
    <figure class="rp-fig"><img alt="위험도 그래프" src="${reportImage(drawChart, 1000, 280)}">
      <figcaption>점선은 위험도(진한 회색 휘도, 빨강 적색), 실선은 1초 전환 수(7회가 위험도 0.5 높이), 파란 선은 지속 깜빡임.
        빨간 점선이 FAIL 기준 0.5예요. 세로축 0~3.5.</figcaption></figure>

    <h2>문제 구간 ${segs.length}개${withWarn ? ` (FAIL ${fails}개, 경고 ${segs.length - fails}개)` : ""}</h2>
    ${segs.length ? segs.map(issue).join("") : `<p class="rp-empty">${fails || !S.segments.length ? "문제 구간이 없어요." : "FAIL 구간이 없어요. 경고 구간은 이 보고서에서 숨겼어요."}</p>`}

    <h2>판정 기준</h2>
    <ul class="rp-notes">
      <li>영상의 어느 프레임이든 위험도가 0.5 이상이면 FAIL이에요. 0.1~0.4는 경고로, 판정에는 영향이 없어요.</li>
      <li>위험도는 깜빡임 세기와 깜빡이는 면적을 합친 점수예요(0.0~3.4).</li>
      <li>1초 깜빡임: 밝기가 오르내리는 전환 2회가 깜빡임 1회예요. 1초에 3회 초과(전환 7회 이상)면 위험해요.</li>
      <li>깜빡임 면적: 시야 중심 10° 범위(화면 가로·세로의 1/3) 안에서 깜빡이는 부분의 비율이에요. 25%를 넘으면 위험해요.</li>
      <li>휘도 깜빡임은 밝기 변화, 적색 깜빡임은 채도 높은 빨강으로 바뀌거나 벗어나는 변화예요.</li>
    </ul>
    <p class="rp-foot">WCAG Flash Analyzer로 만든 보고서예요.</p>`;

  // 구간별 장면 캡처 (재생할 수 있는 영상일 때만)
  rp.print.disabled = rp.html.disabled = true;
  rp.status.textContent = "";
  if (canThumb()) {
    const cards = rp.page.querySelectorAll(".rp-issue");
    for (let i = 0; i < segs.length; i++) {
      rp.status.textContent = `장면 캡처 중 ${i + 1} / ${segs.length}`;
      let shots = null;
      try { shots = await getThumbs(segs[i], () => token !== rpToken); } catch { shots = null; }
      if (token !== rpToken) return;
      if (!shots) continue;
      const box = cards[i].querySelector(".rp-thumbs");
      box.querySelectorAll("img").forEach((img, k) => { img.src = shots[k]; });
      box.hidden = false;
    }
  } else if (segs.length) {
    rp.status.textContent = "이 영상은 브라우저에서 재생할 수 없어 장면 캡처를 넣지 못했어요.";
  }
  if (token !== rpToken) return;
  if (rp.status.textContent.startsWith("장면 캡처")) rp.status.textContent = "";
  rp.print.disabled = rp.html.disabled = false;
}

function reportBase() {
  return (el.fileName.textContent || "video").replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80);
}

async function saveReportHtml() {
  let css = "";
  try { css = await (await fetch("report.css")).text(); } catch { css = ""; }
  const base = reportBase(), ev = rpKind === "ev";
  const doc = `<!doctype html>
<html lang="${ev ? "en" : "ko"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(ev ? `${evDocId(S.result)} ${base}` : `${base} 깜빡임 검사 보고서`)}</title>
<style>${css}
body { margin: 0; padding: 24px 12px; background: #d9dee4; }
@media print { body { padding: 0; background: #fff; } .rp-page { width: auto; padding: 0; box-shadow: none; } }</style>
</head><body>${rp.page.outerHTML}</body></html>`;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([doc], { type: "text/html" }));
  a.download = ev ? `${evDocId(S.result)}_${base}.html` : `${base}_깜빡임검사보고서.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ── 적합성 증빙 문서 (영문): 제출·보관용. 검사한 파일을 SHA-256으로 특정하고, 기준·방법·결과·서명란을 담는다 ──
const EV_FIELDS = ["tester", "org", "product", "notes"];
const evInput = (k) => $(`ev-${k}`);
try {
  const saved = JSON.parse(localStorage.getItem("wfa-evidence") || "{}");
  EV_FIELDS.forEach((k) => { if (saved[k] && k !== "product" && k !== "notes") evInput(k).value = saved[k]; });
} catch { /* 저장소를 못 쓰면 매번 입력 */ }
let evTimer = 0;
EV_FIELDS.forEach((k) => evInput(k).addEventListener("input", () => {
  try { localStorage.setItem("wfa-evidence", JSON.stringify({ tester: evInput("tester").value, org: evInput("org").value })); } catch { /* 무시 */ }
  clearTimeout(evTimer);
  evTimer = setTimeout(buildReport, 300);
}));

const tc = (sec) => {                                          // 00:01:07.033
  sec = Math.max(0, sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec - h * 3600 - m * 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${s.toFixed(3).padStart(6, "0")}`;
};
const bytesText = (n) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)} GB` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
function evDocId(r) {
  const d = (r.analyzed_at || "").slice(0, 10).replace(/-/g, "");
  return `WFA-${d}-${(r.file?.sha256 || "").slice(0, 8).toUpperCase()}`;
}

function buildEvidence() {
  const r = S.result, o = r.overview, f = r.file || {}, fps = r.fps;
  const fails = S.segments.filter((g) => g.kind === "FAIL");
  const pass = r.verdict === "PASS";
  const v = (k) => esc(evInput(k).value.trim());
  const yes = (bad) => (bad ? `<span class="bad">Fail</span>` : `<span class="good">Pass</span>`);
  const fr = (t) => Math.round(t * fps);
  const when = r.analyzed_at ? new Date(r.analyzed_at) : new Date();
  const whenText = `${when.toLocaleString("en-GB", { dateStyle: "long", timeStyle: "medium" })} (${r.analyzed_at ? r.analyzed_at.slice(19) || "local" : "local"})`;
  const rows = fails.map((g, i) => `<tr><td>${i + 1}</td><td>${tc(g.start)}</td><td>${tc(g.end)}</td><td>${fr(g.start)}–${fr(g.end)}</td>
      <td>${g.channel === "red" ? "Red flash" : "General flash"}</td><td>${(g.transitions / 2).toFixed(1)}</td><td>${pctText(g.area)}</td><td>${g.risk.toFixed(1)}</td></tr>`).join("");

  rp.page.innerHTML = `<div class="ev">
    <div class="ev-top">
      <div><h1>Photosensitive Seizure Safety Test Report</h1>
        <div class="ev-sub">Evidence of conformance with WCAG Success Criterion 2.3.1 Three Flashes or Below Threshold (Level A)</div></div>
      <div class="ev-id">Document ID<b>${esc(evDocId(r))}</b>Issued ${esc(new Date().toISOString().slice(0, 10))}</div>
    </div>

    <div class="ev-stmt"><div class="rp-badge ${pass ? "pass" : "fail"}">${pass ? "CONFORMS" : "DOES NOT CONFORM"}</div>
      <p>${pass
        ? "Based on automated frame-by-frame analysis, the content identified in Section 1 conforms to WCAG 2.0, 2.1 and 2.2 Success Criterion 2.3.1. No part of the content flashes more than three times in any one-second period above the general flash or red flash thresholds."
        : `Based on automated frame-by-frame analysis, the content identified in Section 1 does not conform to WCAG 2.0, 2.1 and 2.2 Success Criterion 2.3.1. ${fails.length} segment${fails.length > 1 ? "s" : ""} exceed${fails.length > 1 ? "" : "s"} the flash thresholds (see Section 4).`}</p></div>

    <h2>1. Content tested</h2>
    <table>
      <tr><th>File name</th><td>${esc(el.fileName.textContent)}</td></tr>
      ${S.srcUrl ? `<tr><th>Source URL</th><td>${esc(S.srcUrl)}</td></tr>` : ""}
      ${v("product") ? `<tr><th>Product / page</th><td>${v("product")}</td></tr>` : ""}
      <tr><th>SHA-256 checksum</th><td class="mono">${esc(f.sha256 || "—")}</td></tr>
      <tr><th>File size</th><td>${f.size ? `${bytesText(f.size)} (${f.size.toLocaleString("en-US")} bytes)` : "—"}</td></tr>
      <tr><th>Format</th><td>${esc([f.container, f.codec].filter(Boolean).join(", ") || "—")}</td></tr>
      <tr><th>Resolution</th><td>${f.width ? `${f.width} × ${f.height} px` : "—"}</td></tr>
      <tr><th>Duration / frame rate</th><td>${tc(o.duration)} / ${fps.toFixed(3).replace(/\.?0+$/, "")} fps (${r.frames.toLocaleString("en-US")} frames)</td></tr>
    </table>

    <h2>2. Test criteria</h2>
    <ul>
      <li><b>Requirement</b> (WCAG 2.3.1): content does not contain anything that flashes more than three times in any one-second period, or the flash is below the general flash and red flash thresholds.</li>
      <li><b>General flash</b>: a pair of opposing changes in relative luminance of 10% or more of the maximum, where the darker state is below 0.80 relative luminance.</li>
      <li><b>Red flash</b>: any pair of opposing transitions involving a saturated red.</li>
      <li><b>Area</b>: a flash is below threshold if its combined area is no more than 25% of any 10° visual field (about one-third of the screen width and height at typical viewing distance).</li>
      <li>References: W3C Web Content Accessibility Guidelines 2.2, SC 2.3.1; ITU-R BT.1702.</li>
    </ul>

    <h2>3. Test method</h2>
    <ul>
      <li>Every frame was decoded at the native frame rate; no frames were skipped (${r.frames.toLocaleString("en-US")} of ${r.frames.toLocaleString("en-US")} frames analysed).</li>
      <li>Luminance and saturated-red transitions were tracked per pixel, and flashes were counted in a sliding ${r.settings?.window_seconds ?? 1}-second window.</li>
      <li>Flashing area was evaluated in a sliding window of one-third of the frame width and height, against a ${pctText(r.settings?.area_threshold ?? o.area_threshold)} area threshold.</li>
      <li>A risk index combining flash rate and flashing area was computed for each frame. A frame with an index of 0.5 or higher exceeds the threshold.</li>
    </ul>

    <h2>4. Results</h2>
    <table class="ev-grid">
      <tr><th>Check</th><th>Result</th><th>Measured maximum</th></tr>
      <tr><td>General flash threshold</td><td>${yes(r.luminance_fail)}</td><td rowspan="2">${(o.max_transitions / 2).toFixed(1)} flashes in 1 s; flashing area ${pctText(o.max_area)} of a 10° field; risk index ${o.max_risk.toFixed(1)}${o.max_risk > 0 ? ` at ${tc(o.max_risk_at)}` : ""}</td></tr>
      <tr><td>Red flash threshold</td><td>${yes(r.red_fail)}</td></tr>
      <tr><td>Time above threshold</td><td>${o.fail_sec > 0 ? `<span class="bad">${o.fail_sec.toFixed(2)} s</span>` : `<span class="good">0 s</span>`}</td><td>${pctText(o.fail_sec / Math.max(o.duration, 1e-6))} of the content duration</td></tr>
      <tr><td>Prolonged flashing (informative)</td><td>${r.extended_warn ? "Warning" : "None"}</td><td>Not part of SC 2.3.1</td></tr>
    </table>
    ${fails.length ? `
    <p style="margin-top:10px"><b>Segments exceeding the threshold</b> (frame numbers start at 0)</p>
    <table class="ev-grid">
      <tr><th>#</th><th>Start</th><th>End</th><th>Frames</th><th>Type</th><th>Flashes / 1 s</th><th>Area</th><th>Risk</th></tr>
      ${rows}
    </table>` : ""}
    <figure class="rp-fig"><img alt="Risk over time" src="${reportImage(drawChart, 1000, 240, { en: true })}">
      <figcaption>Risk index over time (dotted: luminance and red; solid: transitions per second, scaled so that 7 transitions = 0.5). Dashed red line: threshold 0.5.</figcaption></figure>

    <h2>5. Test environment</h2>
    <table>
      <tr><th>Tool</th><td>WCAG Flash Analyzer ${esc(r.version || "")}</td></tr>
      <tr><th>Analysis date</th><td>${esc(whenText)}</td></tr>
      <tr><th>Settings</th><td>Full frame rate, full frame area, ${r.settings?.window_seconds ?? 1} s window, ${pctText(r.settings?.area_threshold ?? o.area_threshold)} area threshold</td></tr>
      ${v("notes") ? `<tr><th>Notes</th><td>${v("notes")}</td></tr>` : ""}
    </table>

    <h2>6. Sign-off</h2>
    <div class="ev-sign">
      <div><span>${v("tester")}</span><small>Tested by (name)</small></div>
      <div><span>${v("org")}</span><small>Organization</small></div>
      <div><span></span><small>Signature</small></div>
      <div><span>${esc(new Date().toISOString().slice(0, 10))}</span><small>Date</small></div>
    </div>

    <p class="ev-disc">This document records the result of an automated analysis of the file identified by the SHA-256 checksum in Section 1.
      The result applies to that file only; any re-encoding, editing or change in playback size produces a different file that must be tested again.
      This document is not a legal certification.</p>
  </div>`;
  rp.print.disabled = rp.html.disabled = false;
  rp.status.textContent = f.sha256 ? "" : "이 결과에는 파일 정보가 없어요. 영상을 다시 분석해 주세요.";
}

setPhase("empty");
