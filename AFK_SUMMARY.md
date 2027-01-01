# RUSTEZ: handoff

The project is complete, tested and committed locally on `main`. Nothing was pushed or published.

## Start it

```powershell
npm start
```

This builds the app and opens the Studio at http://localhost:4747. Press **Race it** on a demo. From the command line:

```powershell
npm run rustez scan ml-pipeline
npm run rustez bench log-analytics
npm run rustez -- rustify ml-pipeline -c clean_text -o out --check
npm run rustez -- promote access-report -o out --check
```

## What works

| Part | State |
|---|---|
| Scanner | Folder, paste, upload, Git URL and demos. Python through `ast`, JS and TS through Babel |
| Inspector | Category, severity, priority, expected range, effort and reason, plus the call graph |
| Rustify | PyO3 and NAPI-RS crates, side-by-side view, drop-in patch, `cargo check`, download |
| Whole project | Readiness score, dependency map, Cargo project with `README_MIGRATION.md` |
| Benchmark Arena | 17 demo cases and your own input. Results are compared before anything is timed |
| AI providers | Claude, OpenAI and Ollama, with a repair loop driven by compiler errors |

The engine is one Node package with a command line tool and a local web Studio. See [ARCHITECTURE.md](ARCHITECTURE.md), and [BUILD_LOG.md](BUILD_LOG.md) for decisions and bugs.

## Checks on the final code

```text
npm run build        ok (type check of the engine and the web app, production bundle)
npm run test:unit    17 passed, 0 failed
npm run test:native   6 passed, 0 failed, 0 skipped
npm audit            0 vulnerabilities in the runtime dependencies
Real repositories    axios, click, jinja, lodash, markupsafe, minbpe, requests, slugify:
                     scanned and promoted, every crate passes cargo check
Clean clone          npm ci, build and one benchmark with an empty cache: ok
Browser              all five tabs, desktop and 375 px, no script errors
```

Best benchmark: k-means, 183 ms in Python and 0.82 ms in Rust (223×). Typical text and dictionary code gains 2–5×, TypeScript 2–3×. One demo is slower in Rust (0.1×), on purpose.

## Know before you publish

- **Most code of large libraries is refused.** The built-in engine ports about 1% of the functions in click, jinja or requests. It is made for hot, algorithmic functions.
- **No AI provider was tested for real.** There was no key and Ollama was not running. The OpenAI and Ollama paths passed against a stand-in server. The Claude path has only been type-checked.
- **CI has not run.** The workflow covers Linux, macOS and Windows, but only Windows was tested here.
- **WebAssembly is not included.** The target is not installed on this machine, so it is on the roadmap.
- **Your commits carry the email from your Git settings**, and pushing makes it public. GitHub offers a private address under Settings, Emails.
- `CODE_OF_CONDUCT.md` sends reports to your GitHub profile. Add a contact address if you want one.

## Put it on GitHub

Run these in this folder. The first is only needed if you are not signed in.

```powershell
gh auth login
```

```powershell
gh repo create rustez --public --source . --remote origin --description "Find the slow parts of your Python or TypeScript, port them to Rust, and prove the speedup."
```

```powershell
git push -u origin main
```
