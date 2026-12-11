import { groupMultiselect, isCancel, spinner } from "@clack/prompts"
import { $ } from "bun"
import { randomUUID } from "crypto"
import { mkdir, readdir, rename, rm, stat } from "fs/promises"
import { homedir } from "os"
import { basename, join } from "path"

export const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000

// Folders that never count as "touching" a project: dependencies, build output
// and caches. Also not worth walking into when scanning.
export const NOT_PROJECT_FILES = new Set([
  ".git",
  "node_modules",
  ".next",
  ".turbo",
  ".svelte-kit",
  ".nuxt",
  ".output",
  ".parcel-cache",
  ".vite",
  ".astro",
  ".expo",
  "storybook-static",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "__pycache__",
  ".venv",
  "venv",
  ".godot",
  ".import",
  "target",
  ".build",
  "DerivedData",
  "Pods",
  ".terraform",
  "dist",
  "build",
  "coverage",
  ".cache",
])

// Returned by a step when the user pressed Ctrl+C or Esc.
export const CANCELLED = Symbol("cancelled")
// What a step removed, e.g. { freed: 1024, removed: "3 caches" }.
export type Summary = {
  freed: number
  removed: string
  failures: string[]
  paths: string[]
}
export type StepResult = Summary | typeof CANCELLED
export const NOTHING: Summary = { freed: 0, removed: "", failures: [], paths: [] }

export type Progress = (text: string) => void

// A step scans first, then shows its list and removes what was picked. All
// scans start together, so later steps are ready by the time they're shown.
// `isGone` says whether an earlier step already removed a path.
export type Step<T> = {
  title: string
  scan: (root: string, progress: Progress) => Promise<T>
  choose: (scanned: T, isGone: (path: string) => boolean) => Promise<StepResult>
}

// Caps how many processes (du, git) run at once across all scans.
const MAX_PROCESSES = 8
let running = 0
const waiting: (() => void)[] = []
export const pooled = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (running < MAX_PROCESSES) running++
  else await new Promise<void>((resolve) => waiting.push(resolve))
  try {
    return await fn()
  } finally {
    // Hand the slot straight to the next in line, or free it.
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

export const listDirs = async (dir: string) => {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

export const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

// Newest file in a project. Skips NOT_PROJECT_FILES and nested repos or
// worktrees, which are projects of their own.
export const newestFileTime = async (
  dir: string,
  isRoot = true,
): Promise<number> => {
  const entries = await listDirs(dir)
  if (!isRoot && entries.some((e) => e.name === ".git")) return 0
  let newest = 0
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!NOT_PROJECT_FILES.has(entry.name))
        newest = Math.max(newest, await newestFileTime(path, false))
    } else if (entry.isFile()) {
      const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: 0 }))
      newest = Math.max(newest, mtimeMs)
    }
  }
  return newest
}

// Sizes of folders in KB. Each folder is split two levels deep and `du` runs
// on the pieces in parallel. One `du` per folder leaves the biggest folder as
// the long pole while the other processes sit idle; on ~400k files this is
// about 4x faster.
export const measureSizes = async (folders: string[], progress?: Progress) => {
  const owner = new Map<string, string>()
  const split = async (dir: string, folder: string, depth: number) => {
    for (const entry of await listDirs(dir)) {
      const path = join(dir, entry.name)
      if (entry.isDirectory() && depth > 0) await split(path, folder, depth - 1)
      else owner.set(path, folder)
    }
  }
  await Promise.all(folders.map((folder) => split(folder, folder, 1)))

  const sizes = new Map(folders.map((folder) => [folder, 0]))
  const pieces = [...owner.keys()]
  let done = 0
  const batches = []
  for (let i = 0; i < pieces.length; i += 40) batches.push(pieces.slice(i, i + 40))
  await Promise.all(
    batches.map((batch) =>
      pooled(async () => {
        const out = await $`du -sk -- ${batch}`.nothrow().quiet().text()
        for (const line of out.split("\n")) {
          const folder = owner.get(line.slice(line.indexOf("\t") + 1))
          if (folder) sizes.set(folder, sizes.get(folder)! + Number.parseInt(line, 10))
        }
        done += batch.length
        progress?.(`Measuring sizes (${Math.round((done / pieces.length) * 100)}%)`)
      }),
    ),
  )
  return sizes
}

export const human = (kb: number) => {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`
  if (kb >= 1024) return `${Math.round(kb / 1024)} MB`
  return `${kb} KB`
}

export const formatDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export const prettyPath = (path: string) => {
  const home = homedir()
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path
}

export const fromHome = (path: string) => join(homedir(), path)

export const count = (n: number, singular: string, plural = `${singular}s`) =>
  `${n} ${n === 1 ? singular : plural}`

export const totalKb = (items: { sizeKb: number }[]) =>
  items.reduce((sum, item) => sum + item.sizeKb, 0)

// Cuts text to one terminal line. Spinner and option lines that wrap leave
// their first line behind on every redraw, which looks like flickering.
export const fit = (text: string, indent = 6) => {
  const width = (process.stdout.columns ?? 80) - indent
  return text.length > width ? `${text.slice(0, width - 1)}…` : text
}

// `name` is short, for progress and errors; `label` is the full row.
// `paths` are what removing it takes away.
export type Choice = {
  id: string
  name: string
  label: string
  sizeKb: number
  paths: string[]
}
export type Group<T extends Choice> = {
  title: string
  items: T[]
  preselect: boolean
}

// One select screen. Groups are shown in order with their total size, each
// sorted by size. Returns the chosen items, or CANCELLED.
export const pick = async <T extends Choice>(
  message: string,
  groups: Group<T>[],
): Promise<T[] | typeof CANCELLED> => {
  const options: Record<string, { value: string; label: string }[]> = {}
  const initialValues: string[] = []
  for (const group of groups) {
    if (group.items.length === 0) continue
    const items = [...group.items].sort((a, b) => b.sizeKb - a.sizeKb)
    options[`${group.title} (${human(totalKb(items))})`] = items.map((item) => ({
      value: item.id,
      label: fit(`${human(item.sizeKb).padStart(8)}  ${item.label}`, 10),
    }))
    if (group.preselect) initialValues.push(...items.map((item) => item.id))
  }

  const selected = await groupMultiselect({
    message,
    options,
    initialValues,
    required: false,
    maxItems: Math.max(5, (process.stdout.rows ?? 24) - 8),
  })
  if (isCancel(selected)) return CANCELLED
  return groups
    .flatMap((group) => group.items)
    .filter((item) => selected.includes(item.id))
}

// Removing moves folders here, which is instant, and file watchers (like a
// dev server's `tsc --watch`) see one move instead of an event per file.
// emptyTrash then deletes them at low priority after the run.
const TRASH = fromHome(".cache/spells-cleanup")
const RUN_TRASH = join(TRASH, String(Date.now()))

export const trash = async (path: string) => {
  await mkdir(RUN_TRASH, { recursive: true })
  const to = join(RUN_TRASH, `${basename(path)}-${randomUUID().slice(0, 8)}`)
  try {
    await rename(path, to)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return
    if (code !== "EXDEV") throw error
    // On another disk, so it can't be moved here: delete it in place.
    await rm(path, { recursive: true, force: true })
  }
}

// Deletes everything in the trash, including leftovers from an earlier run
// that was cut short, in a background process that outlives this one.
export const emptyTrash = async () => {
  const runs = (await listDirs(TRASH)).map((entry) => join(TRASH, entry.name))
  if (runs.length === 0) return
  Bun.spawn(["nohup", "taskpolicy", "-b", "rm", "-rf", ...runs], {
    stdio: ["ignore", "ignore", "ignore"],
  }).unref()
}

// Removes each item with `remove`, which returns an error message on failure.
export const removeEach = async <T extends Choice>(
  items: T[],
  noun: string,
  remove: (item: T) => Promise<string | void>,
): Promise<Summary> => {
  const removing = spinner()
  removing.start(fit(`Removing ${count(items.length, noun)}`))
  const failures: string[] = []
  const paths: string[] = []
  let freed = 0
  for (const [i, item] of items.entries()) {
    removing.message(fit(`Removing ${i + 1} of ${items.length}: ${item.name}`))
    const error = await remove(item).catch(String)
    if (error) failures.push(`${item.name}: ${error}`)
    else {
      freed += item.sizeKb
      paths.push(...item.paths)
    }
  }
  const removed = count(items.length - failures.length, noun)
  removing.stop(fit(`Removed ${removed}`))
  return { freed, removed, failures, paths }
}
