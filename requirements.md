# Scenes: Requirements and Design

A Windows desktop app for game masters. It shows a picture and plays audio for the current scene, and moves smoothly from one scene to the next. The GM works in a **control window**; the players see a **display window**, usually fullscreen on a second screen or TV.

"Must" marks version 1 requirements. "Should" marks things that may slip past version 1.

## 1. Decisions

### 1.1 Chosen by the project owner

| Topic | Decision |
| --- | --- |
| Primary use | Tabletop RPG, live and manually controlled |
| Platform | Windows |
| Stack | Electron, TypeScript, React |
| Savefile | One ZIP container holding a JSON manifest and all media |
| Savefile size | Any size, so nothing may require loading the whole file into memory |
| Saving | Explicit save, with automatic crash recovery |
| Global parameters | User-defined, each with a list of named values |
| Variant selection | Most specific match, otherwise the scene's default |
| Parameters and audio | Can adjust the audio filter |
| Scene switching | One click goes live immediately |
| Audio on a scene change | Keep the current track if it fits the new scene, otherwise crossfade |
| Audio filter | Three tag lists: all of, any of, none of |
| No matching audio | Fade out and warn in the control window |
| Shuffle history | Shared by all scenes, not kept between sessions |
| Audio layers | Audio tracks, one-shot sound effects |
| Image fit | Fill the screen, cropping around a focal point; overridable per scene |
| Visual transition | Crossfade with adjustable duration |
| Scene organisation | Folders plus search |
| Updates | Every successful default-branch build, from public GitHub releases; checked at startup unless turned off |

### 1.2 Confirmed assumptions

The project owner confirmed these before implementation started.

1. Editing the live scene does not change the display until the GM presses **Update live** (section 3.6).
2. Opening a savefile starts with a black display, no audio, and every parameter at its default value.
3. An empty audio filter matches every track. A scene that should have no audio uses a separate "No audio" setting.
4. Closing the control window quits the app. Closing the display window does not.
5. The savefile extension is `.scenes`.

### 1.3 Out of scope for version 1

Video or animated backgrounds, battle maps and tokens, streaming services, remote or phone control, online play, several projects open at once, transitions other than crossfade, macOS and Linux.

## 2. Concepts

- **Project**: everything in one savefile.
- **Scene**: a name, images, an audio filter and pinned sound effects.
- **Parameter**: a project-wide setting with named values, such as `Time: day, dusk, night` or `Weather: clear, rain`. Exactly one value is active at a time.
- **Variant**: an alternative image used when its conditions match the active parameter values.
- **Tag**: a label on audio tracks, such as `calm`, `combat` or `eerie`.
- **Live scene**: the scene currently shown to the players.

## 3. Functional requirements

### 3.1 Scenes

- **SC-1** The GM must be able to create, rename, duplicate, move and delete scenes.
- **SC-2** Scenes must be organised in nestable folders and be searchable by name.
- **SC-3** A scene may have one default image and any number of image variants. If the chosen variant's image is missing or damaged, the default image is used. A scene with no usable image shows black.
- **SC-5** A scene must have either an audio filter or the "No audio" setting.
- **SC-6** A scene may override the image fit and the fade durations.
- **SC-7** Each image must have a focal point, set by clicking on it and centred by default.

### 3.2 Parameters and variants

- **PA-1** The GM must be able to create, rename, reorder and delete parameters and their values, and choose each parameter's default value.
- **PA-2** All parameters must be visible and changeable with one click while running a game.
- **PA-3** Changing a parameter must update the live scene using the same transitions as a scene change.
- **PA-4** A variant's conditions list one or more accepted values for one or more parameters, for example `Time is dusk or night` and `Weather is rain`.

**Choosing a variant.** These rules apply to image variants:

1. Keep the variants whose conditions are all met.
2. Prefer the one that constrains the most parameters.
3. On a tie, prefer the one that constrains the parameter highest in the project's parameter list, then compare the next parameter, and so on.
4. If still tied, use the first in the scene's variant list.
5. If nothing matches, use the scene's default.

Example with `Time = night` and `Weather = rain`, where Time is listed first:

| Variant conditions | Result |
| --- | --- |
| Time = night, Weather = rain | Chosen if present (two parameters) |
| Time = night | Chosen if the first is absent (tie won by parameter order) |
| Weather = rain | Chosen if both above are absent |
| Time = day | Never matches |

- **PA-5** The scene editor must let the GM try parameter values and see which variant would be chosen, without affecting the live scene.
- **PA-6** Deleting a parameter value must first list the variants and audio rules that use it. If a condition is left with no accepted values, that variant or rule becomes inactive and is flagged. It must never silently become unconditional.

### 3.3 Audio library and tags

- **MU-1** The GM must be able to import tracks by file picker or drag and drop, including several at once.
- **MU-2** Title and artist must be read from file metadata when available, with the file name as fallback, and must be editable.
- **MU-3** A track can have any number of tags. Tags are case-insensitive and trimmed.
- **MU-4** The GM must be able to add or remove tags on several selected tracks at once.
- **MU-5** The GM must be able to rename, merge and delete tags. Filters update accordingly, and deletion first shows where the tag is used.
- **MU-6** The library must be searchable by title and artist, filterable by tag, and able to show untagged tracks.
- **MU-7** Each track must have a volume adjustment to even out loud and quiet files.
- **MU-10** A **Normalize** button should set the volume adjustment of the selected tracks, or of all tracks if none are selected, so that each plays at -18 LUFS (ITU-R BS.1770). A boost must not push a track's loudest sample past full scale, and the result stays within the range of the volume control. Silent tracks are left unchanged. It is one undo step, can be cancelled, and must not load a whole track into memory.
- **MU-11** The library must show a warning on each unused track: one that fits no scene's audio filter for any combination of parameter values. Playing a track by hand does not make it used.

**Scene filter.** A track fits when it has every tag in *all of*, at least one tag in *any of*, and no tag in *none of*. An empty list adds no restriction.

**Parameter rules.** A scene can have rules such as `when Time is night, also require eerie`. Each rule has conditions like those of a variant, plus tags to add to the three lists. Every rule that matches is applied, on top of the scene's filter.

- **MU-8** The filter editor must show how many tracks fit, and list them, for the parameter values being tried.
- **MU-9** The editor must warn when a combination can never match, for example when a tag is in both *all of* and *none of*.

### 3.4 Audio playback and smart shuffle

- **PL-1** When the scene or a parameter changes, the current track continues if it fits the new filter. Otherwise it crossfades to a newly picked track.
- **PL-2** A new track is picked only once changes have settled for 300 ms, so clicking quickly through scenes does not use up tracks. The old track starts fading at once, together with the image (TR-3), and comes back if the GM returns to a scene it fits before it is gone. No track is picked while audio is paused or stopped.
- **PL-3** A track that ends crossfades into the next pick. The fade is shortened for very short tracks.
- **PL-4** If no track fits, the audio fades out and the control window shows a persistent warning. Audio resumes once a scene, parameter or tag change makes a track fit.
- **PL-5** The GM must be able to pause, resume, skip, and play a specific track. A specific track plays even if it does not fit the filter; shuffle resumes when it ends or at the next change that requires a pick. A change that leaves the effective filter the same does not.

**Shuffle algorithm.** The history records the order in which tracks started in this session, across all scenes. It is cleared when the app closes or another project opens. To pick from the `n` tracks that fit:

1. Sort them from most to least recently started. Tracks not yet played count as least recent.
2. Exclude the most recently started `floor(n / 2)` tracks, counting only those already played.
3. Give each remaining track a rank: 1 for the most recent of the `n`, up to `n` for the least recent. All unplayed tracks get rank `n`.
4. Pick at random, weighted by rank squared.

For a fixed set of fitting tracks this guarantees:

- With two or more tracks, the same track never plays twice in a row.
- At least `floor(n / 2)` other tracks play before one repeats.
- Tracks not heard for longest are favoured, but the order stays unpredictable.

With a single fitting track, it repeats. A track counts as played when it starts, even if it is skipped.

### 3.5 Sound effects and volumes

- **AU-3** Sound effects live on a project-wide board. A scene can pin effects, which are shown first and triggered with keys 1 to 9.
- **AU-4** Effects can overlap each other. A "stop effects" button ends all of them.
- **AU-5** There must be separate volume and mute controls for master, audio and effects.
- **AU-6** The GM should be able to choose the audio output device.

### 3.6 Transitions

- **TR-1** Switching scenes must crossfade directly from the old image to the new one, with no black flash or dip in brightness.
- **TR-2** The new image must be fully decoded before its fade begins.
- **TR-3** Image and audio transitions caused by the same action must start together. If the image is not ready within 500 ms, audio starts without it.
- **TR-4** Switching during a transition must continue smoothly from what is currently visible and audible. The latest choice wins.
- **TR-5** Defaults are 2 seconds for images and 3 seconds for audio. Both are adjustable per project and per scene; 0 means an instant cut.
- **TR-6** If the resolved image is unchanged, the display must not transition.
- **TR-7** Edits to the live scene must not interrupt the game. The control window shows **Update live** when the live scene has unapplied changes. Going live again or changing a parameter also applies them.

### 3.7 Control window

- **CW-1** The live view must show, without changing tabs:
  - parameters
  - scene folders, search and scene thumbnails
  - a preview of what the players see
  - the current track with its controls
  - pinned effects and volumes
- **CW-2** Clicking a scene thumbnail makes it live immediately. Editing is a separate, clearly distinct action, so the GM cannot go live by accident while editing.
- **CW-3** **Blackout** fades the display to black while audio continues. **Stop audio** fades out all sound. Both are toggles.
- **CW-4** Separate views must exist for editing scenes, the audio library, effects, and project settings.
- **CW-5** Undo and redo must cover project edits, but not live actions such as switching scenes.

| Key | Action |
| --- | --- |
| Ctrl+S / Ctrl+Shift+S | Save / Save as |
| Ctrl+Z / Ctrl+Y | Undo / redo |
| Ctrl+F | Search scenes |
| Space | Pause or resume audio |
| N | Next track |
| B | Blackout |
| 1 to 9 | Pinned effects |
| F11 | Toggle display fullscreen |

Single-key shortcuts are ignored while typing in a text field.

```text
+--------------------------------------------------------------+
| Live | Scenes | Audio | Effects | Settings     Project * Save |
| Time: [Day][Dusk][NIGHT]     Weather: [CLEAR][Rain]           |
+-----------+-------------------------------+------------------+
| Search    | [thumb]  [thumb]  [thumb]     | Player view      |
| > Town    |  Tavern   Market   Gate       | [ preview ]      |
| v Wilds   | [thumb]  [thumb]              | Blackout  F11    |
|   Forest  |  Forest*  Cave                | Track title      |
|   Cave    |                               | Pause  Next      |
+-----------+-------------------------------+------------------+
| Effects: [1 Thunder][2 Door] ...  |       Master Audio Effects|
+--------------------------------------------------------------+
```

### 3.8 Display window

- **DW-1** It must show only the image: no controls, notifications, error messages or scene names. The window title must be generic, to avoid spoilers.
- **DW-2** It must support windowed and fullscreen modes, on a screen chosen by the GM. The choice is remembered per computer.
- **DW-3** F11 or a double-click toggles fullscreen, and Esc leaves it. The mouse cursor hides after 2 seconds without movement.
- **DW-4** If it is closed and reopened, it must return to the current live image. Audio is unaffected.
- **DW-5** If its screen is disconnected, it must leave fullscreen and must not cover the control window. The GM is notified.
- **DW-6** The computer must not sleep or start a screensaver while the display window is open.

**Image fit.** The default fills the window and crops the excess, keeping the focal point as close to the centre as possible without exposing an edge. A scene can instead show the whole image with either blurred or black borders.

### 3.9 Projects and saving

- **SV-1** All media must be stored in the savefile. It must work on another computer without the original files.
- **SV-2** Saving must never damage the existing savefile, even after a crash, power loss or full disk.
- **SV-3** Playback and scene switching must keep working during a save, and progress must be shown.
- **SV-4** Unsaved work must survive a crash. At the next start the app offers to recover it, including the live scene and parameter values. If everything was saved, it still offers to restore the live scene. Audio does not start until the GM resumes it.
- **SV-5** Closing with unsaved changes must offer Save, Discard and Cancel.
- **SV-6** A savefile from a newer, unsupported version must be refused with a clear message. Older versions are upgraded on open, and the original is kept as a `.bak` file at the first save.
- **SV-7** Missing or damaged media must be reported and flagged. It must not prevent the rest of the project from opening.

**Supported formats.** Images: PNG, JPEG, WebP, AVIF. Audio: MP3, Ogg Vorbis, Opus, FLAC, WAV, M4A/AAC. SVG is excluded because it can contain active content. Images over 8192 pixels on their longest side trigger an offer to downscale on import.

### 3.10 Updates

- **UP-1** The installed app must look for a new version once at each start, and when the GM asks. The GM can turn the check at startup off. If that check fails, the app stays silent.
- **UP-2** One button must download a new version, install it and restart the app. Nothing is downloaded or installed without pressing it. Work and playback continue during the download, and progress is shown.
- **UP-3** Before restarting, the app must ask if a scene or audio is live, and offer to save unsaved changes as in SV-5. If the GM declines, the downloaded update can still be installed later.

## 4. Quality targets

To be measured on a typical Windows laptop with integrated graphics and an SSD.

| Area | Target |
| --- | --- |
| Click to start of transition, image preloaded | Under 100 ms |
| Click to start of transition, not preloaded | Under 500 ms |
| Crossfade at 1920x1080 | 60 frames per second |
| Opening a 5 GB project | Under 3 seconds to a usable window |
| Library scale | 1,000 scenes and 5,000 tracks without noticeable UI lag |
| Continuous playback | 8 hours without glitches or steadily growing memory |

The app must work fully offline. Looking for and downloading updates is its only use of the network. The control window must be usable by keyboard and must not rely on colour alone.

## 5. Architecture

### 5.1 Processes

```text
              Main process
   files, savefile, recovery, windows, media://
        |                             |
 Control window  -- display state --> Display window
 React UI, project state,             image layers only
 scene logic, audio engine
```

- **Main process**: opens and saves projects, handles imports and recovery, manages windows and screens, and serves media.
- **Control window**: owns the project and live state, resolves scenes, and plays all audio. Keeping audio here means closing the display never interrupts it.
- **Display window**: a small page without React. It receives only a resolved image, fit, focal point, fade duration and blackout state. It never receives project data.

Both windows disable background throttling, so fades continue when a window is covered or unfocused.

### 5.2 Going live

1. The control window resolves the image and audio filter from the scene and active parameters.
2. It sends `prepare` with the image to the display window.
3. The display decodes the image off-screen and replies `ready`.
4. The control window sends `start` and begins the audio transitions together. Without a display window, or after 500 ms, audio starts immediately.
5. Each request has an increasing number. Replies to outdated requests are ignored.

Images for the live scene's other variants are preloaded, as is the default image of a scene being hovered. The cache is bounded and drops the least recently used images first.

### 5.3 Image rendering

Each image is a layer with an opaque black background. The new layer fades in **above** the old one, which stays fully opaque; fading both at once would cause a visible dip. Layers underneath are removed once the top one is opaque. At most three layers exist at a time; further requests wait, and only the latest is kept.

The focal point needs a calculated, clamped offset. CSS `object-position` percentages align edges proportionally and do not centre a chosen point.

### 5.4 Audio engine

```text
audio A/B -> fade -> track volume -> audio bus   --+-> master -> output
effects   ------------------------> effects bus  --+
```

- Web Audio handles mixing, with equal-power curves for crossfades.
- Tracks are streamed through media elements, never fully decoded into memory. Ten minutes of decoded stereo audio takes about 230 MB.
- Loudness measurement (MU-10) decodes tracks in small pieces in a pool of web workers: several tracks at once, and long tracks in 5-minute chunks.
- Effects are decoded ahead of time for low latency, within a bounded cache. Effects longer than 60 seconds are streamed.

### 5.5 Media access

Windows load media through a custom `media://<asset-id>` protocol handled by the main process.

- It must support HTTP range requests, or seeking and streaming fail.
- It must be registered as secure, streaming and CORS-enabled, and send matching CORS headers. Otherwise Web Audio plays the media as silence.
- It serves only assets listed in the open project, never arbitrary paths.

### 5.6 Security

- Context isolation and sandboxing are on, and Node integration is off. A narrow preload API is the only route to the main process.
- A strict content security policy blocks remote content.
- Updates are handled in the main process only. They come over HTTPS from the GitHub repository set at build time, and are checked against the checksum published with the release. The installer is not code-signed, so anyone who can publish releases there can update every installed copy.
- Savefiles are untrusted input. The manifest is validated against a schema, its size is limited, and ZIP entry names are never used as file paths.

### 5.7 Suggested libraries

electron-vite (build), Zustand (state), Zod (validation), `yauzl` and `yazl` (ZIP reading and writing), `music-metadata` (audio tags), Vitest and Playwright (tests), electron-builder (installer), electron-updater (updates). The ZIP libraries must be proven with files over 4 GB in milestone 1.

## 6. Savefile

### 6.1 Layout

```text
my-campaign.scenes
  project.json              manifest (compressed)
  media/<sha256>.<ext>      original files (stored uncompressed)
  thumbs/<sha256>.webp      thumbnails (can be regenerated)
```

- Media is stored **uncompressed** because these formats barely compress. This also lets the app read any byte range straight from the ZIP, so a large project opens without being extracted.
- Files are named by content hash, so importing the same file twice stores it once.
- ZIP64 is required for archives over 4 GB.
- If another tool has repacked the archive with compression, affected media is extracted to the working folder when needed.

### 6.2 Save process

Take a snapshot of the project first. Editing can continue. If any step fails, undo what was written and keep the old save and all unsaved work.

**Appending** is the normal way to save to the open file. It takes time proportional to what changed, not to the size of the project.

1. After the end of the archive, write new media, the manifest and a complete new ZIP directory. Unchanged media is not touched or copied; the new directory refers to it where it is.
2. Flush to disk.
3. Write the ZIP end record and flush again. Only this makes the new save count.
4. Reopen the file and verify its directory and manifest.

Bytes of the previous save are never overwritten, so a crash cannot damage it. If the file does not end in a complete save, the app opens the last complete one before that and tells the GM. Other ZIP tools may refuse such a file until the next save, which rewrites it.

**Rewriting** is used for the first save, Save as, the first save after a format upgrade, a file that another program replaced or that ends in an interrupted save, and when more than 25% of the file would be unused.

1. Write a complete new archive to a temporary file in the same folder. Unchanged media is copied from the old archive, new media from the working folder. Unreferenced media is left out.
2. Flush it to disk and verify the archive's directory and manifest.
3. Briefly pause media reads, close the old archive, replace it atomically, and reopen. Buffered audio covers the pause.

**Cost of this choice:** deleted media and old manifests stay in the file until it is rewritten. Save as always leaves them out, so use it before sharing a file that contained something private. Rewriting needs free space equal to the project size and takes time proportional to it. Free space is checked before either kind of save. Media checksums are only compared while rewriting, because appending does not read existing media.

### 6.3 Crash recovery

- Each open project has a working folder under the app's user data, holding newly imported media, the latest manifest and the live state.
- The manifest is written atomically within 2 seconds of a change. Imports are copied there immediately.
- The folder records the savefile's path and the ID of its last save. If the savefile has since changed, recovered work can only be saved under a new name.
- The folder is deleted on a clean close, after saving or discarding. Until then, deleted media stays available for undo.

### 6.4 Data model

```ts
type Id = string;

interface Project {
  formatVersion: number;
  projectId: Id;
  saveId: Id;                       // new on every save
  name: string;
  parameters: Parameter[];          // order sets variant priority
  tags: { id: Id; name: string }[];
  assets: Asset[];
  tracks: Track[];
  effects: Effect[];
  folders: { id: Id; name: string; parentId: Id | null; order: number }[];
  scenes: Scene[];
  settings: { imageFadeMs: number; audioFadeMs: number };
}

interface Parameter {
  id: Id;
  name: string;
  values: { id: Id; name: string }[];
  defaultValueId: Id;
}

interface Asset {
  id: Id;                           // SHA-256 of the content
  kind: "image" | "audio";
  extension: string;
  byteLength: number;
  originalName: string;
}

interface Track {
  id: Id;
  assetId: Id;
  title: string;
  artist?: string;
  durationMs: number;
  gainDb: number;
  tagIds: Id[];
}

interface Effect { id: Id; assetId: Id; name: string; gainDb: number }

// Parameter ID to accepted value IDs. All entries must match.
// An empty list means the condition is broken and never matches.
type Conditions = Record<Id, Id[]>;

interface ImageRef { assetId: Id; focal: { x: number; y: number } } // 0 to 1

interface Variant<T> { id: Id; when: Conditions; content: T }

interface TagFilter { allOf: Id[]; anyOf: Id[]; noneOf: Id[] }

interface Scene {
  id: Id;
  name: string;
  folderId: Id | null;
  order: number;
  image: { default: ImageRef | null; variants: Variant<ImageRef>[] };
  audio:
    | { mode: "none" }
    | {
        mode: "filter";
        filter: TagFilter;
        rules: { id: Id; when: Conditions; add: TagFilter }[];
      };
  pinnedEffectIds: Id[];
  fit?: "cover" | "contain-blur" | "contain-black";
  imageFadeMs?: number;
  audioFadeMs?: number;
}
```

Volumes, output device, window positions and the chosen display screen belong to the computer, so they are stored in app settings rather than in the savefile.

## 7. Testing

**Unit tests** (pure logic, no Electron):

- Variant choice: specificity, both tie-breaks, default fallback, broken conditions.
- Audio filter: empty lists, combined rules, contradictions.
- Shuffle with a seeded random source: the guarantees in 3.4 for 1, 2, 3 and many tracks, and history shared across scenes.

**Savefile tests:**

- Save and reopen gives an identical project and identical media.
- An archive over 4 GB works.
- A process killed at each step of appending and of rewriting leaves a valid savefile, and so does an append cut off at any point.
- A full disk, a damaged archive, a newer version and malicious entry names are handled.

**End-to-end tests** (Playwright with Electron):

- Going live updates the display. Rapid switching ends on the last scene.
- Closing and reopening the display restores the image.
- Recovery works after a forced exit.
- An update from a local server is found, downloaded and started.

**Manual checks:** two-screen use, unplugging the second screen, crossfade smoothness, the 8-hour run, and updating an installed copy from a real release.

**CI:** GitHub Actions runs type checking, lint, unit and savefile tests, end-to-end tests, and the Windows installer build on branch pushes and pull requests. Each successful default-branch push creates a release with the Windows installer, which installed apps then offer as an update. Its version is the major and minor version from `package.json` followed by the CI run number. Large-file, performance and manual checks remain separate.

## 8. Milestones

1. **Risky parts first**: two windows, crossfading images, and audio streamed directly from a ZIP over 4 GB.
2. **Projects**: data model, importing, save, open and crash recovery.
3. **Scenes**: folders, editor, parameters, image variants, going live.
4. **Audio**: library, tags, filters, parameter rules, smart shuffle, crossfades.
5. **Effects**: effects board, mixer.
6. **Finishing**: undo, shortcuts, screen handling, performance targets, installer.

Version 1 is complete when every "must" is met, the automated tests pass, and the quality targets have been measured.
