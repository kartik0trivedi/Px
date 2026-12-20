#!/usr/bin/env python3
"""
Local web server for Px Studio — Passport & Print Sheet Studio.
Uses only Python standard library — zero external dependencies.
"""

import argparse
import base64
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import uuid
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT_DIR = Path(__file__).resolve().parent
STATIC_DIR = ROOT_DIR / "static"
PHOTOS_DIR = ROOT_DIR / "photos"
EXPORTS_DIR = ROOT_DIR / "exports"
TRAY_DIR = ROOT_DIR / ".tray"
TRAY_MANIFEST = TRAY_DIR / "manifest.json"

APP_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/robots.txt": ("robots.txt", "text/plain; charset=utf-8"),
}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".avif", ".heic", ".heif"}
HEIF_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1"}
_CONVERT_CACHE = {}


def is_heif_bytes(data: bytes) -> bool:
    return len(data) >= 12 and data[4:8] == b"ftyp" and data[8:12] in HEIF_BRANDS


def convert_to_jpeg(raw_bytes: bytes, suffix: str = ".heic") -> bytes:
    """Convert HEIC/HEIF to JPEG using macOS sips, ImageMagick, or heif-convert."""
    with tempfile.TemporaryDirectory() as tmpdir:
        in_path = Path(tmpdir) / f"input{suffix or '.heic'}"
        out_path = Path(tmpdir) / "output.jpg"
        in_path.write_bytes(raw_bytes)

        if shutil.which("sips"):
            subprocess.run(
                ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "96", str(in_path), "--out", str(out_path)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            return out_path.read_bytes()

        if shutil.which("magick"):
            subprocess.run(
                ["magick", str(in_path), "-quality", "96", str(out_path)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            return out_path.read_bytes()

        if shutil.which("heif-convert"):
            subprocess.run(
                ["heif-convert", "-q", "96", str(in_path), str(out_path)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            return out_path.read_bytes()

        raise RuntimeError(
            "HEIC conversion requires macOS (built-in sips), ImageMagick (magick), or libheif (heif-convert). "
            "Please convert the photo to JPG/PNG first."
        )


def sanitize_filename(name: str) -> str:
    """Keep filename safe and strictly within its target directory."""
    base = Path(name).name.strip()
    base = re.sub(r"[^A-Za-z0-9._\- ()]", "_", base)
    if not base or base in {".", ".."}:
        base = "passport_photo.jpg"
    return base


def load_tray_manifest():
    if not TRAY_MANIFEST.is_file():
        return []
    try:
        items = json.loads(TRAY_MANIFEST.read_text(encoding="utf-8"))
        return [it for it in items if (TRAY_DIR / Path(it.get("filename", "")).name).is_file()]
    except Exception:
        return []


def save_tray_manifest(items):
    TRAY_DIR.mkdir(exist_ok=True)
    TRAY_MANIFEST.write_text(json.dumps(items, indent=2), encoding="utf-8")


def list_images_in(directory: Path, url_prefix: str):
    if not directory.is_dir():
        return []
    images = []
    for entry in sorted(directory.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
        if entry.is_file() and entry.suffix.lower() in IMAGE_EXTENSIONS:
            stat = entry.stat()
            images.append({
                "name": entry.name,
                "size": stat.st_size,
                "mtime": stat.st_mtime,
                "url": f"{url_prefix}/{entry.name}",
            })
    return images


class PhotoStudioHandler(BaseHTTPRequestHandler):
    server_version = "PxStudio/2.0"

    def log_message(self, format, *args):
        sys.stdout.write(f"[studio] {self.address_string()} - {format % args}\n")
        sys.stdout.flush()

    def _send_json(self, payload, status=HTTPStatus.OK):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, data: bytes, content_type: str, status=HTTPStatus.OK, cache="no-cache"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(data)

    def _serve_image_from(self, base_dir: Path, rel_name: str):
        safe_name = Path(unquote(rel_name)).name
        target = (base_dir / safe_name).resolve()
        if (
            target.parent != base_dir.resolve()
            or not target.is_file()
            or target.suffix.lower() not in IMAGE_EXTENSIONS
        ):
            self.send_error(HTTPStatus.NOT_FOUND, "Image not found")
            return
        raw = target.read_bytes()
        if target.suffix.lower() in {".heic", ".heif"} or is_heif_bytes(raw):
            cache_key = (str(target), target.stat().st_mtime)
            jpg_bytes = _CONVERT_CACHE.get(cache_key)
            if jpg_bytes is None:
                try:
                    jpg_bytes = convert_to_jpeg(raw, target.suffix.lower())
                    _CONVERT_CACHE[cache_key] = jpg_bytes
                except Exception as exc:
                    self.send_error(HTTPStatus.UNPROCESSABLE_ENTITY, str(exc))
                    return
            self._send_bytes(jpg_bytes, "image/jpeg", cache="no-cache")
            return
        mime, _ = mimetypes.guess_type(str(target))
        self._send_bytes(raw, mime or "application/octet-stream", cache="no-cache")

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path in APP_FILES:
            filename, content_type = APP_FILES[path]
            file_path = STATIC_DIR / filename
            if not file_path.is_file():
                self.send_error(HTTPStatus.NOT_FOUND, "App file not found")
                return
            self._send_bytes(file_path.read_bytes(), content_type)
            return

        if path == "/favicon.ico":
            self.send_response(HTTPStatus.NO_CONTENT)
            self.end_headers()
            return

        if path.startswith("/static/"):
            safe_name = Path(unquote(path[len("/static/"):])).name
            target = (STATIC_DIR / safe_name).resolve()
            if target.parent != STATIC_DIR.resolve() or not target.is_file():
                self.send_error(HTTPStatus.NOT_FOUND, "Static asset not found")
                return
            mime, _ = mimetypes.guess_type(str(target))
            self._send_bytes(target.read_bytes(), mime or "application/octet-stream", cache="no-cache")
            return

        if path == "/api/files":
            self._send_json({
                "photos": list_images_in(PHOTOS_DIR, "/photos"),
                "exports": list_images_in(EXPORTS_DIR, "/exports"),
                "exampleUrl": "/static/example_photo.jpg",
            })
            return

        if path == "/api/tray":
            self._send_json({"items": load_tray_manifest()})
            return

        if path.startswith("/photos/"):
            self._serve_image_from(PHOTOS_DIR, path[len("/photos/"):])
            return

        if path.startswith("/exports/"):
            self._serve_image_from(EXPORTS_DIR, path[len("/exports/"):])
            return

        if path.startswith("/tray/"):
            safe_name = Path(unquote(path[len("/tray/"):])).name
            target = (TRAY_DIR / safe_name).resolve()
            if target.parent != TRAY_DIR.resolve() or not target.is_file():
                self.send_error(HTTPStatus.NOT_FOUND, "Tray image not found")
                return
            mime, _ = mimetypes.guess_type(str(target))
            self._send_bytes(target.read_bytes(), mime or "image/jpeg", cache="no-cache")
            return

        self.send_error(HTTPStatus.NOT_FOUND, "Not found")

    def do_POST(self):
        parsed = urlparse(self.path)

        if parsed.path == "/api/convert":
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json({"error": "Invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
                return
            if length <= 0 or length > 60 * 1024 * 1024:
                self._send_json({"error": "File too large or empty"}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
                return
            raw_bytes = self.rfile.read(length)
            try:
                jpg_bytes = convert_to_jpeg(raw_bytes, ".heic")
                self._send_bytes(jpg_bytes, "image/jpeg", cache="no-store")
            except Exception as exc:
                self._send_json({"error": str(exc)}, HTTPStatus.UNPROCESSABLE_ENTITY)
            return

        if parsed.path in {"/api/tray/add", "/api/tray/delete", "/api/tray/clear"}:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            raw_body = self.rfile.read(length) if length > 0 else b"{}"
            try:
                payload = json.loads(raw_body.decode("utf-8"))
            except json.JSONDecodeError:
                self._send_json({"error": "Invalid JSON"}, HTTPStatus.BAD_REQUEST)
                return

            if parsed.path == "/api/tray/clear":
                if TRAY_DIR.is_dir():
                    for f in TRAY_DIR.iterdir():
                        if f.is_file():
                            f.unlink(missing_ok=True)
                save_tray_manifest([])
                self._send_json({"ok": True, "items": []})
                return

            if parsed.path == "/api/tray/delete":
                item_id = str(payload.get("id", ""))
                items = load_tray_manifest()
                kept = []
                for it in items:
                    if it.get("id") == item_id:
                        fname = Path(it.get("filename", "")).name
                        (TRAY_DIR / fname).unlink(missing_ok=True)
                    else:
                        kept.append(it)
                save_tray_manifest(kept)
                self._send_json({"ok": True, "items": kept})
                return

            data_b64 = payload.get("dataBase64", "")
            if "," in data_b64 and data_b64.startswith("data:"):
                data_b64 = data_b64.split(",", 1)[1]
            if not data_b64:
                self._send_json({"error": "Missing image data"}, HTTPStatus.BAD_REQUEST)
                return
            try:
                img_bytes = base64.b64decode(data_b64)
            except Exception:
                self._send_json({"error": "Invalid base64 data"}, HTTPStatus.BAD_REQUEST)
                return

            TRAY_DIR.mkdir(exist_ok=True)
            item_id = uuid.uuid4().hex[:10]
            filename = f"tray_{item_id}.jpg"
            (TRAY_DIR / filename).write_bytes(img_bytes)

            entry = {
                "id": item_id,
                "name": str(payload.get("name", "Photo"))[:80],
                "wMm": float(payload.get("wMm", 51)),
                "hMm": float(payload.get("hMm", 51)),
                "filename": filename,
                "url": f"/tray/{filename}",
            }
            items = load_tray_manifest()
            items.append(entry)
            save_tray_manifest(items)
            self._send_json({"ok": True, "item": entry, "items": items})
            return

        if parsed.path != "/api/save":
            self.send_error(HTTPStatus.NOT_FOUND, "Not found")
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json({"error": "Invalid Content-Length"}, HTTPStatus.BAD_REQUEST)
            return

        if length <= 0 or length > 60 * 1024 * 1024:
            self._send_json({"error": "Payload too large or empty"}, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            return

        raw_body = self.rfile.read(length)
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except json.JSONDecodeError:
            self._send_json({"error": "Invalid JSON"}, HTTPStatus.BAD_REQUEST)
            return

        filename = sanitize_filename(str(payload.get("filename", "passport_photo.jpg")))
        data_b64 = payload.get("dataBase64", "")
        overwrite = bool(payload.get("overwrite", False))

        if not data_b64:
            self._send_json({"error": "Missing image data"}, HTTPStatus.BAD_REQUEST)
            return

        if "," in data_b64 and data_b64.startswith("data:"):
            data_b64 = data_b64.split(",", 1)[1]

        try:
            image_bytes = base64.b64decode(data_b64)
        except Exception:
            self._send_json({"error": "Invalid base64 image data"}, HTTPStatus.BAD_REQUEST)
            return

        EXPORTS_DIR.mkdir(exist_ok=True)
        target = (EXPORTS_DIR / filename).resolve()
        if target.parent != EXPORTS_DIR.resolve():
            self._send_json({"error": "Invalid target path"}, HTTPStatus.BAD_REQUEST)
            return

        if target.exists() and not overwrite:
            stem = target.stem
            suffix = target.suffix
            counter = 1
            while True:
                candidate = EXPORTS_DIR / f"{stem}_{counter}{suffix}"
                if not candidate.exists():
                    target = candidate
                    break
                counter += 1

        target.write_bytes(image_bytes)
        self._send_json({
            "ok": True,
            "filename": target.name,
            "relativePath": f"exports/{target.name}",
            "size": len(image_bytes),
            "photos": list_images_in(PHOTOS_DIR, "/photos"),
            "exports": list_images_in(EXPORTS_DIR, "/exports"),
        })


def find_available_port(preferred: int) -> int:
    for port in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return preferred


def main():
    parser = argparse.ArgumentParser(description="Px Studio — Local Passport & Print Sheet Studio")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8765)), help="Preferred port (default: 8765)")
    parser.add_argument("--no-open", action="store_true", help="Do not automatically open the browser")
    args = parser.parse_args()

    PHOTOS_DIR.mkdir(exist_ok=True)
    EXPORTS_DIR.mkdir(exist_ok=True)

    port = find_available_port(args.port)
    url = f"http://127.0.0.1:{port}"
    server = ThreadingHTTPServer(("127.0.0.1", port), PhotoStudioHandler)

    print(f"Px Studio running at {url}", flush=True)
    print(f"Exports folder: {EXPORTS_DIR}", flush=True)

    if not args.no_open:
        threading.Timer(0.45, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Px Studio.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
