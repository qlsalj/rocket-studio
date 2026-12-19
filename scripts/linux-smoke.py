"""Drive the actual Tauri WebKitGTK process. No IPC mocks or live subscriptions."""
import base64
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from urllib import request, error

mode = sys.argv[1]
shots = Path(os.environ["SHOTS"])
binary = str(Path("src-tauri/target/debug/rocket-studio").resolve())
storage = Path(os.environ["XDG_DATA_HOME"]) / "com.rocketstudio.app"
local = storage / "subscriptions.v1.enc"
url = "http://127.0.0.1:18765/testair.yaml"
names = ["剩余流量 120G / 300G", "2027-02-14 到期"] + [f"香港 IEPL {i:02} | 1x" for i in range(1, 8)]
fixture = ("proxies:\n" + "".join(
    "  - " + json.dumps({"name": n, "type": "ss", "server": "example.invalid", "port": 1234,
                        "cipher": "aes-128-gcm", "password": "fixture"}, ensure_ascii=False) + "\n"
    for n in names
)).encode()


class Handler(BaseHTTPRequestHandler):
    count = 0

    def do_GET(self):
        if self.path != "/testair.yaml":
            return self.send_error(404)
        Handler.count += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/yaml")
        self.send_header("Content-Length", str(len(fixture)))
        self.end_headers()
        self.wfile.write(fixture)


def api(path, data=None, method=None):
    raw = json.dumps(data).encode() if data is not None else None
    req = request.Request("http://127.0.0.1:19444" + path, raw,
                          {"Content-Type": "application/json"}, method=method)
    try:
        with request.urlopen(req, timeout=25) as response:
            return json.load(response)["value"]
    except error.HTTPError as exc:
        raise RuntimeError(exc.read().decode()[:400]) from exc


def wait(predicate, description, seconds=12):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(.2)
    raise AssertionError(description)


def js(script, *args):
    return api(session + "/execute/sync", {"script": script, "args": args})


def text():
    return js("return document.body.innerText")


def click(label):
    wait(lambda: js("""
       const el = [...document.querySelectorAll('button')].find(b => b.getClientRects().length && !b.disabled &&
         (b.getAttribute('aria-label') === arguments[0] || b.innerText.trim().startsWith(arguments[0])));
       if (!el) return false;
       el.click(); return true;
    """, label), "button " + label)


def fill(placeholder, value):
    wait(lambda: js("""
       const el = [...document.querySelectorAll('input')].find(x => x.placeholder === arguments[0]);
       if (!el) return false;
       el.focus();
       Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el, arguments[1]);
       el.dispatchEvent(new Event('input',{bubbles:true})); return true;
    """, placeholder, value), "input " + placeholder)


def capture(name):
    time.sleep(.4)
    path = shots / (mode + "-" + name + ".png")
    if mode in ("gnome", "restored"):
        # WebKit's screenshot command can block under Mutter's compositor.
        subprocess.run(["import", "-window", "root", str(path)], timeout=10, check=True)
    else:
        path.write_bytes(base64.b64decode(api(session + "/screenshot")))


@contextlib.contextmanager
def window():
    global session
    opts = {"webkitgtk:browserOptions": {"binary": binary, "args": []}}
    result = api("/session", {"capabilities": {"alwaysMatch": opts}})
    session = "/session/" + result["sessionId"]
    try:
        wait(lambda: "新建项目" in text() or "添加分流" in text(), "app ready")
        if mode in ("gnome", "restored"):
            subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "Rocket Studio", "windowactivate"],
                           timeout=5, check=False)
        yield
        for bad in ["打开项目失败", "DBus error", "钥匙串读取凭据:", "添加订阅失败"]:
            assert bad not in text(), bad
    except Exception:
        print("Visible UI", text()[:1000], flush=True)
        capture("failure")
        raise
    finally:
        api(session, method="DELETE")
        time.sleep(1)


def run():
    if mode in ("bare", "gnome"):
        with window():
            click("新建项目")
            click("添加订阅")
            fill("粘贴订阅链接", url)
            fill("订阅名称（可选）", "TestAir")
            click("保存链接并添加订阅")
            wait(lambda: Handler.count > 0 and "7 个节点" in text() and "TestAir" in text(), "added 7 nodes")
            wait(lambda: bool(list((storage / "projects").glob("*.rsproj.json"))), "saved")
            time.sleep(1)
            capture("added")
            if mode == "bare":
                assert local.stat().st_mode & 0o777 == 0o600
                assert url.encode() not in local.read_bytes()
            else:
                assert not local.exists()
    with window():
        if "添加分流" not in text():
            click("新项目")
        wait(lambda: "TestAir" in text() and "7 个节点" in text(), "reopened")
        if mode == "missing":
            wait(lambda: "链接未读取" in text(), "unreadable marker")
            click("TestAir")
            wait(lambda: "重试读取" in text(), "retry")
            capture("unreadable")
            return
        if mode == "restored":
            wait(lambda: not local.exists(), "migrated to keyring")
        assert "链接未读取" not in text()
        click("新项目")
        click("凭据存储设置")
        expected = "本机加密存储" if mode == "bare" else "系统钥匙串"
        wait(lambda: "当前位置 · " + expected in text(), expected)
        capture("storage")
        js("document.querySelector('dialog[open]').close()")
        start = Handler.count
        click("拓扑")
        click("更新订阅")
        wait(lambda: Handler.count > start, "refreshed with saved link")
        time.sleep(.7)
        click("分流")
        fill("测试域名或 IP", "www.example.org")
        wait(lambda: js("""return [...document.querySelectorAll('strong')].some(x => x.innerText.trim()==='直连')""")
             and "详情" in text(), "traffic test")
        capture("routing")
        assert "Ctrl K" in text()
        assert "⌘" not in text()
    print(mode, "passed", Handler.count, "fixture requests", flush=True)


with ThreadingHTTPServer(("127.0.0.1", 18765), Handler) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    driver = subprocess.Popen(["WebKitWebDriver", "--port=19444"])
    try:
        time.sleep(1)
        run()
    finally:
        driver.terminate()
        driver.wait(timeout=10)
        server.shutdown()
