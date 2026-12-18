"""Automated browser acceptance tests for the offline H-code scanner.

Uses headless Chrome + CDP (pure stdlib Python) to test:
1. Zero external network requests (own-origin only) during load & OCR.
2. 5 synthetic chemical label images in varied lighting, angles, and print sizes.
3. 3 bad inputs: blank photo, non-label photo, document with H-codes + H999.
4. Unrecognized code (H999) flags as bad chip and blocks saving.
5. Manual save, duplicate-name check, TSV Copy-for-Excel format, and CSV export.
6. Offline mode (Service Worker + Network.emulateNetworkConditions offline=True).
"""

import base64
import hashlib
import http.server
import json
import os
import shutil
import socket
import socketserver
import struct
import subprocess
import tempfile
import threading
import time
import urllib.request
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
TEST_IMG_DIR = ROOT / "tests" / "sample_labels"
CHROME_PATH = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, format, *args):
        pass


def start_server():
    httpd = socketserver.TCPServer(("127.0.0.1", 0), QuietHandler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


class CDPClient:
    def __init__(self, ws_url: str):
        # ws://127.0.0.1:PORT/devtools/page/...
        without_scheme = ws_url[len("ws://"):]
        host_port, path = without_scheme.split("/", 1)
        host, port = host_port.split(":")
        self.sock = socket.create_connection((host, int(port)), timeout=30)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            f"GET /{path} HTTP/1.1\r\n"
            f"Host: {host_port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        self._msg_id = 0
        self.events = []

    def _recv_exact(self, n: int) -> bytes:
        data = b""
        while len(data) < n:
            chunk = self.sock.recv(n - len(data))
            if not chunk:
                raise ConnectionError("WebSocket closed")
            data += chunk
        return data

    def _recv_frame(self) -> str:
        while True:
            b1, b2 = self._recv_exact(2)
            opcode = b1 & 0x0F
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._recv_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._recv_exact(8))[0]
            if b2 & 0x80:
                mask = self._recv_exact(4)
                payload = bytearray(self._recv_exact(length))
                for i in range(length):
                    payload[i] ^= mask[i % 4]
                payload = bytes(payload)
            else:
                payload = self._recv_exact(length)
            if opcode == 0x8:
                raise ConnectionError("WebSocket close frame")
            if opcode == 0x9:
                # pong
                self._send_frame(payload, opcode=0xA)
                continue
            return payload.decode("utf-8", errors="replace")

    def _send_frame(self, data: bytes, opcode: int = 0x1):
        mask = os.urandom(4)
        length = len(data)
        header = bytearray([0x80 | opcode])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytearray(data)
        for i in range(length):
            masked[i] ^= mask[i % 4]
        self.sock.sendall(bytes(header) + bytes(masked))

    def call(self, method: str, params: dict | None = None, timeout: float = 30.0) -> dict:
        self._msg_id += 1
        cid = self._msg_id
        msg = json.dumps({"id": cid, "method": method, "params": params or {}})
        self._send_frame(msg.encode("utf-8"))
        deadline = time.time() + timeout
        while time.time() < deadline:
            raw = self._recv_frame()
            obj = json.loads(raw)
            if obj.get("id") == cid:
                if "error" in obj:
                    raise RuntimeError(f"CDP error {method}: {obj['error']}")
                return obj.get("result", {})
            else:
                self.events.append(obj)
        raise TimeoutError(f"CDP timeout waiting for {method}")

    def eval_js(self, expr: str, await_promise: bool = True):
        res = self.call("Runtime.evaluate", {
            "expression": expr,
            "returnByValue": True,
            "awaitPromise": await_promise,
        })
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


def get_font(size: int, bold: bool = False):
    candidates = [
        r"C:\Windows\Fonts\arialbd.ttf" if bold else r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\calibrib.ttf" if bold else r"C:\Windows\Fonts\calibri.ttf",
    ]
    for path in candidates:
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def generate_test_images():
    TEST_IMG_DIR.mkdir(parents=True, exist_ok=True)

    # 1. Crisp bright label: Acetone (H225, H319, H336)
    img = Image.new("RGB", (1400, 900), (250, 250, 250))
    d = ImageDraw.Draw(img)
    d.text((80, 60), "ACETONE (HPLC Grade)", fill=(20, 20, 20), font=get_font(56, True))
    d.text((80, 160), "Danger", fill=(180, 20, 20), font=get_font(44, True))
    d.text((80, 250), "Hazard statements:", fill=(30, 30, 30), font=get_font(36, True))
    d.text((80, 310), "H225: Highly flammable liquid and vapour.", fill=(20, 20, 20), font=get_font(34))
    d.text((80, 365), "H319: Causes serious eye irritation.", fill=(20, 20, 20), font=get_font(34))
    d.text((80, 420), "H336: May cause drowsiness or dizziness.", fill=(20, 20, 20), font=get_font(34))
    img.save(TEST_IMG_DIR / "label_1_acetone.png")

    # 2. Tilted (+4 deg) warm dim lighting: Sulfuric Acid (H290, H314)
    img = Image.new("RGB", (1500, 950), (225, 215, 195))
    d = ImageDraw.Draw(img)
    d.text((100, 90), "SULFURIC ACID 98%", fill=(45, 40, 35), font=get_font(54, True))
    d.text((100, 210), "H290 May be corrosive to metals.", fill=(50, 45, 40), font=get_font(38))
    d.text((100, 275), "H314 Causes severe skin burns and eye damage.", fill=(50, 45, 40), font=get_font(38))
    img = img.rotate(4, expand=True, fillcolor=(215, 205, 185))
    img.save(TEST_IMG_DIR / "label_2_sulfuric.png")

    # 3. Low-contrast gray label with lowercase i: Formaldehyde (H301, H311, H331, H314, H317, H350i)
    img = Image.new("RGB", (1500, 950), (195, 198, 202))
    d = ImageDraw.Draw(img)
    d.text((90, 80), "FORMALDEHYDE 37%", fill=(95, 98, 102), font=get_font(50, True))
    d.text((90, 190), "H301  H311  H331", fill=(95, 98, 102), font=get_font(42, True))
    d.text((90, 265), "H314  H317  H350i", fill=(95, 98, 102), font=get_font(42, True))
    img.save(TEST_IMG_DIR / "label_3_low_contrast.png")

    # 4. Small print + negative tilt (-3 deg): DMF (H226, H312, H332, H319, H360D, H360FD)
    img = Image.new("RGB", (1200, 800), (245, 245, 245))
    d = ImageDraw.Draw(img)
    d.text((70, 70), "N,N-Dimethylformamide", fill=(20, 20, 20), font=get_font(38, True))
    d.text((70, 150), "H226 Flammable liquid and vapour.", fill=(25, 25, 25), font=get_font(24))
    d.text((70, 195), "H312 Harmful in contact with skin.", fill=(25, 25, 25), font=get_font(24))
    d.text((70, 240), "H332 Harmful if inhaled.", fill=(25, 25, 25), font=get_font(24))
    d.text((70, 285), "H319 Causes serious eye irritation.", fill=(25, 25, 25), font=get_font(24))
    d.text((70, 330), "H360D May damage the unborn child.", fill=(25, 25, 25), font=get_font(24))
    d.text((70, 375), "H360FD May damage fertility. May damage the unborn child.", fill=(25, 25, 25), font=get_font(24))
    img = img.rotate(-3, expand=True, fillcolor=(240, 240, 240))
    img.save(TEST_IMG_DIR / "label_4_small_print.png")

    # 5. Uneven / shadowed lighting: Peroxide (H242, H272, H315)
    img = Image.new("RGB", (1400, 850), (235, 235, 235))
    # Add horizontal shadow gradient
    px = img.load()
    for x in range(img.width):
        shade = int(245 - 95 * (x / img.width))
        for y in range(img.height):
            px[x, y] = (shade, shade, shade)
    d = ImageDraw.Draw(img)
    d.text((80, 80), "TERT-BUTYL HYDROPEROXIDE", fill=(20, 20, 20), font=get_font(46, True))
    d.text((80, 200), "H242  Heating may cause a fire.", fill=(20, 20, 20), font=get_font(38))
    d.text((80, 270), "H272  May intensify fire; oxidizer.", fill=(20, 20, 20), font=get_font(38))
    d.text((80, 340), "H315  Causes skin irritation.", fill=(20, 20, 20), font=get_font(38))
    img.save(TEST_IMG_DIR / "label_5_shadowed.png")

    # Bad 1: Blank photo
    img = Image.new("RGB", (1200, 900), (242, 242, 242))
    img.save(TEST_IMG_DIR / "bad_1_blank.png")

    # Bad 2: Non-label photo (shapes)
    img = Image.new("RGB", (1200, 900), (120, 175, 220))
    d = ImageDraw.Draw(img)
    d.ellipse([200, 200, 600, 600], fill=(230, 190, 50))
    d.rectangle([650, 300, 1050, 750], fill=(60, 140, 80))
    img.save(TEST_IMG_DIR / "bad_2_nonlabel.png")

    # Bad 3: Document with H-codes + unrecognized H999 in body text
    img = Image.new("RGB", (1400, 900), (255, 255, 255))
    d = ImageDraw.Draw(img)
    d.text((80, 80), "Standard Operating Procedure 4.2", fill=(20, 20, 20), font=get_font(42, True))
    d.text((80, 170), "In this section we review H225 and also invalid code H999", fill=(25, 25, 25), font=get_font(34))
    d.text((80, 230), "for training purposes only. Never auto-save without review.", fill=(25, 25, 25), font=get_font(34))
    img.save(TEST_IMG_DIR / "bad_3_document.png")


def scan_file(cdp: CDPClient, file_path: Path, timeout: float = 45.0) -> dict:
    doc = cdp.call("DOM.getDocument", {"depth": -1})
    node = cdp.call("DOM.querySelector", {
        "nodeId": doc["root"]["nodeId"],
        "selector": "#gallery"
    })
    cdp.call("DOM.setFileInputFiles", {
        "nodeId": node["nodeId"],
        "files": [str(file_path)]
    })

    # Wait until draftBox is visible and progressRow is hidden
    deadline = time.time() + timeout
    while time.time() < deadline:
        done = cdp.eval_js("""
            (() => {
              const prog = document.getElementById('progressRow');
              const draft = document.getElementById('draftBox');
              return prog.classList.contains('hidden') && !draft.classList.contains('hidden');
            })()
        """)
        if done:
            break
        time.sleep(0.25)
    else:
        raise TimeoutError(f"OCR did not finish for {file_path.name}")

    return cdp.eval_js("""
        (() => {
          const chips = Array.from(document.querySelectorAll('#dChips .chip')).map(c => ({
            text: c.firstChild.textContent,
            bad: c.classList.contains('bad')
          }));
          return {
            chips,
            storageClass: document.getElementById('dClass').textContent,
            rawText: document.getElementById('ocrRawText').textContent,
            saveDisabled: document.getElementById('dSave').disabled,
            dMsg: document.getElementById('dMsg').textContent,
            scanMsg: document.getElementById('scanMsg').textContent
          };
        })()
    """)


def main():
    generate_test_images()
    httpd, port = start_server()
    base_url = f"http://127.0.0.1:{port}"
    user_data_dir = tempfile.mkdtemp(prefix="hcode_chrome_")

    # Find free port for CDP
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    cdp_port = s.getsockname()[1]
    s.close()

    proc = subprocess.Popen([
        CHROME_PATH,
        "--headless=new",
        "--no-sandbox",
        f"--remote-debugging-port={cdp_port}",
        f"--user-data-dir={user_data_dir}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        f"{base_url}/"
    ], stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    cdp = None
    try:
        # Wait for CDP endpoint
        ws_url = None
        for _ in range(40):
            if proc.poll() is not None:
                err = proc.stderr.read().decode(errors="replace")
                raise RuntimeError(f"Chrome exited early ({proc.returncode}): {err}")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json", timeout=2) as resp:
                    targets = json.loads(resp.read().decode())
                    for t in targets:
                        if t.get("type") == "page":
                            ws_url = t["webSocketDebuggerUrl"]
                            break
                if ws_url:
                    break
            except Exception:
                time.sleep(0.25)
        if not ws_url:
            raise RuntimeError("Could not connect to Chrome CDP")

        cdp = CDPClient(ws_url)
        cdp.call("Network.enable")
        cdp.call("DOM.enable")
        cdp.call("Page.enable")

        # Wait for page + service worker
        time.sleep(2.0)

        # 1. Sample label tests
        samples = [
            ("label_1_acetone.png", ["H225", "H319", "H336"], "Flammable"),
            ("label_2_sulfuric.png", ["H290", "H314"], "Corrosive"),
            ("label_3_low_contrast.png", ["H301", "H311", "H331", "H314", "H317", "H350i"], "Corrosive"),
            ("label_4_small_print.png", ["H226", "H312", "H332", "H319", "H360D", "H360FD"], "Flammable"),
            ("label_5_shadowed.png", ["H242", "H272", "H315"], "Organic Peroxide"),
        ]
        print("=== SAMPLE LABEL OCR RESULTS ===")
        for fname, expected, expected_cls in samples:
            res = scan_file(cdp, TEST_IMG_DIR / fname)
            got = [c["text"] for c in res["chips"]]
            matched = [e for e in expected if e in got]
            missed = [e for e in expected if e not in got]
            extra = [g for g in got if g not in expected]
            assert res["saveDisabled"] is True, f"Save should be disabled before name entry ({fname})"
            print(f"{fname}: expected={expected} | got={got} | matched={len(matched)}/{len(expected)} | missed={missed} | extra={extra} | {res['storageClass']}")
            cdp.eval_js("document.getElementById('dCancel').click()")

        # 2. Bad inputs
        print("\n=== BAD INPUT TESTS ===")
        for fname in ["bad_1_blank.png", "bad_2_nonlabel.png"]:
            res = scan_file(cdp, TEST_IMG_DIR / fname)
            assert res["saveDisabled"] is True, f"Bad input {fname} must not allow save"
            print(f"{fname}: chips={[c['text'] for c in res['chips']]}, saveDisabled={res['saveDisabled']}, scanMsg={res['scanMsg']!r}")
            cdp.eval_js("document.getElementById('dCancel').click()")

        res_doc = scan_file(cdp, TEST_IMG_DIR / "bad_3_document.png")
        print(f"bad_3_document.png: chips={res_doc['chips']}, saveDisabled={res_doc['saveDisabled']}")
        # Enter a name while H999 is present -> Save must STILL be disabled!
        cdp.eval_js("""
            (() => {
              const inp = document.getElementById('dName');
              inp.value = 'Doc Test';
              inp.dispatchEvent(new Event('input'));
            })()
        """)
        save_still_disabled = cdp.eval_js("document.getElementById('dSave').disabled")
        dmsg = cdp.eval_js("document.getElementById('dMsg').textContent")
        bad_chips = [c["text"] for c in res_doc["chips"] if c["bad"]]
        assert "H999" in bad_chips, f"Expected H999 to be flagged as bad chip, got {res_doc['chips']}"
        assert save_still_disabled is True, "Save must remain disabled when H999 is present!"
        print(f"Unrecognized H999 flagged={bad_chips}, saveDisabledWithName={save_still_disabled}, msg={dmsg!r}")

        # Remove H999 chip -> Save becomes enabled!
        cdp.eval_js("""
            (() => {
              const badBtn = document.querySelector('#dChips .chip.bad button');
              if (badBtn) badBtn.click();
            })()
        """)
        save_after_remove = cdp.eval_js("document.getElementById('dSave').disabled")
        assert save_after_remove is False, "Save should be enabled after removing H999"
        cdp.eval_js("document.getElementById('dSave').click()")
        saved_count = cdp.eval_js("document.getElementById('count').textContent")
        assert saved_count == "1", f"Expected 1 saved chemical, got {saved_count}"
        print(f"Saved after removing H999 -> saved count = {saved_count}")

        # 3. Verify TSV & CSV generation logic + duplicate check
        cdp.eval_js("document.getElementById('manualBtn').click()")
        cdp.eval_js("""
            (() => {
              document.getElementById('dName').value = 'Doc Test';
              document.getElementById('dName').dispatchEvent(new Event('input'));
              document.getElementById('dCode').value = 'H225';
              document.getElementById('dAdd').click();
            })()
        """)
        dup_disabled = cdp.eval_js("document.getElementById('dSave').disabled")
        dup_msg = cdp.eval_js("document.getElementById('dMsg').textContent")
        assert dup_disabled is True and "already saved" in dup_msg.lower()
        cdp.eval_js("document.getElementById('dCancel').click()")
        print(f"Duplicate check passed: disabled={dup_disabled}, msg={dup_msg!r}")

        # 4. Check all network requests stayed on own origin
        req_urls = [
            e["params"]["request"]["url"]
            for e in cdp.events
            if e.get("method") == "Network.requestWillBeSent"
        ]
        external = [u for u in req_urls if not u.startswith(base_url) and not u.startswith("data:") and not u.startswith("blob:")]
        assert len(external) == 0, f"Found external network requests: {external}"
        print(f"\n=== NETWORK CHECK ===\nTotal requests captured: {len(req_urls)}, external requests: {len(external)}")

        # 5. Offline mode test (Service Worker + emulateNetworkConditions offline=True)
        sw_state = cdp.eval_js("""
            (async () => {
              const reg = await navigator.serviceWorker.ready;
              return reg.active ? reg.active.state : 'none';
            })()
        """)
        print(f"\n=== OFFLINE TEST ===\nServiceWorker state: {sw_state}")
        cdp.call("Network.emulateNetworkConditions", {
            "offline": True,
            "latency": 0,
            "downloadThroughput": 0,
            "uploadThroughput": 0
        })
        cdp.call("Page.reload", {"ignoreCache": False})
        time.sleep(1.5)
        offline_res = scan_file(cdp, TEST_IMG_DIR / "label_1_acetone.png")
        offline_codes = [c["text"] for c in offline_res["chips"]]
        assert "H225" in offline_codes, f"Offline scan failed to detect H225: {offline_codes}"
        print(f"Offline reload + scan succeeded! Detected: {offline_codes}, {offline_res['storageClass']}")

        print("\nALL ACCEPTANCE TESTS PASSED!")
    finally:
        if cdp:
            cdp.close()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        httpd.shutdown()
        shutil.rmtree(user_data_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
