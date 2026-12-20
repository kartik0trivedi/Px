# Px — Free Offline Passport Photo Maker & Print Sheet Generator

[![License: MIT](https://img.shields.io/github/license/kartik0trivedi/Px?style=flat)](./LICENSE)
[![CodeQL](https://github.com/kartik0trivedi/Px/actions/workflows/codeql.yml/badge.svg)](https://github.com/kartik0trivedi/Px/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/kartik0trivedi/Px/badge)](https://scorecard.dev/viewer/?uri=github.com/kartik0trivedi/Px)
![Privacy: 100% Offline | No Uploads](<https://img.shields.io/badge/Privacy-100%25%20Offline%20%7C%20No%20Uploads-2ea44f?style=flat>)
![Telemetry: None](https://img.shields.io/badge/Telemetry-None-2ea44f?style=flat)
![Dependencies: Zero](https://img.shields.io/badge/Dependencies-Zero-4c8dff?style=flat)
![Python 3.8+](https://img.shields.io/badge/Python-3.8%2B-3776ab?style=flat&logo=python&logoColor=white)
![OS: macOS | Windows | Linux](<https://img.shields.io/badge/OS-macOS%20%7C%20Windows%20%7C%20Linux-555?style=flat>)

A free, open-source, zero-dependency **local passport, visa, OCI, PAN, and ID photo maker** with built-in color correction, a persistent Photo Tray, and a **4×6/A4/US Letter printable photo sheet generator with cut marks**.

- **100% Private, Free & Offline:** Runs locally on `127.0.0.1` with no cloud uploads, no watermarks, and no download paywalls.
- **Zero Installs:** Uses only Python's standard library + HTML5 Canvas (no `pip install`, no `npm install`, no ImageMagick/Typst required).
- **Single Digital Photos (Online Portals):** Save or download a standalone `JPEG`, `PNG`, or `WebP` at exact physical/pixel dimensions (`51×51 mm`, `35×45 mm`, `35×35 mm`, `25×35 mm`, or custom) with embedded DPI and a live `KB` file-size estimate for strict upload caps (OCI `< 200 KB`, PAN `< 50 KB`, VFS Global / Indian e-Visa).
- **Multi-Photo Print Sheets (Optional):** Arrange one or multiple photo sizes onto `4×6 in`, `5×7 in`, `A4`, or `US Letter` sheets with exterior cut marks—export as `300`/`600 DPI` JPEG/PNG (ready for cheap ~\$0.20–\$0.40 prints at CVS, Walgreens, Walmart, or home printers) or as a vector-cut-mark PDF.

---

## Quick Start

```bash
git clone https://github.com/kartik0trivedi/Px.git
cd Px
python server.py
```

Your default browser opens automatically to **Px Studio**.
*(Use `python3 server.py --no-open` to start the server without opening a browser tab, or `--port 9000` to pick a custom port.)*

---

## How to Use

1. **Open a photo:** Drag & drop any JPG, PNG, WebP, or iPhone HEIC photo onto the canvas, click **Choose Photo**, or click **Try Example Photo** to explore with the built-in sample portrait.
2. **Edit & Frame (`1. Edit Photo`):**
   - Pick a preset (**51 × 51 mm** India Visa / OCI / US, **35 × 45 mm** India Passport / Exams, **35 × 35 mm** Form, **25 × 35 mm** PAN, **20 × 25 mm** Stamp, **50 × 70 mm** Canada) or enter custom `mm` / `cm` / `in` / `px` dimensions.
   - Drag to reposition, scroll to zoom, straighten/rotate, and align using the toggleable Passport Head & Eye guide.
   - Fine-tune lighting & color with live RGB histogram, Auto Enhance / Auto WB / Auto Levels, Exposure, Highlights/Shadows, Temperature/Tint, Skin-Safe Vibrance, Sharpness, and more. Hold **Space** to compare against the original.
   - Click **Save Photo** (saves a single photo to `exports/` with embedded DPI metadata) or **Download** if you only need a single digital photo—or click **`+ Save to Tray`** to queue the cutout for a multi-photo print sheet.
3. **Compose & Print Sheet *(Optional — `2. Print Sheet`)*:**
   - Pick any paper size (`4 × 6 in`, `5 × 7 in`, `A4`, `US Letter`, `A5`, `A6`, or custom).
   - Use **`− / +`** or **Fill** on any cutout in the bottom **Photo Tray** to mix multiple sizes or people on one sheet.
   - Choose a packing algorithm (**Guillotine — Straight Cuts**, **Best-Fit Shelf**, or **MaxRects**) and toggle exterior corner cut marks.
   - Export as **300 / 600 DPI JPEG / PNG** (for photo kiosks) or **Vector PDF** (print at **100% / Actual Size**).

---

## Folder Structure

```text
Px/
├── server.py            # Local Python stdlib web server
├── README.md
├── .gitignore           # Keeps personal photos, exports, and tray out of git
├── static/              # Web UI (index.html, styles.css, app.js, example_photo.jpg)
├── photos/              # (Optional) drop source photos here to see them in the header picker
└── exports/             # All saved single photos and print sheets are written here
```

> **Note on iPhone HEIC photos:** On macOS, HEIC photos convert automatically using Apple's built-in `sips`. On Windows/Linux, JPG/PNG/WebP work out of the box, and HEIC works if ImageMagick (`magick`) or `libheif` (`heif-convert`) is installed.

---

## Don't Have Python or Git?

### Getting the App Without Git
You don't need Git to use Px:
1. Open [github.com/kartik0trivedi/Px](https://github.com/kartik0trivedi/Px) and click **Code → Download ZIP**.
2. Unzip the folder, open Terminal (macOS/Linux) or Command Prompt / PowerShell (Windows) inside the unzipped folder, and run `python3 server.py` (or `python server.py` on Windows).

If you do want **Git**, download it from [git-scm.com/downloads](https://git-scm.com/downloads).

### Installing Python (3.8 or newer)
Check if Python is already installed by running `python3 --version` (macOS/Linux) or `python --version` (Windows):
- **macOS:** Download the installer from [python.org/downloads](https://www.python.org/downloads/) (or run `brew install python` if you use Homebrew).
- **Windows:** Download from [python.org/downloads](https://www.python.org/downloads/) — during installation, check **"Add python.exe to PATH"**. Then start the app with `python server.py` (or `py server.py`).
- **Linux (Ubuntu/Debian):** Usually pre-installed; if not, run `sudo apt install python3` (or `sudo dnf install python3` on Fedora).

