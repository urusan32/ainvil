"""The ComfyUI server the scenarios run against, as seen by the step definitions.

LiveComfy is a real server (stdlib urllib). FakeComfy is fake_comfy.js inside the page, answering a made-up address;
its /object_info is tests/fixtures/object_info.json (see tests/tools/record_object_info.py). Both offer what the
steps check: the server version, combo options, queued prompt ids and whether an input file exists.
"""
import json
import os
import struct
import urllib.parse
import urllib.request
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
OBJECT_INFO = os.path.join(os.path.dirname(HERE), 'fixtures', 'object_info.json')
FAKE_URL = 'http://comfy.invalid:8188/'


def _options(oi, cls, inp):
    spec = oi[cls]['input']
    s = spec.get('required', {}).get(inp) or spec.get('optional', {}).get(inp)
    return s[0] if isinstance(s[0], list) else s[1].get('options', [])


class LiveComfy:
    live = True

    def __init__(self, base):
        self.url = base
        self._oi = None
        self.app = None

    def get(self, path, raw=False):
        with urllib.request.urlopen(self.url + path.lstrip('/'), timeout=60) as r:
            data = r.read()
        return data if raw else json.loads(data)

    def version(self):
        return self.get('system_stats')['system']['comfyui_version']

    def options(self, cls, inp):
        if self._oi is None:
            self._oi = self.get('object_info')
        return _options(self._oi, cls, inp)

    def queued_ids(self):
        q = self.get('queue')
        return {e[1] for e in q.get('queue_running', []) + q.get('queue_pending', [])}

    def exists(self, filename, subfolder='', type='input'):
        q = urllib.parse.urlencode({'filename': filename, 'subfolder': subfolder, 'type': type})
        try:
            self.get('view?' + q, raw=True)
            return True
        except Exception:
            return False


class FakeComfy:
    live = False
    url = FAKE_URL

    def __init__(self, ms_per_step=40):
        self.object_info = json.load(open(OBJECT_INFO))
        self.ms_per_step = ms_per_step
        self.app = None   # set per scenario: the fake lives in the page

    def init_script(self):
        cfg = {'base': self.url, 'objectInfo': self.object_info, 'msPerStep': self.ms_per_step}
        return f'window.__fakeComfyConfig = {json.dumps(cfg)};\n' + open(os.path.join(HERE, 'fake_comfy.js')).read()

    def version(self):
        return 'fake'

    def options(self, cls, inp):
        return _options(self.object_info, cls, inp)

    def queued_ids(self):
        return set(self.app.ev('__fake.queuedIds()'))

    def exists(self, filename, subfolder='', type='input'):
        return self.app.ev('__fake.has(args[0], args[1], args[2])', type, subfolder, filename)


# ---------- PNG helpers ----------
def png_with_text(png, chunks):
    """Adds tEXt chunks (key -> text) to a PNG, the way ComfyUI stores "prompt" and "workflow"."""
    out = png[:33]  # signature + IHDR
    for k, v in chunks.items():
        data = k.encode('latin1') + b'\0' + v.encode('latin1', 'replace')
        out += struct.pack('>I', len(data)) + b'tEXt' + data + struct.pack('>I', zlib.crc32(b'tEXt' + data) & 0xffffffff)
    return out + png[33:]


def tiny_png(w=8, h=8, rgb=(128, 128, 128)):
    raw = b''.join(b'\0' + bytes(rgb) * w for _ in range(h))

    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))
