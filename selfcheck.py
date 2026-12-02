"""Self-check / regression tests for the QAre sender.

Run with:
    python selfcheck.py
or via main.py:
    python main.py --selfcheck
"""

import time

import segno

from app import (
    HOTSPOT_PASSWORD,
    HOTSPOT_SSID,
    ReceiverHandler,
    QROpticalSender,
    first_ip,
    hotspot_command,
    parse_ip4_address,
    qr_image,
    receiver_url,
)


def run():
    assert hotspot_command() == ["nmcli", "dev", "wifi", "hotspot", "ssid", HOTSPOT_SSID,
                                 "password", HOTSPOT_PASSWORD]
    assert hotspot_command("wlan0")[4:6] == ["ifname", "wlan0"]

    # receiver_url: exact URL, and its path must be a route the server actually serves.
    for ip in ("10.42.0.1", "192.168.0.113", "127.0.0.1"):
        url = receiver_url(ip)
        assert url == f"https://{ip}:8765/receiver.html", url
        assert ReceiverHandler.routes.get(url.split(":8765", 1)[1]) == "receiver.html", url

    # nmcli prints '10.42.0.1/24'; the phone must be sent to the AP IP, not the LAN client IP.
    assert parse_ip4_address("10.42.0.1/24") == "10.42.0.1"
    assert parse_ip4_address(" 192.168.0.113/24\n") == "192.168.0.113"
    assert parse_ip4_address("fe80::1/64") is None
    assert parse_ip4_address("not-an-ip") is None
    assert first_ip(["10.42.0.1/24", "192.168.0.113/24"]) == "10.42.0.1"
    assert first_ip(["127.0.0.1/8", "", "bad"]) is None
    assert first_ip([]) is None

    # Phone/browser path variants must all reach the receiver, not a 404.
    normalize = ReceiverHandler.normalize
    assert normalize("/receiver.html?x=1") == "/receiver.html"
    assert normalize("/receiver.html/") == "/receiver.html"
    assert normalize("//receiver.html") == "/receiver.html"
    assert normalize("/QAre/receiver.html") == "/receiver.html"
    assert normalize("/jsqr.min.js") == "/jsqr.min.js"
    for path in ("/", "", "/receiver.html", "/receiver.html?x=1", "/receiver.html/",
                 "/QAre/receiver.html", "/favicon.ico", "/typo.htm", "/../main.py"):
        assert ReceiverHandler.asset_for(path) == "receiver.html", path
    assert ReceiverHandler.asset_for("/receiver-core.js") == "receiver-core.js"
    assert ReceiverHandler.asset_for("/receiver-worker.js") == "receiver-worker.js"
    assert ReceiverHandler.asset_for("/jsqr.min.js") == "jsqr.min.js"

    # The receiver only serves static assets; /file must never expose the payload.
    assert "/file" not in ReceiverHandler.routes
    assert ReceiverHandler.asset_for("/file") == "receiver.html"

    # A 500-char DATA frame is a ~77-module QR: the old fixed 486->340 NEAREST
    # resize dropped modules, so chunks never decoded while META still did.
    meta_frame = f"META|1234|sample.txt|204800|410|{'a' * 64}"
    data_frame = f"DATA|1234|1|410|{'A' * 500}"
    for label, text in (("META", meta_frame), ("DATA", data_frame)):
        image = qr_image(text)
        modules = segno.make(text, error='L').symbol_size(scale=1, border=2)[0]
        assert image.width <= 340 and image.width % modules == 0, (label, image.width, modules)

    assert set(ReceiverHandler.routes.values()) == set(
        ("receiver.html", "receiver-core.js", "receiver-worker.js", "receiver-ui.js", "runner.js", "jsqr.min.js")
    )
    assert all(name != "main.py" for name in ReceiverHandler.routes.values())

    # stream_loop must keep the configured period (minus render time) and stop cleanly.
    class FakeRoot:
        def __init__(self):
            self.delays = []
            self.cancelled = []

        def after(self, ms, callback):
            self.delays.append(ms)
            return len(self.delays)

        def after_cancel(self, handle):
            self.cancelled.append(handle)

    class FakeLabel:
        def config(self, **kwargs):
            self.text = kwargs.get("text")

    sender = QROpticalSender.__new__(QROpticalSender)
    sender.root = FakeRoot()
    sender.lbl_status = FakeLabel()
    sender.render_qr = lambda data: None
    sender.chunks = ["DATA|1234|1|1|QQ=="]
    sender.current_idx = 0
    sender.is_streaming = True
    sender.fps_delay = 250
    sender.fps_started = time.monotonic()
    sender.fps_frames = 0
    sender.measured_fps = 0.0
    sender.stream_after = None
    sender.file_queue = []
    sender.stream_loop()
    assert 1 <= sender.root.delays[0] <= 250, sender.root.delays
    assert sender.stream_after == 1
    sender.cancel_stream_timer()
    assert sender.root.cancelled == [1] and sender.stream_after is None

    sender.chunks = []
    sender.is_streaming = True
    sender.stream_loop()
    assert sender.is_streaming is False

    print("selfcheck OK")


if __name__ == "__main__":
    run()
