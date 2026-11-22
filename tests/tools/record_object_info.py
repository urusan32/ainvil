#!/usr/bin/env python3
"""Records tests/fixtures/object_info.json, the /object_info the fake ComfyUI serves, from a live server.

Only the node types Ainvil's workflows and tests use are kept, and the model file lists are replaced by the
workflows' default models plus TEST_FILES below, so the fixture doesn't depend on what is installed on the server. Run it again after
adding node types to the workflows or when ComfyUI changes a node's inputs:

  python3 tests/tools/record_object_info.py            # server from tests/settings.local.ini
  python3 tests/tools/record_object_info.py URL
"""
import glob
import json
import os
import sys
import urllib.request

TESTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(TESTS)
sys.path.insert(0, TESTS)

from support.settings import live_server_url  # noqa: E402

OUT = os.path.join(TESTS, 'fixtures', 'object_info.json')

# Node types Ainvil adds to prompts, or that the tests need besides the ones in workflows/.
EXTRA = ['CADS', 'ImageCompositeMasked', 'ImageScale', 'ImageUpscaleWithModel', 'LoadImage', 'PreviewImage',
         'RepeatImageBatch', 'RepeatLatentBatch', 'SaveImage', 'UpscaleModelLoader', 'LoraLoader', 'EmptyImage',
         'SetLatentNoiseMask']

# The files the fake server has: the models the workflows in workflows/ load by default, plus the ones scenarios
# name (keep this short: the live server needs them too).
LOADERS = {'UNETLoader': 'unet_name', 'CLIPLoader': 'clip_name', 'VAELoader': 'vae_name',
           'UpscaleModelLoader': 'model_name', 'LoraLoaderModelOnly': 'lora_name', 'LoraLoader': 'lora_name'}
TEST_FILES = {
    'UNETLoader': ['models/anima/anima_aestheticV11.safetensors'],
    'LoraLoaderModelOnly': ['models/anima/mine/bdl-AB10-01.safetensors', 'models/anima/mine/galena-AB10-01.safetensors'],
    'UpscaleModelLoader': ['models/OmniSR_X2_DIV2K.safetensors'],
}
TEST_FILES['LoraLoader'] = TEST_FILES['LoraLoaderModelOnly']


def workflow_files():
    """{loader type: [file names]} from the first widget of the loaders in workflows/ (LoRA templates excluded:
    Ainvil removes them when no LoRA is added)."""
    out = {cls: set(TEST_FILES.get(cls, [])) for cls in LOADERS}
    for f in glob.glob(os.path.join(ROOT, 'workflows', '*.json')):
        wf = json.load(open(f))
        for n in wf.get('nodes', []):
            if n['type'] in LOADERS and not n['type'].startswith('Lora') and n.get('widgets_values'):
                out[n['type']].add(n['widgets_values'][0])
    return {cls: sorted(files) for cls, files in out.items()}


def used_types():
    types = set(EXTRA)
    for f in glob.glob(os.path.join(ROOT, 'workflows', '*.json')) + glob.glob(os.path.join(TESTS, 'fixtures', '*-*.json')):
        wf = json.load(open(f))
        if isinstance(wf.get('nodes'), list):
            types.update(n['type'] for n in wf['nodes'])
        else:
            types.update(n['class_type'] for n in wf.values() if isinstance(n, dict) and 'class_type' in n)
    return types


def set_options(spec, inp, files):
    for sec in ('required', 'optional'):
        s = spec['input'].get(sec, {}).get(inp)
        if s is None:
            continue
        if isinstance(s[0], list):
            s[0] = list(files)
        else:
            s[1]['options'] = list(files)
        return
    raise SystemExit(f'{inp} is not an input of the recorded node type')


def main():
    base = live_server_url(sys.argv[1] if len(sys.argv) > 1 else None)
    with urllib.request.urlopen(base + 'object_info', timeout=120) as r:
        oi = json.load(r)
    keep = {k: v for k, v in sorted(oi.items()) if k in used_types()}
    for cls, files in workflow_files().items():
        if cls in keep:
            set_options(keep[cls], LOADERS[cls], files)
    set_options(keep['LoadImage'], 'image', [])
    missing = sorted(t for t in used_types() if t not in oi)
    with open(OUT, 'w') as f:
        json.dump(keep, f, indent=1, sort_keys=True)
        f.write('\n')
    print(f'Wrote {len(keep)} node types to {os.path.relpath(OUT, ROOT)}'
          + (f'; not on the server (left out): {", ".join(missing)}' if missing else ''))


if __name__ == '__main__':
    main()
