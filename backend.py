"""
Dépendances : pip install fastapi "uvicorn[standard]" python-multipart
              "opencv-contrib-python<5" numpy "pillow>=10.1"
FFmpeg >= 5.1 doit être dans le PATH.
Lancement : python backend.py  ->  http://127.0.0.1:8000
"""
import shutil
import subprocess
import threading
import uuid
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageColor, ImageDraw, ImageFont
from pydantic import BaseModel, Field

BASE = Path(__file__).resolve().parent
DATA = BASE / "data"
STATIC = BASE / "static"
DATA.mkdir(exist_ok=True)
STATIC.mkdir(exist_ok=True)

app = FastAPI(title="Football Badges")
JOBS: dict[str, dict] = {}
LOCK = threading.Lock()


class Player(BaseModel):
    name: str = Field(min_length=1, max_length=30)
    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")
    x: float = Field(ge=0)  # centre de la tête, en pixels de la vidéo
    y: float = Field(ge=0)
    radius: float | None = Field(default=None, gt=3)  # rayon de la tête


class ProcessRequest(BaseModel):
    players: list[Player] = Field(min_length=1, max_length=30)


def get_job(video_id: str) -> dict:
    job = JOBS.get(video_id)
    if job is None:
        raise HTTPException(404, "Vidéo inconnue")
    return job


@app.post("/api/upload")
def upload(file: UploadFile = File(...)):
    if not (file.filename or "").lower().endswith(".mp4"):
        raise HTTPException(400, "Seuls les fichiers MP4 sont acceptés")

    video_id = uuid.uuid4().hex
    folder = DATA / video_id
    folder.mkdir()
    raw, source = folder / "raw.mp4", folder / "source.mp4"
    with raw.open("wb") as out:
        shutil.copyfileobj(file.file, out)

    # Cadence constante (évite la désynchronisation audio) et dimensions paires
    result = subprocess.run(
        ["ffmpeg", "-y", "-i", str(raw), "-map", "0:v:0", "-map", "0:a?",
         "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-fps_mode", "cfr",
         "-c:v", "libx264", "-preset", "fast", "-crf", "18",
         "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", str(source)],
        capture_output=True, text=True, errors="replace",
    )
    if result.returncode != 0:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(400, f"Vidéo illisible : {result.stderr[-500:]}")
    raw.unlink()

    cap = cv2.VideoCapture(str(source))
    ok, frame = cap.read()
    fps = cap.get(cv2.CAP_PROP_FPS)
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    cap.release()
    if not ok or fps <= 0:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(400, "Impossible de lire la première image")

    cv2.imwrite(str(folder / "frame0.jpg"), frame)
    height, width = frame.shape[:2]
    JOBS[video_id] = {"status": "ready", "progress": 0.0, "error": None,
                      "warnings": [], "width": width, "height": height,
                      "fps": fps, "frames": total}
    return {"video_id": video_id, "width": width, "height": height,
            "fps": fps, "frame_url": f"/api/frame/{video_id}"}


@app.get("/api/frame/{video_id}")
def first_frame(video_id: str):
    get_job(video_id)
    return FileResponse(DATA / video_id / "frame0.jpg", media_type="image/jpeg")


def load_font(size: int):
    for name in ("DejaVuSans-Bold.ttf", "arialbd.ttf",
                 "/System/Library/Fonts/Supplemental/Arial Bold.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default(size=size)


def make_badge(name: str, color: str, size: int) -> np.ndarray:
    """Badge RGBA pré-rendu (Pillow gère les accents, contrairement à cv2.putText)."""
    font = load_font(size)
    left, top, right, bottom = font.getbbox(name)
    pad = max(4, size // 3)
    w, h = right - left + 2 * pad, bottom - top + 2 * pad
    rgb = ImageColor.getrgb(color)
    luminance = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]
    text_color = (0, 0, 0) if luminance > 150 else (255, 255, 255)

    image = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((0, 0, w - 1, h - 1), radius=h // 3, fill=rgb + (255,))
    draw.text((pad - left, pad - top), name, font=font, fill=text_color + (255,))
    return np.array(image)


def paste_badge(frame: np.ndarray, badge: np.ndarray, cx: int, cy: int):
    bh, bw = badge.shape[:2]
    fh, fw = frame.shape[:2]
    x, y = cx - bw // 2, cy - bh // 2
    x1, y1, x2, y2 = max(x, 0), max(y, 0), min(x + bw, fw), min(y + bh, fh)
    if x1 >= x2 or y1 >= y2:
        return
    part = badge[y1 - y:y2 - y, x1 - x:x2 - x]
    alpha = part[:, :, 3:4].astype(np.float32) / 255.0
    bgr = part[:, :, 2::-1].astype(np.float32)
    region = frame[y1:y2, x1:x2]
    region[:] = (alpha * bgr + (1 - alpha) * region).astype(np.uint8)


class HeadTracker:
    """Suit la zone tête + torse (plus texturée que la tête seule)."""

    def __init__(self, frame: np.ndarray, player: Player):
        fh, fw = frame.shape[:2]
        if player.x >= fw or player.y >= fh:
            raise ValueError(f"{player.name} : clic hors de l'image")
        r = player.radius or max(8.0, fh * 0.025)

        x1, y1 = int(max(player.x - 2 * r, 0)), int(max(player.y - 1.5 * r, 0))
        x2, y2 = int(min(player.x + 2 * r, fw)), int(min(player.y + 4.5 * r, fh))
        self.box = (x1, y1, x2 - x1, y2 - y1)
        self.initial_width = x2 - x1
        self.offset = (player.x - x1, player.y - y1)
        self.radius = r
        self.head = (player.x, player.y, r)
        self.lost = False
        self.name = player.name

        factory = getattr(cv2, "TrackerCSRT_create", None)
        if factory is None:
            factory = cv2.legacy.TrackerCSRT_create
        self.tracker = factory()
        self.tracker.init(frame, self.box)

    def update(self, frame: np.ndarray):
        ok, box = self.tracker.update(frame)
        self.lost = not ok
        if self.lost:
            return  # on conserve la dernière position connue
        x, y, w, h = box
        scale = float(np.clip(w / self.initial_width, 0.5, 2.0))
        self.head = (x + self.offset[0] * scale,
                     y + self.offset[1] * scale,
                     self.radius * scale)


def draw_players(frame, trackers, badges):
    # Toutes les ellipses d'abord, pour qu'aucune ne recouvre un badge
    for t in trackers:
        x, y, r = t.head
        margin = 1.6 if t.lost else 1.0  # masque élargi en cas de perte
        center = (int(x), int(y + 0.3 * r))
        axes = (int(r * 1.3 * margin), int(r * 1.7 * margin))
        cv2.ellipse(frame, center, axes, 0, 0, 360, (35, 35, 35), -1, cv2.LINE_8)
    for t, badge in zip(trackers, badges):
        x, y, r = t.head
        paste_badge(frame, badge, int(x), int(y + 0.3 * r))


def render(video_id: str, players: list[Player]):
    job = JOBS[video_id]
    folder = DATA / video_id
    source, temp, final = folder / "source.mp4", folder / "temp.mp4", folder / "final.mp4"
    width, height, fps = job["width"], job["height"], job["fps"]
    cap = cv2.VideoCapture(str(source))
    process = None
    try:
        ok, frame = cap.read()
        if not ok:
            raise RuntimeError("Lecture de la vidéo impossible")

        trackers = [HeadTracker(frame, p) for p in players]
        badges = [make_badge(p.name, p.color, max(12, height // 45)) for p in players]
        warned: set[str] = set()
        previous_hist = None
        cut_detected = False

        with (folder / "ffmpeg.log").open("wb") as log:
            process = subprocess.Popen(
                ["ffmpeg", "-y",
                 "-f", "rawvideo", "-pix_fmt", "bgr24",
                 "-s", f"{width}x{height}", "-r", str(fps), "-i", "pipe:0",
                 "-i", str(source),
                 "-map", "0:v:0", "-map", "1:a?",
                 "-c:v", "libx264", "-preset", "medium", "-crf", "20",
                 "-pix_fmt", "yuv420p", "-c:a", "copy",
                 "-movflags", "+faststart", str(temp)],
                stdin=subprocess.PIPE, stderr=log,
            )

            index = 0
            while ok:
                # Détection approximative des changements de plan
                hsv = cv2.cvtColor(cv2.resize(frame, (160, 90)), cv2.COLOR_BGR2HSV)
                hist = cv2.calcHist([hsv], [0, 1], None, [30, 32], [0, 180, 0, 256])
                cv2.normalize(hist, hist)
                if (previous_hist is not None and not cut_detected and
                        cv2.compareHist(previous_hist, hist, cv2.HISTCMP_CORREL) < 0.5):
                    cut_detected = True
                    job["warnings"].append(
                        f"Changement de plan probable à {index / fps:.1f} s : "
                        "les masques ne sont plus fiables ensuite."
                    )
                previous_hist = hist

                if index > 0:
                    for t in trackers:  # suivi sur l'image encore intacte
                        t.update(frame)
                        if t.lost and t.name not in warned:
                            warned.add(t.name)
                            job["warnings"].append(
                                f"{t.name} perdu à {index / fps:.1f} s"
                            )

                draw_players(frame, trackers, badges)
                process.stdin.write(frame.tobytes())
                index += 1
                job["progress"] = min(0.99, index / max(job["frames"], 1))
                ok, frame = cap.read()

            process.stdin.close()
            if process.wait() != 0:
                raise RuntimeError("Échec de l'encodage, voir ffmpeg.log")

        temp.replace(final)
        job.update(status="done", progress=1.0)
    except Exception as exc:
        job.update(status="error", error=str(exc))
    finally:
        cap.release()
        if process and process.poll() is None:
            process.kill()
            process.wait()


@app.post("/api/process/{video_id}", status_code=202)
def process_video(video_id: str, request: ProcessRequest):
    job = get_job(video_id)
    with LOCK:
        if job["status"] == "processing":
            raise HTTPException(409, "Traitement déjà en cours")
        job.update(status="processing", progress=0.0, error=None, warnings=[])
        (DATA / video_id / "final.mp4").unlink(missing_ok=True)
    threading.Thread(target=render, args=(video_id, request.players),
                     daemon=True).start()
    return {"status": "processing"}


@app.get("/api/status/{video_id}")
def status(video_id: str):
    job = get_job(video_id)
    return {k: job[k] for k in ("status", "progress", "error", "warnings")}


@app.get("/api/download/{video_id}")
def download(video_id: str):
    job = get_job(video_id)
    if job["status"] != "done":
        raise HTTPException(409, "La vidéo n'est pas prête")
    return FileResponse(DATA / video_id / "final.mp4", media_type="video/mp4",
                        filename="video_badges.mp4")


app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8000)
