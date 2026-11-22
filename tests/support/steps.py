"""Step definitions with Cucumber-style placeholders, registered with behave.

  {string}  a "double-quoted" string (str)       {int}    an integer (int)
  {float}   a number (float)                     {word}   one word without spaces (str)
  {size}    WxH or W×H (tuple of ints)           {any}    any text (str)
  {where}   "in …" / "on …": a section of the page (str)
  (s)       an optional "s" (image/images)

A step matches the definitions of its keyword first (And/But take the one before them), then those of the other
keywords, so a "Then" check can also serve as a "Given" precondition. When a step matches several definitions, one
without {any}/{where} wins over the generic ones: they are kept after the others, and behave takes the first match.
"""
import functools
import re

from behave.matchers import RegexMatcher
# The registry the runner uses (behave.step_registry.registry is replaced by a fresh one at startup).
from behave.runner import the_step_registry as registry

_PARAMS = {
    'string': (r'"((?:[^"\\]|\\.)*)"', lambda s: re.sub(r'\\(.)', r'\1', s)),
    'int': (r'(-?\d+)', int),
    'float': (r'(-?\d+(?:\.\d+)?)', float),
    'word': (r'(\S+)', str),
    'size': (r'(\d+\s*[x×]\s*\d+)', lambda s: tuple(int(v) for v in re.split(r'\s*[x×]\s*', s))),
    'any': (r'(.*?)', str),
    'where': (r'((?:in|on) .+?)', str),
}


def _compile(pattern):
    out, conv, i = '^', [], 0
    for m in re.finditer(r'\{(\w+)\}|\(s\)', pattern):
        out += re.escape(pattern[i:m.start()])
        if m.group(0) == '(s)':
            out += '(?:s)?'
        else:
            rx, fn = _PARAMS[m.group(1)]
            out += rx
            conv.append(fn)
        i = m.end()
    return out + re.escape(pattern[i:]) + '$', conv


def _matcher(pattern, fn, step_type):
    regex, conv = _compile(pattern)

    @functools.wraps(fn)   # behave then reports the step function's location, not this wrapper's
    def run(context, *args):
        fn(context, *(c(a) for c, a in zip(conv, args)))
    m = RegexMatcher(run, regex, step_type)
    m.generic = '{any}' in pattern or '{where}' in pattern
    return m


def _add(step_type, matcher):
    """Appends to behave's list for the step type, keeping the generic definitions after the specific ones."""
    lst = registry.steps[step_type]
    i = len(lst) if matcher.generic else next((k for k, m in enumerate(lst) if getattr(m, 'generic', False)), len(lst))
    lst.insert(i, matcher)


_fallbacks = {}   # pattern -> (function, matcher) of the any-keyword fallback


def _decorator(keyword):
    def deco(*patterns):
        def wrap(fn):
            for p in patterns:
                _add(keyword, _matcher(p, fn, keyword))
                # Any keyword's fallback, unless the pattern means different things per keyword.
                if p not in _fallbacks:
                    _fallbacks[p] = (fn, _matcher(p, fn, 'step'))
                    _add('step', _fallbacks[p][1])
                elif _fallbacks[p][0] is not fn and _fallbacks[p][1] in registry.steps['step']:
                    registry.steps['step'].remove(_fallbacks[p][1])
            return fn
        return wrap
    return deco


given, when, then = _decorator('given'), _decorator('when'), _decorator('then')


def rows(context, header=True):
    """The step's table as lists of cells; without `header` the first row counts as data too."""
    t = context.table
    if t is None:
        return []
    body = [list(r.cells) for r in t.rows]
    return body if header else [list(t.headings)] + body
