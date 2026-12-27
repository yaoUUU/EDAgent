"""Only the runner supplies the absolute path of a registered script."""
import sys
import json
import os

request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
response = {"protocolVersion": 1, "requestId": request["requestId"]}


def fail(code):
    response.update(ok=False, error={"code": code, "message": "Execution failed"})
    print(json.dumps(response))
    sys.exit(1)


if request["protocolVersion"] != 1 or not isinstance(request["payload"], dict):
    fail("INVALID_REQUEST")
if sys.version_info < (3, 11):
    fail("UNSUPPORTED_VERSION")
if os.getpid() != request["pid"]:
    fail("UNSUPPORTED_LAUNCHER")

if len(sys.argv) == 1:
    response.update(ok=True, data={"version": list(sys.version_info[:3]),
                                   "virtual": sys.prefix != sys.base_prefix})
else:
    import runpy
    try:
        handler = runpy.run_path(sys.argv[1])["handle"]
        response.update(ok=True, data=handler(request["payload"]))
    except Exception:
        fail("SCRIPT_FAILED")

sys.stdout.buffer.write(json.dumps(response, ensure_ascii=False, allow_nan=False).encode("utf-8"))
