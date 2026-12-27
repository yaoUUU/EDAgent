import hashlib
import os


def handle(payload):
    size = 0
    digest = hashlib.sha256()
    header = b""
    with os.fdopen(3, "rb", buffering=0) as source:
        while block := source.read(min(65536, payload["size"] + 1 - size)):
            if not size:
                header = block[:5]
            size += len(block)
            if size > payload["size"]:
                raise ValueError()
            digest.update(block)
    pdf = header == b"%PDF-"
    return {"sizeBytes": size, "sha256": digest.hexdigest(),
            "hasPdfHeader": pdf, "detectedType": "pdf" if pdf else "unknown"}
