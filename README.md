# Codewitch's Spells ✨

A repository of personal scripts and tools.

## Prerequisites

Ensure you have the following installed on your system:

- [Bun](https://bun.sh/)
- [FFmpeg](https://ffmpeg.org/)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (must be in your PATH)

## Installation

```bash
# Install spells globally
bun install -g github:codewitchio/spells

# Update
bun update -g
```

For local development, install dependencies:

```bash
bun install
```

To use your local copy as the global `spells` (edits are live, no reinstall needed):

```bash
bun remove -g spells  # only if it was installed from GitHub
bun link              # run inside this folder
```

# Cleanup

```bash
spells cleanup [folder]      # all three steps; folder defaults to the current folder
spells cleanup --caches      # only global caches
spells cleanup --worktrees   # only unused worktrees
spells cleanup --artifacts   # only project artifacts
```

Flags combine. Each step shows a list sorted by size with sensible picks pre-selected. Press Enter to remove them, or Esc to stop. When it's done, only a short summary of what each step freed is left on screen.

1. **Global caches**: npm, bun, pnpm, Yarn, pip, Cargo, Gradle, CocoaPods, Xcode DerivedData, Homebrew, and the TypeScript and node-gyp caches. Tools download these again when they need them. Godot export templates are listed too, but not pre-selected, since you'd have to download them again by hand.
2. **Unused worktrees** of git repos in the folder. Pre-selects clean worktrees untouched for 2+ weeks. Worktrees with uncommitted changes are listed separately and never pre-selected. Branches are kept, and locked worktrees are skipped.
3. **Project artifacts**: `node_modules`, `.next`, `.turbo`, `.svelte-kit`, `.nuxt`, `.output`, `.parcel-cache`, `.vite`, `.astro`, `.expo`, `storybook-static`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.godot`, `.import`, `target` (Rust), `.build` (Swift) and `DerivedData`, grouped by repo. Pre-selects repos untouched for 2+ weeks. Folders whose names other tools might also use only count next to their project file (`target` next to `Cargo.toml`, `.godot` next to `project.godot`), and folders that git tracks files in are never touched.

"Last touched" is the newest file in the project, ignoring dependencies, build output and caches.

All three scans start at once, so step 2 and 3 are usually ready by the time you get to them. Sizes come from many small `du` runs in parallel rather than one per folder, which keeps one huge `node_modules` from holding up the rest.

Removing is instant: folders are moved to `~/.cache/spells-cleanup` and deleted there by a low-priority background process, which carries on after `spells` exits. File watchers such as a running `tsc --watch` only see one move, not an event for every deleted file.

# Youtube clipper

## Usage

Run the clipper with a YouTube URL, start time, and end time:

```bash
spells clip --url <YOUTUBE_URL> --start <START_TIME> --end <END_TIME>
```

The tool defaults to **1080p** (or best available < 1080p) and exports to `.webm` (VP9/Opus).

### Time Formats

Supported time formats:

- Seconds: `30`, `90.5`
- Minutes:Seconds: `1:30`, `01:30`
- Hours:Minutes:Seconds: `1:30:05`
- Units: `1h 30m 5s`, `90s`

### Examples

Clip from 0:10 to 0:15:

```bash
bun run clip --url "https://www.youtube.com/watch?v=aqz-KE-bpKQ" --start 10 --end 15
```

Clip from 1m 30s to 1m 45s:

```bash
bun run clip --url "https://www.youtube.com/watch?v=aqz-KE-bpKQ" --start "1m30s" --end "1m45s"
```

## Output

The tool exports a `.webm` file to the `./clips` directory.

