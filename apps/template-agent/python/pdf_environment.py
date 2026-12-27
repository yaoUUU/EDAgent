"""Preflight only. No package installation inside the Runner."""
import importlib.util
import sys
import sysconfig


def handle(payload):
    try:
        import pdfplumber
        version = pdfplumber.__version__
    except (ImportError, OSError):
        version = None
    return {"version": version, "prefix": sys.prefix, "virtual": sys.prefix != sys.base_prefix,
            "site": sysconfig.get_path("purelib"), "pip": importlib.util.find_spec("pip") is not None}
