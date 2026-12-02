"""Core application logic: helpers, HTTP handler, and GUI sender."""

import base64
import hashlib
import http.server
import io
import ipaddress
import os
import platform
import random
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import tkinter as tk
from tkinter import filedialog, messagebox
from urllib.parse import unquote

import segno
from PIL import Image, ImageTk

HOTSPOT_SSID = "QAre"
HOTSPOT_PASSWORD = "qare12345"
RECEIVER_PORT = 8765
RECEIVER_FILES = ("receiver.html", "receiver-core.js", "receiver-worker.js", "receiver-ui.js", "runner.js", "jsqr.min.js")


def hotspot_command(iface=None):
    cmd = ["nmcli", "dev", "wifi", "hotspot"]
    if iface:
        cmd += ["ifname", iface]
    return cmd + ["ssid", HOTSPOT_SSID, "password", HOTSPOT_PASSWORD]


def receiver_url(ip):
    return f"https://{ip}:{RECEIVER_PORT}/receiver.html"


def qr_image(data_string, max_size=340, error="L"):
    """Whole-pixel modules only - resampling a finished QR drops module rows."""
    qr = segno.make(data_string, error=error)
    modules = qr.symbol_size(scale=1, border=2)[0]
    scale = max(1, max_size // modules)
    buf = io.BytesIO()
    qr.save(buf, kind='png', scale=scale, border=2)
    buf.seek(0)
    return Image.open(buf).convert('RGB')


def parse_ip4_address(value):
    """Turn nmcli's '10.42.0.1/24' into '10.42.0.1' (None if unusable)."""
    try:
        parsed = ipaddress.ip_address(value.strip().split("/", 1)[0])
    except ValueError:
        return None
    return str(parsed) if parsed.version == 4 else None


def first_ip(lines):
    for line in lines:
        ip = parse_ip4_address(line)
        if ip and not ip.startswith("127."):
            return ip
    return None


def hotspot_ip(iface):
    if not iface:
        return None
    try:
        result = subprocess.run(["nmcli", "-g", "IP4.ADDRESS", "device", "show", iface],
                                capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    return first_ip(result.stdout.splitlines())


class ReceiverHandler(http.server.BaseHTTPRequestHandler):
    """Serves only the receiver assets - never the transferred file."""

    root = os.path.dirname(os.path.abspath(__file__))
    routes = {"": "receiver.html", "/": "receiver.html"}
    routes.update({"/" + name: name for name in RECEIVER_FILES})
    last_path = None

    @classmethod
    def normalize(cls, path):
        path = unquote(path.split("?", 1)[0]).strip()
        while "//" in path:
            path = path.replace("//", "/")
        if path.startswith("/QAre/"):
            path = path[5:]
        if len(path) > 1 and path.endswith("/"):
            path = path[:-1]
        return path

    @classmethod
    def asset_for(cls, path):
        # Unknown paths get the receiver page; no user input ever reaches open().
        return cls.routes.get(cls.normalize(path)) or "receiver.html"

    def do_GET(self):
        path = self.normalize(self.path)
        ReceiverHandler.last_path = path
        print(f"[receiver] {self.path} -> {path}")

        # Pyodide files are served from the pyodide/ subdirectory.
        # Path looks like /pyodide/pyodide.js — allow only safe filenames.
        if path.startswith("/pyodide/"):
            filename = path[len("/pyodide/"):]
            # Only allow simple filenames — no slashes, no dot-dot.
            if filename and "/" not in filename and ".." not in filename:
                pyodide_path = os.path.join(self.root, "pyodide", filename)
                if os.path.isfile(pyodide_path):
                    try:
                        with open(pyodide_path, "rb") as handle:
                            data = handle.read()
                        ext = filename.rsplit(".", 1)[-1].lower()
                        ctypes_map = {
                            "js":   "application/javascript",
                            "wasm": "application/wasm",
                            "zip":  "application/zip",
                            "json": "application/json",
                        }
                        ctype = ctypes_map.get(ext, "application/octet-stream")
                        self.send_response(200)
                        self.send_header("Content-Type", ctype)
                        self.send_header("Content-Length", str(len(data)))
                        # Pyodide files are versioned — cache them aggressively.
                        self.send_header("Cache-Control", "public, max-age=31536000, immutable")
                        self.end_headers()
                        self.wfile.write(data)
                        return
                    except OSError:
                        pass
            self.send_error(404)
            return

        name = self.routes.get(path) or "receiver.html"
        try:
            with open(os.path.join(self.root, name), "rb") as handle:
                data = handle.read()
        except OSError:
            self.send_error(404)
            return
        ctype = "text/html" if name.endswith(".html") else "application/javascript"
        self.send_response(200)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        pass


class QROpticalSender:
    receiver_server = None  # Class defaults so bare test instances read sane state
    meta_ready = False

    def __init__(self, root):
        self.root = root
        self.root.title("QR Code Optical Transfer - SENDER")
        self.root.geometry("550x800")
        self.root.configure(bg="#1e1e1e")

        # Transfer State Variables
        self.file_path = None
        self.session_id = None
        self.meta_payload = ""
        self.chunks = []
        self.current_idx = 0
        self.is_streaming = False
        self.chunk_size = 500  # Characters per QR frame
        self.fps_delay = 100   # Milliseconds per frame; keep >= 2x receiver scan period
        self.sha256_hash = None
        self.compressed_size = 0
        self.stream_after = None
        self.fps_started = time.monotonic()
        self.fps_frames = 0
        self.measured_fps = 0.0
        self.receiver_server = None
        self.meta_ready = False  # META re-shown after the receiver started
        self.receiver_dir = None
        self.file_queue = []  # Pending files for sequential transfer

        self.setup_ui()
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)

    def setup_ui(self):
        # Header
        tk.Label(self.root, text="QR CODE OPTICAL TRANSFER", font=("Arial", 16, "bold"),
                 bg="#1e1e1e", fg="#00ffcc").pack(pady=10)

        # File Selection Buttons
        select_frame = tk.Frame(self.root, bg="#1e1e1e")
        select_frame.pack(pady=5)
        self.btn_select = tk.Button(select_frame, text="1. Select File", font=("Arial", 11, "bold"),
                                    bg="#007acc", fg="white", command=self.select_file, width=18, pady=5)
        self.btn_select.pack(side="left", padx=3)
        self.btn_add_queue = tk.Button(select_frame, text="+ Add to Queue", font=("Arial", 10, "bold"),
                                       bg="#444444", fg="white", command=self.add_to_queue, width=14, pady=5)
        self.btn_add_queue.pack(side="left", padx=3)
        self.btn_remove_queue = tk.Button(select_frame, text="Remove Selected", font=("Arial", 10),
                                          bg="#444444", fg="white", command=self.remove_selected_from_queue,
                                          width=14, pady=5)
        self.btn_remove_queue.pack(side="left", padx=3)

        # File Info Label
        self.lbl_info = tk.Label(self.root, text="No file selected", font=("Arial", 10),
                                 bg="#1e1e1e", fg="#cccccc", justify="center")
        self.lbl_info.pack(pady=5)

        # Pending queue — separate from the active file
        self.queue_list = tk.Listbox(self.root, height=4, exportselection=False,
                                     bg="#2a2a2a", fg="#cccccc",
                                     selectbackground="#007acc", highlightthickness=0)
        self.queue_list.pack(fill="x", padx=20)

        # QR Display Canvas / Label (White background for high contrast scanning)
        self.qr_frame = tk.Frame(self.root, bg="white", width=360, height=360)
        self.qr_frame.pack(pady=10)
        self.qr_frame.pack_propagate(False)

        self.lbl_qr = tk.Label(self.qr_frame, bg="white", text="QR Code will appear here")
        self.lbl_qr.pack(expand=True)

        # Status Label (Shows Metadata or Chunk Progress)
        self.lbl_status = tk.Label(self.root, text="Status: IDLE", font=("Arial", 12, "bold"),
                                   bg="#1e1e1e", fg="#ffcc00", wraplength=520, justify="center")
        self.lbl_status.pack(pady=5)

        # Speed Control Slider
        speed_frame = tk.Frame(self.root, bg="#1e1e1e")
        speed_frame.pack(pady=5)
        tk.Label(speed_frame, text="Frame Delay (ms):", bg="#1e1e1e", fg="white").pack(side="left")
        self.speed_slider = tk.Scale(speed_frame, from_=30, to=500, orient="horizontal",
                                     bg="#1e1e1e", fg="white", highlightthickness=0,
                                     command=self.update_speed)
        self.speed_slider.set(self.fps_delay)
        self.speed_slider.pack(side="left", padx=10)

        # Receiver (hotspot + local HTTPS server)
        receiver_frame = tk.Frame(self.root, bg="#1e1e1e")
        receiver_frame.pack(pady=5)
        self.btn_receiver = tk.Button(receiver_frame, text="Start Receiver / Hotspot", font=("Arial", 11, "bold"),
                                      bg="#6f42c1", fg="white", command=self.toggle_receiver, width=22, pady=5)
        self.btn_receiver.pack(side="left", padx=3)
        self.btn_cancel = tk.Button(receiver_frame, text="Cancel Transfer", font=("Arial", 10),
                                    bg="#444444", fg="white", state="disabled",
                                    command=self.cancel_transfer, width=14, pady=5)
        self.btn_cancel.pack(side="left", padx=3)

        # Action Buttons
        btn_frame = tk.Frame(self.root, bg="#1e1e1e")
        btn_frame.pack(pady=10)

        self.btn_meta = tk.Button(btn_frame, text="Show Metadata QR", font=("Arial", 10, "bold"),
                                  bg="#444444", fg="white", state="disabled", command=self.show_metadata)
        self.btn_meta.pack(side="left", padx=5)

        self.btn_stream = tk.Button(btn_frame, text="Start Optical Stream", font=("Arial", 10, "bold"),
                                    bg="#28a745", fg="white", state="disabled", command=self.toggle_stream)
        self.btn_stream.pack(side="left", padx=5)

    def update_speed(self, val):
        self.fps_delay = int(val)

    def select_file(self):
        path = filedialog.askopenfilename()
        if not path:
            return

        # Stop the stream but keep the receiver/hotspot running so the phone
        # stays connected; the HTTPS server URL does not change between files.
        self.is_streaming = False
        self.cancel_stream_timer()
        self.btn_stream.config(text="Start Optical Stream", bg="#28a745")
        self.file_queue.clear()
        self.file_path = path
        self.prepare_optical_data()
        self._refresh_queue_view()

    def add_to_queue(self):
        """Add one or more files to the transfer queue without starting immediately."""
        paths = filedialog.askopenfilenames()
        if not paths:
            return
        for p in paths:
            self._queue_add(p)
        # If nothing is loaded yet, load the first queued file now
        if not self.chunks and self.file_queue:
            self.file_path = self.file_queue.pop(0)
            self.prepare_optical_data()
        else:
            self._update_queue_label()
        self._refresh_queue_view()

    def enqueue_file(self, path):
        """Programmatically add a file path to the queue (used by tests)."""
        self._queue_add(path)

    def _queue_add(self, path):
        """Queue a path unless it is the active file or already pending."""
        if path != self.file_path and path not in self.file_queue:
            self.file_queue.append(path)

    def _queue_remove(self, index):
        """Drop one pending path by list index; bad indices are ignored."""
        if 0 <= index < len(self.file_queue):
            del self.file_queue[index]

    def _refresh_queue_view(self):
        """Mirror the active file (row 0) and pending queue into the Listbox."""
        self.queue_list.delete(0, "end")
        if self.file_path:
            self.queue_list.insert("end", "▶ " + os.path.basename(self.file_path))
        for path in self.file_queue:
            self.queue_list.insert("end", os.path.basename(path))

    def _set_file_controls(self, locked):
        state = "disabled" if locked else "normal"
        for button in (self.btn_select, self.btn_add_queue, self.btn_remove_queue):
            button.config(state=state)

    def remove_selected_from_queue(self):
        selection = self.queue_list.curselection()
        if not selection:
            return
        row = selection[0]
        if self.file_path and row == 0:
            self._remove_active()
            return
        self._queue_remove(row - (1 if self.file_path else 0))
        self._refresh_queue_view()
        if self.chunks:
            self._update_queue_label()

    def _remove_active(self):
        """Drop the active file, promoting the next queued one or going idle."""
        self.is_streaming = False
        self.cancel_stream_timer()
        self.file_path = None
        self.chunks = []
        self.meta_payload = ""
        self.session_id = None
        self.sha256_hash = None
        self.btn_meta.config(state="disabled")
        self.btn_stream.config(state="disabled", text="Start Optical Stream", bg="#28a745")
        self.lbl_qr.config(image="", text="QR Code will appear here")
        self.lbl_status.config(text="Status: IDLE", fg="#ffcc00")
        if self.file_queue:
            self.file_path = self.file_queue.pop(0)
            self.prepare_optical_data()
        else:
            self.lbl_info.config(text="No file selected")
        self._refresh_queue_view()

    def _update_queue_label(self):
        name = os.path.basename(self.file_path or "")
        if not name:
            self.lbl_info.config(text="No file selected")
            return
        queued = len(self.file_queue)
        note = f" | {queued} more in queue" if queued else ""
        if not self.chunks:
            self.lbl_info.config(text=f"File: {name}{note}")
            return
        self.lbl_info.config(text=self._file_info_text(note))

    def _file_info_text(self, note=""):
        size = os.path.getsize(self.file_path)
        ratio = ""
        if 0 < self.compressed_size < size:
            ratio = f", {size / self.compressed_size:.0f}x smaller"
        return (f"File: {os.path.basename(self.file_path)} ({size:,} → "
                f"{self.compressed_size:,} bytes{ratio})\n"
                f"Session: {self.session_id} | Frames: {len(self.chunks)}{note}")

    def _advance_queue(self):
        """Load the next file from the queue if available."""
        if self.file_queue:
            self.file_path = self.file_queue.pop(0)
            self.prepare_optical_data()
            self._refresh_queue_view()

    def prepare_optical_data(self):
        filename = os.path.basename(self.file_path)
        file_size = os.path.getsize(self.file_path)

        # The active file must not also sit in the pending queue.
        if self.file_path in self.file_queue:
            self.file_queue.remove(self.file_path)

        # 1. Read binary & calculate SHA-256 on original bytes
        with open(self.file_path, "rb") as f:
            raw_bytes = f.read()

        sha256_hash = hashlib.sha256(raw_bytes).hexdigest()
        self.current_idx = 0
        self.sha256_hash = sha256_hash

        # 2. Compress then encode to Base64 ASCII text
        import zlib as _zlib
        compressed_bytes = _zlib.compress(raw_bytes, level=6)
        self.compressed_size = len(compressed_bytes)
        b64_data = base64.b64encode(compressed_bytes).decode("utf-8")

        # 3. Slice into chunks
        raw_chunks = [b64_data[i:i + self.chunk_size] for i in range(0, len(b64_data), self.chunk_size)]
        total_chunks = len(raw_chunks)

        # Compressed empty data still yields one chunk, so check the original size.
        if file_size == 0:
            self.is_streaming = False
            self.chunks = []
            self.meta_payload = ""
            self.lbl_info.config(text=f"File: {filename} ({file_size:,} bytes)\n"
                                      "Empty files cannot be streamed.")
            self.btn_meta.config(state="disabled")
            self.btn_stream.config(state="disabled")
            self.lbl_status.config(text="EMPTY FILE - select a file with content", fg="#ffcc00")
            return

        self.session_id = "%06x" % random.randint(0, 0xFFFFFF)  # 6-char hex, 16.7M values

        # 4. Format Data Frames with Headers
        self.chunks = []
        for idx, chunk_data in enumerate(raw_chunks, start=1):
            frame_str = f"DATA|{self.session_id}|{idx}|{total_chunks}|{chunk_data}"
            self.chunks.append(frame_str)

        # 5. Format Metadata Frame — |z flag signals zlib compression
        self.meta_payload = f"META|{self.session_id}|{filename}|{file_size}|{total_chunks}|{sha256_hash}|z"

        # Update UI
        queued = len(self.file_queue)
        queue_note = f" | {queued} more in queue" if queued else ""
        self.lbl_info.config(text=self._file_info_text(queue_note))
        self.btn_meta.config(state="normal")
        self.show_metadata()

    def render_qr(self, data_string, error="L"):
        tk_img = ImageTk.PhotoImage(qr_image(data_string, error=error))
        self.lbl_qr.config(image=tk_img, text="")
        self.lbl_qr.image = tk_img  # Prevent garbage collection

    def cancel_stream_timer(self):
        if self.stream_after is not None:
            self.root.after_cancel(self.stream_after)
            self.stream_after = None

    def show_metadata(self):
        self.is_streaming = False
        self.cancel_stream_timer()
        self.current_idx = 0
        self.meta_ready = True
        self.btn_stream.config(text="Start Optical Stream", bg="#28a745")
        self._sync_stream_button()
        self.render_qr(self.meta_payload)
        self.lbl_status.config(text=f"SHOWING METADATA (Session: {self.session_id})\nScan with Receiver first!", fg="#00ffcc")

    def _sync_stream_button(self):
        ready = bool(self.receiver_server and self.meta_ready and self.chunks)
        self.btn_stream.config(state="normal" if ready else "disabled")

    def toggle_stream(self):
        if self.is_streaming:
            self.is_streaming = False
            self.cancel_stream_timer()
            self.btn_stream.config(text="Resume Optical Stream", bg="#28a745")
            self.lbl_status.config(text="PAUSED", fg="#ffcc00")
        else:
            if not self.receiver_server:
                self.lbl_status.config(text="Start the Receiver first, then scan the URL.", fg="#ffcc00")
                return
            if not (self.meta_ready and self.chunks):
                self.lbl_status.config(text="Show Metadata QR first, then scan it with the phone.", fg="#ffcc00")
                return
            self.is_streaming = True
            self.btn_stream.config(text="Stop Stream", bg="#dc3545")
            self.fps_started = time.monotonic()
            self.fps_frames = 0
            self.measured_fps = 0.0
            self.stream_loop()

    def stream_loop(self):
        self.stream_after = None
        if not self.is_streaming:
            return
        if not self.chunks:
            self.is_streaming = False
            return

        started = time.monotonic()
        total = len(self.chunks)
        frame_data = self.chunks[self.current_idx]
        self.render_qr(frame_data)

        now = time.monotonic()
        render_ms = (now - started) * 1000
        self.fps_frames += 1
        if now - self.fps_started >= 1:
            self.measured_fps = self.fps_frames / (now - self.fps_started)
            self.fps_started = now
            self.fps_frames = 0

        fps = f" | {self.measured_fps:.1f} fps" if self.measured_fps else ""
        self.lbl_status.config(text=f"STREAMING CHUNK: {self.current_idx + 1} / {total}{fps}", fg="#28a745")

        # Loop back to 0 when reaching the end
        self.current_idx = (self.current_idx + 1) % total

        # One pass done: show the next file's META so the phone starts a new session.
        if self.current_idx == 0 and self.file_queue:
            self._advance_queue()
            return

        # Keep the configured delay as the real frame period, not render time + delay.
        self.stream_after = self.root.after(max(1, int(self.fps_delay - render_ms)), self.stream_loop)

    def toggle_receiver(self):
        if self.receiver_server:
            self.stop_receiver()
        else:
            self.start_receiver()

    def start_receiver(self):
        hotspot_ok, hotspot_msg, hotspot_addr = self.start_hotspot()
        ip = hotspot_addr or self.local_ip()

        self.receiver_dir = tempfile.mkdtemp(prefix="qare-tls-")
        try:
            cert = os.path.join(self.receiver_dir, "cert.pem")
            key = os.path.join(self.receiver_dir, "key.pem")
            subprocess.run([
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-keyout", key, "-out", cert, "-days", "365",
                "-subj", "/CN=QAre Receiver",
                "-addext", f"subjectAltName=IP:{ip},IP:127.0.0.1,DNS:localhost",
            ], check=True, capture_output=True, timeout=30)

            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(cert, key)
            server = http.server.ThreadingHTTPServer(("", RECEIVER_PORT), ReceiverHandler)
            server.socket = context.wrap_socket(server.socket, server_side=True)
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.receiver_server = server
        except (OSError, subprocess.SubprocessError, ssl.SSLError) as error:
            self.stop_receiver()
            messagebox.showerror("Receiver", f"Could not start HTTPS receiver: {error}")
            return

        url = receiver_url(ip)
        self.btn_receiver.config(text="Stop Receiver", bg="#dc3545")
        self.meta_ready = False  # META must be re-shown for the freshly opened phone page
        self._set_file_controls(True)
        self.btn_cancel.config(state="normal")
        self._sync_stream_button()
        self.render_qr(url, error="M")  # Phone scans this to open the receiver without typing.
        if not hotspot_ok:
            note = "Hotspot: " + hotspot_msg
        elif hotspot_addr:
            note = "Hotspot QAre is ready."
        else:
            note = "Hotspot started but its IP was not detected - the URL below may be wrong."
        self.lbl_status.config(
            text=f"RECEIVER: {url}\nScan this QR, accept the certificate warning, then allow camera.\n{note}",
            fg="#00ffcc",
        )

    def cancel_transfer(self):
        """Stop the stream and unlock file controls; the receiver stays up."""
        if not self.receiver_server:
            return
        self.is_streaming = False
        self.cancel_stream_timer()
        self.btn_stream.config(text="Start Optical Stream", bg="#28a745")
        self._set_file_controls(False)
        self._sync_stream_button()
        self.lbl_status.config(
            text="CANCELED - receiver still running. Choose files or resume the stream.",
            fg="#ffcc00",
        )

    def stop_receiver(self):
        self.is_streaming = False
        self.cancel_stream_timer()
        self.meta_ready = False
        if self.receiver_server:
            self.receiver_server.shutdown()
            self.receiver_server.server_close()
            self.receiver_server = None
        if self.receiver_dir:
            shutil.rmtree(self.receiver_dir, ignore_errors=True)
            self.receiver_dir = None
        # Also tear down the nmcli hotspot so the OS AP actually stops.
        if platform.system() == "Linux":
            iface = self.wifi_iface()
            try:
                cmd = ["nmcli", "dev", "disconnect"]
                if iface:
                    cmd.append(iface)
                subprocess.run(cmd, capture_output=True, timeout=10)
            except (OSError, subprocess.SubprocessError):
                pass
        self.btn_receiver.config(text="Start Receiver / Hotspot", bg="#6f42c1")
        self.btn_stream.config(text="Start Optical Stream", bg="#28a745")
        self._set_file_controls(False)
        self.btn_cancel.config(state="disabled")
        self._sync_stream_button()
        self.lbl_status.config(text="Receiver: OFF", fg="#ffcc00")
        self.lbl_qr.config(image="", text="QR Code will appear here")

    def start_hotspot(self):
        """Returns (started, message, ip). The IP must come from the AP interface,
        not the default route: the phone cannot reach the laptop's LAN/client IP."""
        system = platform.system()
        if system == "Linux":
            iface = self.wifi_iface()
            try:
                result = subprocess.run(hotspot_command(iface),
                                        capture_output=True, text=True, timeout=15)
                if result.returncode != 0:
                    return False, result.stderr.strip() or result.stdout.strip() or "nmcli failed", None
            except (OSError, subprocess.SubprocessError) as error:
                return False, f"could not run nmcli ({error}). Enable a hotspot manually.", None
            # NetworkManager reconfigures the interface asynchronously.
            for _ in range(10):
                ip = hotspot_ip(iface)
                if ip:
                    return True, "", ip
                time.sleep(0.4)
            return True, "hotspot started but no IP was detected - check the URL below", None
        # Windows/macOS have no stable CLI for this; open the OS settings panel.
        try:
            if system == "Windows":
                os.startfile("ms-settings:mobile-devices")
            else:
                subprocess.run(["open", "x-apple.systempreferences:com.apple.Sharing-Settings.extension"],
                               check=False, timeout=10)
            return False, f"enabled it manually in {system} settings, then reload the URL.", None
        except OSError as error:
            return False, f"automatic hotspot unsupported on {system} ({error}); enable it manually.", None

    @staticmethod
    def wifi_iface():
        try:
            result = subprocess.run(["nmcli", "-t", "-f", "DEVICE,TYPE", "device"],
                                    capture_output=True, text=True, timeout=10)
            for line in result.stdout.splitlines():
                device, _, kind = line.partition(":")
                if kind == "wifi":
                    return device
        except (OSError, subprocess.SubprocessError):
            pass
        return None

    @staticmethod
    def local_ip():
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(("10.255.255.255", 1))
            ip = sock.getsockname()[0]
            if not ip.startswith("127."):
                return ip
        except OSError:
            pass
        finally:
            sock.close()
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                return ip
        return "127.0.0.1"

    def on_close(self):
        self.stop_receiver()
        self.root.destroy()
