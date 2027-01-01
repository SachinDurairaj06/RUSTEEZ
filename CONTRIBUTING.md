# Contributing

## Set up

```sh
npm install
npm run build
npm test
```

You need Node 22.18+, Python 3.9+ and stable Rust. Tests that need a missing tool are skipped and say so, so check for skips before you trust a green run.

- `npm run test:unit` takes a few seconds and compiles little.
- `npm run test:native` compiles real extensions.
- `npm run rusteez studio` serves the built Studio. `npm run dev` runs Vite for work on the interface, and passes API calls to it.

## Reporting a wrong port

Send the smallest function that shows it, the arguments, and both results. A port that returns something different from the original is the most serious kind of bug here.

## Changing the engine

1. Add the function to `test/fixtures/kernels.py`, `idioms.py`, `kernels.ts` or `idioms.ts`, with arguments in `CASES`. Include an empty input and one that raises.
2. Run `npm run test:native`. It calls the original and the port with your cases and with generated inputs, and compares them. Set `RUSTEEZ_FUZZ_SEED` to try other inputs.
3. If there is no exact translation, call `this.no("reason", line)`. Refusing is always better than guessing.

Change the speedup ranges in `inspect.ts` only together with a measurement in `docs/CALIBRATION.md`.

## Pull requests

Keep them to one topic, and run `npm run build && npm test` first. New dependencies need a good reason.
