"""Extended selfcheck — additional edge-case coverage for app.py.

Covers scenarios not in selfcheck.py:
  - parse_ip4_address boundaries
  - first_ip ordering and loopback variants
  - normalize path edge cases
  - asset_for security paths (pyodide traversal, null bytes)
  - qr_image scale invariant across frame lengths
  - prepare_optical_data chunking math
  - stream_loop index wrapping
  - stream_loop render time larger than fps_delay (clamped to 1 ms)
  - ReceiverHandler pyodide path validation logic
  - hotspot_command with various interface names

Run with:
    python selfcheck_extended.py
"""

import base64
import hashlib
import os
import sys
import time

# ── import production code (read-only) ──────────────────────────────
from app import (
    HOTSPOT_SSID,
    HOTSPOT_PASSWORD,
    RECEIVER_PORT,
    RECEIVER_FILES,
    ReceiverHandler,
    QROpticalSender,
    first_ip,
    hotspot_command,
    parse_ip4_address,
    qr_image,
    receiver_url,
)


def assert_eq(actual, expected, label=""):
    if actual != expected:
        raise AssertionError(f"{label}: expected {expected!r}, got {actual!r}")


def assert_none(val, label=""):
    if val is not None:
        raise AssertionError(f"{label}: expected None, got {val!r}")


def assert_not_none(val, label=""):
    if val is None:
        raise AssertionError(f"{label}: expected non-None")


# ══════════════════════════════════════════════════════════════════════
# 1. parse_ip4_address — boundary and format variants
# ══════════════════════════════════════════════════════════════════════

def test_parse_ip4_address():
    # Exact boundaries of IPv4 address space
    assert parse_ip4_address("0.0.0.0") == "0.0.0.0", "all-zeros"
    assert parse_ip4_address("255.255.255.255") == "255.255.255.255", "broadcast"
    assert parse_ip4_address("192.168.1.1/32") == "192.168.1.1", "/32 prefix"
    assert parse_ip4_address("10.0.0.1/8") == "10.0.0.1", "/8 prefix"

    # IPv6 addresses must all return None
    assert parse_ip4_address("::1") is None, "IPv6 loopback"
    assert parse_ip4_address("::1/128") is None, "IPv6 with CIDR"
    assert parse_ip4_address("2001:db8::1") is None, "full IPv6"
    assert parse_ip4_address("fe80::1%eth0") is None, "IPv6 link-local with zone"

    # Garbage / edge-case strings
    assert parse_ip4_address("") is None, "empty string"
    assert parse_ip4_address("   ") is None, "whitespace only"
    assert parse_ip4_address("not.an.ip.at.all") is None, "words"
    assert parse_ip4_address("256.0.0.1") is None, "octet > 255"
    assert parse_ip4_address("1.2.3") is None, "three octets"
    assert parse_ip4_address("1.2.3.4.5") is None, "five octets"

    # Whitespace that nmcli might produce
    assert parse_ip4_address("  10.42.0.1/24  \n") == "10.42.0.1", "leading/trailing whitespace"

    print("  parse_ip4_address: OK")


# ══════════════════════════════════════════════════════════════════════
# 2. first_ip — ordering and loopback exclusion variants
# ══════════════════════════════════════════════════════════════════════

def test_first_ip():
    # Loopback range: 127.0.0.0/8 — entire range excluded, not just 127.0.0.1
    assert first_ip(["127.0.0.2/8"]) is None, "127.0.0.2 is loopback"
    assert first_ip(["127.255.255.255/8"]) is None, "127.255.255.255 is loopback"

    # First non-loopback wins even when mixed
    result = first_ip(["127.0.0.1/8", "10.42.0.1/24", "192.168.1.1/24"])
    assert result == "10.42.0.1", f"first non-loopback: {result}"

    # Lines that are not IPs at all are skipped silently
    assert first_ip(["", "   ", "garbage", "10.0.0.1/24"]) == "10.0.0.1", "skip non-IPs"

    # IPv6 lines skipped (parse_ip4_address returns None for them)
    assert first_ip(["fe80::1/64", "10.0.0.1/24"]) == "10.0.0.1", "IPv6 line skipped"

    print("  first_ip: OK")


# ══════════════════════════════════════════════════════════════════════
# 3. hotspot_command — interface name variants
# ══════════════════════════════════════════════════════════════════════

def test_hotspot_command():
    # No interface: ssid/password at positions 4 and 6
    cmd = hotspot_command()
    assert cmd[4] == "ssid", f"ssid keyword: {cmd}"
    assert cmd[5] == HOTSPOT_SSID, f"ssid value: {cmd}"
    assert cmd[6] == "password", f"password keyword: {cmd}"
    assert cmd[7] == HOTSPOT_PASSWORD, f"password value: {cmd}"

    # Interface provided: ifname + iface inserted before ssid
    cmd2 = hotspot_command("wlp2s0")
    assert "ifname" in cmd2, "ifname keyword present"
    assert "wlp2s0" in cmd2, "interface name present"
    assert cmd2.index("ifname") < cmd2.index("ssid"), "ifname before ssid"

    # Interface with unusual name (with number)
    cmd3 = hotspot_command("wlan1")
    assert cmd3[cmd3.index("ifname") + 1] == "wlan1", "wlan1 in correct position"

    print("  hotspot_command: OK")


# ══════════════════════════════════════════════════════════════════════
# 4. receiver_url — port and scheme are always correct
# ══════════════════════════════════════════════════════════════════════

def test_receiver_url():
    # Must always use HTTPS and the configured port
    for ip in ("10.42.0.1", "192.168.0.1", "172.16.0.1", "127.0.0.1"):
        url = receiver_url(ip)
        assert url.startswith("https://"), f"must be https: {url}"
        assert f":{RECEIVER_PORT}/" in url, f"must include port {RECEIVER_PORT}: {url}"
        assert url.endswith("/receiver.html"), f"must end with /receiver.html: {url}"

    print("  receiver_url: OK")


# ══════════════════════════════════════════════════════════════════════
# 5. ReceiverHandler.normalize — additional path variants
# ══════════════════════════════════════════════════════════════════════

def test_normalize():
    n = ReceiverHandler.normalize

    # Query string with multiple params
    assert n("/receiver.html?foo=1&bar=2") == "/receiver.html", "multi-param query"

    # Fragment — not part of HTTP path, but defensive check
    # Note: fragments are stripped by browsers before sending to server,
    # so this tests the normalize function directly with unusual input.
    # normalize only strips query (split("?",1)), not fragment — this is correct
    # behavior since fragments never reach the server.

    # Null bytes in path — should not crash (Python handles gracefully)
    try:
        result = n("/receiver.html\x00evil")
        # We only assert it doesn't raise; the resulting path may vary
        assert isinstance(result, str), "null byte path returns string"
    except Exception as e:
        raise AssertionError(f"normalize raised on null byte path: {e}")

    # Very deeply nested /QAre/ prefix — only one level stripped
    assert n("/QAre/receiver.html") == "/receiver.html", "single /QAre/ stripped"
    # /QAre/QAre/... — only outer /QAre/ stripped, inner remains
    result2 = n("/QAre/QAre/receiver.html")
    # After stripping /QAre/ → /QAre/receiver.html — routes won't match, that's correct
    assert isinstance(result2, str), "/QAre/QAre path returns string"

    # Multiple consecutive slashes — all collapsed
    assert n("///receiver.html") == "/receiver.html", "triple slash collapsed"
    assert n("////jsqr.min.js") == "/jsqr.min.js", "quad slash collapsed"

    # Trailing slash only on paths longer than 1 char
    assert n("/") == "/", "root slash preserved"
    assert n("/receiver.html/") == "/receiver.html", "trailing slash stripped"

    print("  normalize: OK")


# ══════════════════════════════════════════════════════════════════════
# 6. ReceiverHandler.asset_for — security: pyodide traversal, etc.
# ══════════════════════════════════════════════════════════════════════

def test_asset_for_security():
    af = ReceiverHandler.asset_for

    # Path traversal attempts must all fall back to receiver.html
    traversal_paths = [
        "/../main.py",
        "/../app.py",
        "/../selfcheck.py",
        "/../../etc/passwd",
        "/%2e%2e/main.py",   # URL-encoded ..
        "/.%2e/app.py",
    ]
    for path in traversal_paths:
        result = af(path)
        assert result == "receiver.html", f"traversal {path!r} should give receiver.html, got {result!r}"

    # Pyodide paths are NOT in routes — do_GET handles them separately.
    # asset_for should fall back to receiver.html for /pyodide/* paths.
    pyodide_paths = [
        "/pyodide/pyodide.js",
        "/pyodide/pyodide.asm.wasm",
        "/pyodide/../../main.py",
    ]
    for path in pyodide_paths:
        result = af(path)
        assert result == "receiver.html", \
            f"pyodide path {path!r} should fall back via asset_for, got {result!r}"

    # Known runner.js must be served
    assert af("/runner.js") == "runner.js", "/runner.js must be served"
    assert af("/receiver-ui.js") == "receiver-ui.js", "/receiver-ui.js must be served"

    print("  asset_for security: OK")


# ══════════════════════════════════════════════════════════════════════
# 7. ReceiverHandler pyodide filename safety logic
# ══════════════════════════════════════════════════════════════════════

def test_pyodide_filename_safety():
    """Validate the filename safety logic used in do_GET for /pyodide/ paths.
    We replicate the guard: filename must be non-empty, no '/', no '..'.
    """
    def is_safe(filename):
        return bool(filename and "/" not in filename and ".." not in filename)

    # Safe filenames
    assert is_safe("pyodide.js"), "pyodide.js safe"
    assert is_safe("pyodide.asm.wasm"), "wasm safe"
    assert is_safe("python_stdlib.zip"), "zip safe"
    assert is_safe("pyodide-lock.json"), "json safe"
    assert is_safe("pyodide.asm.js"), "asm.js safe"

    # Unsafe: traversal
    assert not is_safe("../main.py"), "traversal rejected"
    assert not is_safe("../../etc/passwd"), "deep traversal rejected"
    assert not is_safe("subdir/file.js"), "subdirectory rejected"
    assert not is_safe(""), "empty string rejected"
    assert not is_safe("path/../other.js"), "embedded .. rejected"

    print("  pyodide filename safety: OK")


# ══════════════════════════════════════════════════════════════════════
# 7b. ReceiverHandler HTTP HEAD — runner.js probes pyodide with HEAD
# ══════════════════════════════════════════════════════════════════════

def test_pyodide_http_head():
    """HEAD must work for /pyodide/* and receiver assets; runner.js uses HEAD."""
    import http.server
    import threading
    import urllib.request

    class H(ReceiverHandler):
        root = ReceiverHandler.root

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{port}/pyodide/pyodide.js", method="HEAD")
        with urllib.request.urlopen(req, timeout=5) as r:
            assert r.status == 200, r.status
            assert "javascript" in r.headers.get("Content-Type", "")
            assert "immutable" in r.headers.get("Cache-Control", "")
            assert int(r.headers.get("Content-Length", "0")) > 0
            assert r.read() == b"", "HEAD must not include a body"

        req = urllib.request.Request(f"http://127.0.0.1:{port}/receiver-core.js", method="HEAD")
        with urllib.request.urlopen(req, timeout=5) as r:
            assert r.status == 200
            assert "javascript" in r.headers.get("Content-Type", "")
            assert r.read() == b""

        req = urllib.request.Request(f"http://127.0.0.1:{port}/pyodide/pyodide.js", method="GET")
        with urllib.request.urlopen(req, timeout=5) as r:
            data = r.read()
            assert r.status == 200
            assert len(data) == int(r.headers.get("Content-Length", "0"))
            assert len(data) > 1000
    finally:
        srv.shutdown()
        srv.server_close()
    print("  pyodide HTTP HEAD: OK")


# ══════════════════════════════════════════════════════════════════════
# 8. qr_image — scale invariant for various data lengths
# ══════════════════════════════════════════════════════════════════════

def test_qr_image_scale_invariant():
    import segno

    # Minimal 1-char string
    img_tiny = qr_image("A")
    qr_tiny = segno.make("A", error="L")
    modules_tiny = qr_tiny.symbol_size(scale=1, border=2)[0]
    assert img_tiny.width % modules_tiny == 0, "1-char: not whole-pixel multiple"
    assert img_tiny.width <= 340, "1-char: exceeds max_size"

    # 100-char string (small-medium QR)
    text_100 = "A" * 100
    img_100 = qr_image(text_100)
    qr_100 = segno.make(text_100, error="L")
    modules_100 = qr_100.symbol_size(scale=1, border=2)[0]
    assert img_100.width % modules_100 == 0, "100-char: not whole-pixel multiple"
    assert img_100.width <= 340, "100-char: exceeds max_size"

    # Exactly 500-char string (a DATA frame payload length)
    text_500 = "A" * 500
    img_500 = qr_image(text_500)
    qr_500 = segno.make(text_500, error="L")
    modules_500 = qr_500.symbol_size(scale=1, border=2)[0]
    assert img_500.width % modules_500 == 0, "500-char: not whole-pixel multiple"
    assert img_500.width <= 340, "500-char: exceeds max_size"

    # RGB mode (required for ImageTk)
    assert img_tiny.mode == "RGB", "image must be RGB"
    assert img_500.mode == "RGB", "image must be RGB"

    print("  qr_image scale invariant: OK")


# ══════════════════════════════════════════════════════════════════════
# 9. prepare_optical_data — chunking math
# ══════════════════════════════════════════════════════════════════════

def test_prepare_optical_data_chunking():
    """Verify that chunk count, indices, and META payload are correct
    for various file sizes without touching the GUI."""
    import tempfile

    class FakeRoot:
        def after(self, ms, cb): return 1
        def after_cancel(self, h): pass

    class FakeLabel:
        def config(self, **kw): pass

    class FakeButton:
        def config(self, **kw): pass

    class FakeFrame:
        def pack(self, **kw): pass
        def pack_propagate(self, v): pass

    # Construct a bare QROpticalSender without calling setup_ui (which needs Tk)
    sender = QROpticalSender.__new__(QROpticalSender)
    sender.root = FakeRoot()
    sender.lbl_info = FakeLabel()
    sender.lbl_status = FakeLabel()
    sender.btn_meta = FakeButton()
    sender.btn_stream = FakeButton()
    sender.btn_receiver = FakeButton()
    sender.lbl_qr = FakeLabel()
    sender.render_qr = lambda *a, **kw: None
    sender.chunk_size = 500
    sender.fps_delay = 100
    sender.is_streaming = False
    sender.stream_after = None
    sender.fps_started = time.monotonic()
    sender.fps_frames = 0
    sender.measured_fps = 0.0
    sender.chunks = []
    sender.meta_payload = ""
    sender.session_id = None
    sender.sha256_hash = None
    sender.current_idx = 0

    # Test with a known payload
    for size in [1, 499, 500, 501, 1000, 10000]:
        raw = bytes(range(256)) * (size // 256) + bytes(range(size % 256))
        expected_sha = hashlib.sha256(raw).hexdigest()
        import zlib as _zlib
        compressed = _zlib.compress(raw, level=6)
        expected_b64 = base64.b64encode(compressed).decode("utf-8")
        expected_chunks = (len(expected_b64) + 499) // 500  # ceil division

        with tempfile.NamedTemporaryFile(delete=False, suffix=".bin") as f:
            f.write(raw)
            fname = f.name

        try:
            sender.file_path = fname
            sender.prepare_optical_data()

            assert len(sender.chunks) == expected_chunks, \
                f"size={size}: expected {expected_chunks} chunks, got {len(sender.chunks)}"

            # Every chunk starts with the correct header
            for i, chunk in enumerate(sender.chunks):
                expected_prefix = f"DATA|{sender.session_id}|{i+1}|{expected_chunks}|"
                assert chunk.startswith(expected_prefix), \
                    f"size={size} chunk[{i}] wrong prefix: {chunk[:40]!r}"

            # META payload contains sha256 and correct total
            assert expected_sha in sender.meta_payload, \
                f"size={size}: sha not in META"
            assert f"|{expected_chunks}|" in sender.meta_payload, \
                f"size={size}: total_chunks not in META"

            # Reassembly: collect all base64 from chunks, decode, decompress
            import zlib as _zlib
            b64_parts = [c.split("|", 4)[4] for c in sender.chunks]
            compressed_bytes = base64.b64decode("".join(b64_parts))
            reassembled = _zlib.decompress(compressed_bytes)
            assert reassembled == raw, f"size={size}: reassembled bytes differ"

        finally:
            os.unlink(fname)

    print("  prepare_optical_data chunking: OK")


# ══════════════════════════════════════════════════════════════════════
# 10. stream_loop — index wrapping and render time clamping
# ══════════════════════════════════════════════════════════════════════

def test_stream_loop_index_wrap():
    """stream_loop must cycle current_idx back to 0 after the last chunk."""

    class FakeRoot:
        def __init__(self):
            self.delays = []
        def after(self, ms, cb):
            self.delays.append(ms)
            return len(self.delays)
        def after_cancel(self, h): pass

    class FakeLabel:
        def config(self, **kw): pass

    sender = QROpticalSender.__new__(QROpticalSender)
    sender.root = FakeRoot()
    sender.lbl_status = FakeLabel()
    sender.render_qr = lambda *a: None
    sender.chunks = ["CHUNK1", "CHUNK2", "CHUNK3"]
    sender.current_idx = 2  # Last chunk (0-indexed)
    sender.is_streaming = True
    sender.fps_delay = 100
    sender.fps_started = time.monotonic()
    sender.fps_frames = 0
    sender.measured_fps = 0.0
    sender.stream_after = None
    sender.stream_loop()
    # After processing index 2 (last), must wrap to 0
    assert sender.current_idx == 0, f"index should wrap to 0, got {sender.current_idx}"

    print("  stream_loop index wrap: OK")


def test_stream_loop_render_time_clamped():
    """If render_ms >= fps_delay, the scheduled delay must be at least 1 ms (not 0 or negative)."""

    class SlowFakeRoot:
        def __init__(self):
            self.delays = []
        def after(self, ms, cb):
            self.delays.append(ms)
            return len(self.delays)
        def after_cancel(self, h): pass

    class FakeLabel:
        def config(self, **kw): pass

    sender = QROpticalSender.__new__(QROpticalSender)
    sender.root = SlowFakeRoot()
    sender.lbl_status = FakeLabel()
    sender.chunks = ["DATA|1|1|1|AA=="]
    sender.current_idx = 0
    sender.is_streaming = True
    sender.fps_delay = 1  # Very short delay — render will exceed it
    sender.fps_started = time.monotonic()
    sender.fps_frames = 0
    sender.measured_fps = 0.0
    sender.stream_after = None

    # Make render_qr artificially slow (sleeps longer than fps_delay)
    def slow_render(data):
        time.sleep(0.05)  # 50 ms > fps_delay=1 ms
    sender.render_qr = slow_render

    sender.stream_loop()
    assert len(sender.root.delays) == 1, "should schedule exactly one callback"
    assert sender.root.delays[0] >= 1, \
        f"delay must be >= 1 ms even when render exceeds fps_delay, got {sender.root.delays[0]}"

    print("  stream_loop render time clamped: OK")


# ══════════════════════════════════════════════════════════════════════
# 11. RECEIVER_FILES completeness
# ══════════════════════════════════════════════════════════════════════

def test_receiver_files_on_disk():
    """Every file listed in RECEIVER_FILES must actually exist on disk."""
    base = os.path.dirname(os.path.abspath(__file__))
    for name in RECEIVER_FILES:
        path = os.path.join(base, name)
        assert os.path.isfile(path), f"RECEIVER_FILES lists {name!r} but file not found at {path}"
    print("  RECEIVER_FILES on disk: OK")


# ══════════════════════════════════════════════════════════════════════
# 12. META frame format produced by prepare_optical_data
# ══════════════════════════════════════════════════════════════════════

def test_meta_frame_format():
    """META frame must match the wire protocol: META|id|name|size|total|sha256."""
    import tempfile
    import re

    class FakeRoot:
        def after(self, ms, cb): return 1
        def after_cancel(self, h): pass

    class FakeLabel:
        def config(self, **kw): pass

    class FakeButton:
        def config(self, **kw): pass

    sender = QROpticalSender.__new__(QROpticalSender)
    sender.root = FakeRoot()
    sender.lbl_info = FakeLabel()
    sender.lbl_status = FakeLabel()
    sender.btn_meta = FakeButton()
    sender.btn_stream = FakeButton()
    sender.render_qr = lambda *a, **kw: None
    sender.chunk_size = 500
    sender.is_streaming = False
    sender.stream_after = None
    sender.fps_started = time.monotonic()
    sender.fps_frames = 0
    sender.measured_fps = 0.0
    sender.chunks = []
    sender.meta_payload = ""
    sender.session_id = None
    sender.sha256_hash = None
    sender.current_idx = 0

    raw = b"hello world test data"
    with tempfile.NamedTemporaryFile(delete=False, suffix=".txt",
                                     prefix="test_meta_") as f:
        f.write(raw)
        fname = f.name

    try:
        sender.file_path = fname
        sender.prepare_optical_data()

        meta = sender.meta_payload
        parts = meta.split("|")
        assert parts[0] == "META", f"first field must be META: {meta!r}"
        session_id = parts[1]
        # Session ID is now a 6-char lowercase hex string (16.7M possible values)
        import re as _re
        assert _re.fullmatch(r"[0-9a-f]{6}", session_id), \
            f"session_id must be 6-char hex: {session_id!r}"
        # Filename is at parts[2] (may contain | but not here)
        assert os.path.basename(fname) in meta, "filename in META"
        # Size
        assert str(len(raw)) in meta, "file size in META"
        # Compression flag is last field
        assert parts[-1] == "z", f"last field must be compression flag 'z', got {parts[-1]!r}"
        # SHA-256 is second-to-last — 64 hex chars
        sha_in_meta = parts[-2]
        assert _re.fullmatch(r"[0-9a-f]{64}", sha_in_meta), \
            f"SHA-256 must be 64 hex chars: {sha_in_meta!r}"
        # Verify sha matches actual file content (original, uncompressed)
        expected_sha = hashlib.sha256(raw).hexdigest()
        assert sha_in_meta == expected_sha, "SHA-256 must match raw file bytes"
    finally:
        os.unlink(fname)

    print("  META frame format: OK")


# ══════════════════════════════════════════════════════════════════════
# Run all
# ══════════════════════════════════════════════════════════════════════

def run():
    tests = [
        test_parse_ip4_address,
        test_first_ip,
        test_hotspot_command,
        test_receiver_url,
        test_normalize,
        test_asset_for_security,
        test_pyodide_filename_safety,
        test_pyodide_http_head,
        test_qr_image_scale_invariant,
        test_prepare_optical_data_chunking,
        test_stream_loop_index_wrap,
        test_stream_loop_render_time_clamped,
        test_receiver_files_on_disk,
        test_meta_frame_format,
    ]
    passed = 0
    failed = 0
    for t in tests:
        try:
            t()
            passed += 1
        except Exception as e:
            print(f"  FAIL {t.__name__}: {e}")
            failed += 1

    print(f"\n{passed} passed, {failed} failed")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    print("Running extended selfcheck…\n")
    run()
    print("\nextended selfcheck OK")
