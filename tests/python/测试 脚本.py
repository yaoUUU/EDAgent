import json
import os
from pathlib import Path
import signal
import sys
import time


def handle(payload):
    mode = payload.get("mode")
    if mode == "exit":
        sys.exit(9)
    if mode == "invalid":
        sys.stdout.buffer.write(b"{invalid")
        sys.exit(0)
    if mode == "log":
        print("extra", flush=True)
    if mode == "error":
        raise RuntimeError("secret traceback /private")
    if mode == "stderr":
        print("secret /private" * 2000, file=sys.stderr)
    if mode == "diagnostic":
        print("secret /private", file=sys.stderr)
    if mode == "stdout":
        print("汉" * 40000, flush=True)
    if mode in ("version", "id", "mixed", "status", "bad_error"):
        request = sys.modules["__main__"].request
        reply = {"protocolVersion": 2 if mode == "version" else 1,
                 "requestId": "wrong" if mode == "id" else request["requestId"],
                 "ok": True, "data": {}}
        if mode == "mixed":
            reply["error"] = {}
        if mode == "bad_error":
            reply.pop("data")
            reply.update(ok=False, error={"code": 7})
        print(json.dumps(reply))
        sys.exit(int(mode in ("status", "bad_error")))
    if mode == "slow":
        if os.name != "nt":
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        path = Path(payload["marker"])
        temporary = path.with_suffix(".tmp")
        temporary.write_text(str(os.getpid()), encoding="ascii")
        temporary.rename(path)
        time.sleep(1.8)
        path.with_suffix(".late").touch()
    return {"text": payload.get("text"), "pid": os.getpid(),
            "leak": any(k in os.environ for k in ("DEEPSEEK_API_KEY", "PRIVATE_TOKEN", "PYTHONPATH"))}
