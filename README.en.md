# WCAG Flash Analyzer

**English** | [한국어](README.md)

A desktop tool that checks videos for **photosensitive seizure risk**. Following the web accessibility criterion [WCAG 2.3.1 Three Flashes or Below Threshold](https://www.w3.org/WAI/WCAG21/Understanding/three-flashes-or-below-threshold.html), it analyzes a video frame by frame for hazardous flashing and gives a **FAIL / PASS** verdict.

## Features

- **Video analysis**: analyze local video files (mp4, avi, …). You can also drag a file onto the window.
- **YouTube URL analysis**: paste a URL; the video is downloaded and analyzed right away (yt-dlp).
- **Live chart**: risk and transition curves fill in from the left while the analysis runs.
- **Verdict**: FAIL (red) if there is at least one hazardous segment, otherwise PASS (green).
- **Segment list**: FAIL and warning segments, with counts and numbers.
  - Clicking a segment jumps to its highest-risk frame and highlights it on the chart with a yellow band.
- **Show/hide warning segments**: when off, only FAIL segments are listed and sub-threshold risk is hidden on the chart.
- **Frame preview**: click the chart to see the frame at that time. Turn on "위반 영역 표시" (show violation areas) to paint flashing regions (yellow = luminance, cyan = red).
- **Full view**: reset a zoomed chart to the whole video.
- **Export**: save the chart as PNG, or the chart plus verdict details as PDF.

## Criteria

Based on the public standards WCAG 2.3.1 and ITU-R BT.1702-3.

| Item | Description |
|---|---|
| Luminance flash | A large rise and fall in brightness, counted only when the darker state is dark enough |
| Red flash | A transition to or from a highly saturated red |
| Frequency | More than 3 flashes within 1 second (7 or more brightness transitions) |
| Area | Flashing area inside the central 10° of the visual field (a window 1/3 of the screen width and height) |
| Risk | A score combining flash intensity and area (0.0–3.4). **0.5 or higher is FAIL** |
| Sustained flashing | Shown when warning-level flashing persists for more than 4 of the last 5 seconds (does not affect the verdict) |

WCAG 2.3.1 covers flashing only, so striped patterns are not evaluated.

## Reading the chart

| Line | Meaning |
|---|---|
| White dotted **휘도 위험도** (luminance risk) | Risk of luminance flashing |
| Red dotted **적색 위험도** (red risk) | Risk of red flashing |
| White solid **휘도 전환 수** (luminance transitions) | Brightness transitions in the last second |
| Dark red solid **적색 전환 수** (red transitions) | Red transitions in the last second |
| Blue **지속 깜빡임** (sustained flashing) | Where the sustained-flashing warning applies |

The background has four bands, bottom to top: **PASS → 주의 (caution) → 경계 (borderline) → FAIL**. A dotted line above the **black threshold line** has risk 0.5 or more, which is a FAIL. Transition curves are scaled so that the FAIL count of 7 transitions sits at the height of risk 0.5 (just above the black line).

## How it works

1. **Decoding**: video is decoded with PyAV, and the YUV → RGB conversion is done in integer arithmetic by this program. It follows the color matrix (BT.709/BT.601) and range stored in the video, and gives identical results on macOS and Windows.
2. **Downscaling and luminance**: frames are reduced to a working resolution, and pixel values are converted to luminance (cd/m²) and a red index.
3. **Transition detection**: block-level brightness histograms separate motion from real brightness changes; only large changes that alternate in direction count as transitions.
4. **Risk pixels**: pixels with many transitions in the last second and a dark moment within it.
5. **Risk score**: computed from the 9-frame change intensity of risk pixels and the area measured by sliding the 10° window over the whole frame.
6. **Verdict**: FAIL if any frame has risk 0.5 or higher.

## Install and run

Requires Python 3.11 or later.

```bash
python -m venv venv
source venv/bin/activate          # Windows: .\venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

**GUI**

```bash
python gui.py                     # then choose a file / drag and drop / YouTube URL
python gui.py "video.mp4"         # start analyzing immediately
```

**Command line (CLI)**

```bash
python engine.py --video "video.mp4"             # summary + chart window
python engine.py --video "video.mp4" --no_show   # summary only
```

| Option | Default | Description |
|---|---|---|
| `--video` | (required) | Path to the video |
| `--no_show` | off | Print the summary without opening a chart window |
| `--downsample N` | 1 | Analyze every N-th frame (faster, but may miss fast flashing) |
| `--max_frames N` | 0 | Analyze only the first N frames (0 = all) |
| `--area_threshold` | 0.25 | Area threshold (25% of the window) |
| `--window` | 1.0 | Time window for counting transitions (seconds) |

## Building the Windows exe

Builds a single executable with [Nuitka](https://nuitka.net/). Run it with the virtual environment activated.

```powershell
python -m nuitka --standalone --onefile --enable-plugin=pyqt5 --include-module=cv2 --include-package=av --include-module=numpy --include-module=pyqtgraph --include-module=engine --include-module=worker --noinclude-custom-mode=yt_dlp:bytecode --windows-console-mode=disable --output-filename=WCAG_Flash_Analyzer_v_X_Y_Z.exe gui.py
```

- Replace `X_Y_Z` with the version (e.g. `0_4_3`).
- Nuitka **4.3.5 or later** is required; 4.1.3 failed while building PyAV on Python 3.14.
- `yt_dlp` must be included as bytecode; compiling it to C makes the build extremely slow or run out of memory.

## Project layout

| File | Role |
|---|---|
| `gui.py` | UI (PyQt5 + pyqtgraph): chart, segment list, preview, export |
| `worker.py` | Bridge between GUI and engine: runs the analysis on a separate thread and relays progress and results |
| `engine.py` | Decoding, flash computation, verdict, CLI |
| `build.sh` | Build script |
| `requirements.txt` | Dependencies (runtime / build) |

## Known limitations

- **Display size**: a video is analyzed at its file resolution, as if it filled the screen. Videos shown small on a web page (such as vertical mobile videos) may be rated as riskier than they appear in practice.
- **Downsample**: values above 1 may miss fast flashing.
- **macOS build**: not supported yet. On macOS, run `python gui.py`.
