# Ainvil end-to-end tests

Integration tests that drive the real `index.html` in Firefox. The scenarios are written in Gherkin
(`features/*.feature`) so they can be read and audited without reading code; the step definitions that carry them
out are in `features/steps/`. They run with [behave](https://behave.readthedocs.io/) and
[Playwright](https://playwright.dev/python/).

By default they run against a **fake ComfyUI** inside the page, so they need no server and nothing they do leaves
the browser. The same scenarios also run against a **live** ComfyUI server.

## Setup

```sh
python3 -m venv tests/.venv
tests/.venv/bin/pip install -r tests/requirements.txt
tests/.venv/bin/playwright install firefox      # Playwright's own Firefox build, in ~/.cache/ms-playwright
```

For live runs, also tell the tests where your server is. The address stays out of the repository:

```sh
cp tests/settings.example.ini tests/settings.local.ini   # git-ignored
# then edit [server] url in tests/settings.local.ini
```

`AINVIL_TEST_SERVER=URL` or `-D server=URL` override the file.

## Running

```sh
tests/.venv/bin/behave tests/features                              # everything, fake server (about 4 minutes)
tests/.venv/bin/behave tests/features/stash.feature                # one feature
tests/.venv/bin/behave tests/features/stash.feature:61             # one scenario (its line number)
tests/.venv/bin/behave tests/features -n focused                   # scenarios whose name matches "focused"
tests/.venv/bin/behave tests/features --stop -f progress           # stop at the first failure, compact output
tests/.venv/bin/behave tests/features --dry-run                    # check that every step is defined
tests/.venv/bin/behave tests/features -D headed                    # watch it in a Firefox window
tests/.venv/bin/behave tests/features -D coverage                  # also list the functions of index.html no scenario ran

tests/.venv/bin/behave tests/features -D comfy=live                # against the live server (about 10 minutes)
tests/.venv/bin/behave tests/features -D comfy=live --tags 'not @gpu'   # live, without generating images
```

A failing scenario prints the step that failed and why, and saves a screenshot to
`tests/.out/<feature>-<line>.png`. `tests/.out/` also holds the coverage copy of the page; it is git-ignored.

## The fake ComfyUI

`support/fake_comfy.js` is added to the page before Ainvil's script runs. It answers `fetch()` and WebSocket
connections to `http://comfy.invalid:8188/` (the address the scenarios configure) and leaves every other URL
alone. It implements the API Ainvil uses: `system_stats`, `object_info`, `prompt` (with ComfyUI-style validation
errors), `queue`, `interrupt`, `history`, `view`, `upload/image` and `upload/mask`, and the WebSocket's status,
progress and binary preview messages.

Prompts run one at a time. A small executor computes the images for the node types Ainvil's workflows use (load,
scale, model upscale, encode / sample / decode, repeat, composite through a mask, save), so image sizes, batches,
seeds and Focused inpainting's paste-back are real results. KSampler takes 40 ms per step per 512×512 image and
draws a seeded checkerboard instead of a picture. The fake's files and history last until the page reloads.

Its `/object_info` is `fixtures/object_info.json`: the node types the workflows and tests use, recorded from a
real server. Its model lists are only the workflows' default models plus `TEST_FILES`, so it doesn't depend on
what is installed there. Record it again
after adding node types to the workflows or when ComfyUI changes a node's inputs:

```sh
python3 tests/tools/record_object_info.py        # uses tests/settings.local.ini
```

## Live runs on a shared server

- Every queued Generate prompt must contain `safe,`, and every Save Image node must save under `ainvil-test/`.
  A guard installed into the page refuses any other prompt before it reaches ComfyUI, so a mistake in a
  scenario fails the test instead of generating. (`Given test outputs go to the "ainvil-test" folder` sets the
  Filename prefix parameters to `ainvil-test/e2e/…`.)
- LoRAs are only used in scenarios that build workflows, never in generations.
- Nothing is ever deleted, on the server or locally. Uploads land in the server's `input/ainvil/` like any
  Ainvil upload.
- Generations are tiny (256×256, 4 steps) except where a scenario needs time to press Skip or Cancel.
- The server needs the models the workflows in `workflows/` load by default, the few more the scenarios name
  (`TEST_FILES` in `tools/record_object_info.py`: one more Anima model, two LoRAs and an OmniSR upscale model) and
  the comfyui-cads extension, and it must run with `--enable-cors-header` (and `--preview-method auto` for the
  live preview scenario). Other models on the server don't matter: scenarios check that a list has or lacks
  certain entries, never its exact contents.

## Tags

| Tag          | Meaning |
|--------------|---------|
| `@gpu`       | Generates images (on a live server, a few seconds each). |
| `@js-errors` | The scenario expects the page to log uncaught errors; otherwise any uncaught error fails the scenario. |

Tag expressions are behave's: `--tags '@gpu'`, `--tags 'not @gpu'`, `--tags '@gpu and not @js-errors'`.

## How it works

- `features/environment.py` starts one Firefox for the run and gives every scenario a fresh browser context, so
  each starts from empty localStorage and Image Stash with the built-in configuration pointed at the test server.
- `support/app.py` wraps the page: `js()` runs code in the page's global scope (so the app's `gen`, `config`,
  `input`, … are visible), `wait()` polls in the page.
- `support/page_helpers.js` is installed into the page after every load as `window.__t`. It records toasts,
  downloads (with their content, instead of saving files), confirmation dialogs and uncaught errors, and
  simulates file pickers, drag and drop of files, paste, and canvas strokes. It also finds buttons and fields the
  way a user does, by their visible text or label, optionally inside a named section.
- Layout drags use real mouse actions; painting on the mask and image editors uses pointer events at image-pixel
  coordinates.
- `support/comfy.py` is what the steps ask the server (version, combo options, queued prompts, uploaded files),
  for the fake or the live one, and builds PNGs with ComfyUI-style `prompt`/`workflow` text chunks.
- `-D coverage` runs an instrumented copy of the page in which every named function counts its calls, and lists
  the functions no scenario reached.

## Writing scenarios

Steps refer to the page the way the README does: buttons by their text, fields by their label, sections by
their heading.

```gherkin
When I click "Generate Workflow"
When I click "Clear" in the Output Gallery          # "in …" names a section when the text isn't unique
When I set "Seed" in Generation Parameters to "42"
When I fill in
  | Prompt                        | safe, a cat |
  | Width                         | 512         |
  | Seed in Generation Parameters | 7           |   # "<field> in <section>"
Then "Steps" shows "30"
Then the "Skip" button is hidden
Then a toast says "Seed set to 3002"
When I expand "txt2img of Anima"                    # "X of Y": section X inside section Y
```

Section names are the headings (`Main`, `Input Parameters`, `Custom Workflows (Extras)`, a functional workflow's
name, …) plus a few fixed ones: `the mask editor`, `the image editor`, `the viewer`, `the History`,
`the Image Stash`, `the jobs dialog`, `the layout bar`, `the image column`, `the mask column`, `Extras`,
`the Extras output`.

Workflow checks read the API prompt from the last "Generate Workflow" download:

```gherkin
When I download the workflow
Then the workflow sets
  | node | input | value   |
  | 19   | steps | 12      |
  | 11   | text  | "safe," |                 # values are JSON; /regex/ matches strings
And the sampler's model comes from "CADS ← LoRA bdl-AB10-01.safetensors ×0.8 ← UNETLoader"
```

`<test server>` in a table value or a configuration doc string stands for the test server's address.

Step definitions use `given` / `when` / `then` from `support/steps.py`, whose patterns take `{string}`, `{int}`,
`{float}`, `{word}`, `{size}` (`320×240`), `{any}` and `{where}` (`in …`). A step matches the definitions of its
keyword first, then those of the others; specific definitions win over the generic `{any}`/`{where}` ones.
Test images are made in the page (a gradient, or flat colors with rectangles) from their name and size, e.g.
`Given an input image "photo.png" of 320×240 pixels`. Every scenario has to pass against both the fake and a
live server. Don't check a server list's exact contents (models, LoRAs, upscale models): check that it lists or
doesn't list particular entries, so adding models to the server can't break a scenario. A model a new scenario
needs goes in `TEST_FILES`; then record the fixture again.

`fixtures/` holds workflow files used by the scenarios and the fake's `object_info.json`;
`fixtures/make_fixtures.py` rebuilds the derived workflows from `workflows/txt2img-minworkflow.json`.
