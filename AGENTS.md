# AGENTS.md

Scenes is a Windows desktop app (Electron, TypeScript, React) that lets a tabletop RPG game master show images and play audio for the current scene.

[requirements.md](requirements.md) is the source of truth for behaviour and design. Read the sections relevant to your task before writing code.

## Where to look

| Working on | Read |
| --- | --- |
| Anything (first time) | [1. Decisions](requirements.md#1-decisions), [2. Concepts](requirements.md#2-concepts) |
| A feature | The matching part of [3. Functional requirements](requirements.md#3-functional-requirements) |
| Performance or accessibility | [4. Quality targets](requirements.md#4-quality-targets) |
| Processes, rendering, audio, media access, security | [5. Architecture](requirements.md#5-architecture) |
| Saving, recovery, data model | [6. Savefile](requirements.md#6-savefile) |
| Tests | [7. Testing](requirements.md#7-testing) |
| What to build next | [8. Milestones](requirements.md#8-milestones) |

## Working rules

- "Must" is required for version 1; "should" may slip. Do not build anything listed as out of scope in section 1.3.
- Refer to requirements by ID (for example `PL-3`) in plans, tests and commit messages.
- If a request conflicts with the requirements, or they are unclear, ask instead of guessing.
- When a decision changes, update `requirements.md` in the same change. Do not copy its content here.

## Status

All six milestones are implemented. Still to be done by hand (see [7. Testing](requirements.md#7-testing)): two-screen use, unplugging a real screen, the 8-hour run, and updating an installed copy from a real release.

## Commands

| Command | Purpose |
| --- | --- |
| `npm install` | Set up. If Electron's binary is missing, run `node node_modules/electron/install.js` |
| `npm run dev` | Run with live reload |
| `npm run typecheck`, `npm run lint` | Static checks |
| `npm test` | Unit and savefile tests |
| `npm run test:e2e` | Builds, then drives the real app. Opens windows on your screen |
| `npm run test:perf` | Measures the targets in section 4 (about 4 minutes) |
| `npm run test:large` | Savefile over 4 GB. Needs about 15 GB of free space |
| `npm run dist` | Windows installer in `dist/` |

Set `SCENES_USER_DATA` to a folder to run with separate settings and recovery data. Updates are off outside the installed app, unless `SCENES_UPDATE_CONFIG` is the path of an `app-update.yml` file.

## Code layout

| Folder | Contents |
| --- | --- |
| `src/shared` | Data model and schema, variant and filter rules, shuffle, IPC types. No Electron or DOM |
| `src/main` | Windows, `media://`, importing, sessions and recovery. `savefile/` has no Electron imports, so tests run it directly |
| `src/renderer/stage` | Image crossfades, shared by the display window and the preview |
| `src/renderer/control` | React UI, project and live state, audio engine |

## Conventions

- Imports use the `.ts` extension and only erasable TypeScript syntax, because tests run some files directly in Node.
- All packages are dev dependencies: everything is bundled, and the installer contains no `node_modules`.
- Project edits go through `edit()` in `state/project.ts`, which provides undo. Live actions must not.
- A change to the saved data model needs a higher `FORMAT_VERSION` and a migration in `savefile/manifest.ts`.
