"""Helpers shared by the step definitions."""
import base64
import fnmatch
import json
import re

from support.steps import rows  # noqa: F401  (re-exported for the step modules)

TEST_PREFIX = 'ainvil-test/e2e'
GEN_TIMEOUT = 600   # seconds; a live server may be busy with other work


def lit(s):
    """A table/step value: JSON when it parses (numbers, true, "quoted", [..]), otherwise the text itself."""
    s = s.strip()
    try:
        return json.loads(s)
    except ValueError:
        return s


def scope_of(where):
    if not where:
        return None
    s = re.sub(r'^(?:in|on) ', '', where.strip())
    return s[1:-1] if len(s) > 1 and s[0] == s[-1] == '"' else s


# ---------- downloads ----------
def downloaded(ctx, pattern):
    for d in reversed(ctx.app.downloads()):
        if fnmatch.fnmatch(d['name'], pattern):
            return d
    raise AssertionError(f'No download named like "{pattern}". Downloads: {[d["name"] for d in ctx.app.downloads()]}')


def download_bytes(ctx, pattern):
    return base64.b64decode(downloaded(ctx, pattern)['b64'])


# ---------- the downloaded workflow ----------
def wf(ctx):
    if 'wf' not in ctx.vars:
        ctx.vars['wf'] = json.loads(download_bytes(ctx, '*-api.json'))
    return ctx.vars['wf']


def node(ctx, nid):
    a = wf(ctx)
    if str(nid) not in a:
        raise AssertionError(f'The workflow has no node {nid}: {sorted(a, key=lambda k: int(k) if k.isdigit() else 0)}')
    return a[str(nid)]


# ---------- generating ----------
def wait_idle(ctx, timeout=GEN_TIMEOUT):
    # The identical-job dialog waits for an answer, so it ends the wait instead of the timeout.
    ctx.app.wait('!(0, window.eval)("busy") || !document.querySelector("#dupDlg").hidden', timeout, 'The generation did not finish')
    if not ctx.app.ev('document.querySelector("#dupDlg").hidden'):
        raise AssertionError('The generation is waiting in the "Identical job" dialog: '
                             + ctx.app.ev('document.querySelector("#dupText").textContent'))


# ---------- test images ----------
def image_spec(name, size, **extra):
    """A test image made in the page: a gradient, or a fill with colored rectangles."""
    w, h = size
    typ = 'image/jpeg' if name.lower().endswith(('.jpg', '.jpeg')) else 'image/webp' if name.lower().endswith('.webp') else 'image/png'
    return {'w': w, 'h': h, 'name': name, 'gradient': True, 'type': typ, **extra}


def image_specs(ctx):
    """The step's | name | size | table as image specs."""
    out = []
    for name, size in rows(ctx):
        w, h = (int(v) for v in re.split(r'\s*[x×]\s*', size))
        out.append(image_spec(name, (w, h)))
    return out
