import { log } from "@clack/prompts"
import { $ } from "bun"
import { basename, join, relative } from "path"
import {
  CANCELLED,
  count,
  type Choice,
  formatDate,
  human,
  listDirs,
  measureSizes,
  NOTHING,
  newestFileTime,
  NOT_PROJECT_FILES,
  pick,
  pooled,
  prettyPath,
  type Progress,
  removeEach,
  STALE_AFTER_MS,
  type Step,
  totalKb,
  trash,
} from "./shared"

// Folders that tools rebuild on their own: dependencies, build output and
// caches. Names that other tools could also use only count next to the
// listed file, e.g. `target` only next to a Cargo.toml.
const ARTIFACTS: Record<string, string[] | undefined> = {
  node_modules: undefined,
  ".next": undefined,
  ".turbo": undefined,
  ".svelte-kit": undefined,
  ".nuxt": undefined,
  ".output": [
    "nuxt.config.ts",
    "nuxt.config.js",
    "nuxt.config.mjs",
    "nitro.config.ts",
    "nitro.config.js",
    "nitro.config.mjs",
  ],
  ".parcel-cache": undefined,
  ".vite": undefined,
  ".astro": undefined,
  ".expo": undefined,
  "storybook-static": undefined,
  ".pytest_cache": undefined,
  ".mypy_cache": undefined,
  ".ruff_cache": undefined,
  ".godot": ["project.godot"],
  ".import": ["project.godot"],
  target: ["Cargo.toml"],
  ".build": ["Package.swift"],
  DerivedData: undefined,
}

type Found = { path: string; project: string }
type Folder = Found & { sizeKb: number }
type Scanned = {
  path: string
  name: string
  folders: Folder[]
  lastTouched: number
}[]
type Project = Choice & { folders: Folder[]; lastTouched: number }

// Finds artifact folders under `dir` without looking inside them. Each belongs
// to the nearest repo or worktree above it, or else to the folder it sits in.
const findArtifacts = async (
  dir: string,
  project: string | undefined,
  found: Found[] = [],
) => {
  const entries = await listDirs(dir)
  const names = new Set(entries.map((e) => e.name))
  if (names.has(".git")) project = dir
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(dir, entry.name)
    if (Object.hasOwn(ARTIFACTS, entry.name)) {
      const markers = ARTIFACTS[entry.name]
      if (!markers || markers.some((m) => names.has(m)))
        found.push({ path, project: project ?? dir })
    } else if (!NOT_PROJECT_FILES.has(entry.name)) {
      await findArtifacts(path, project, found)
    }
  }
  return found
}

// A folder git tracks files in is part of the project, whatever its name.
const isTracked = async (path: string) =>
  (await pooled(() => $`git -C ${path} ls-files`.nothrow().quiet().text())).trim() !== ""

// "node_modules ×12, .next" for a project's folders.
const describe = (folders: Found[]) => {
  const counts = new Map<string, number>()
  for (const { path } of folders)
    counts.set(basename(path), (counts.get(basename(path)) ?? 0) + 1)
  return [...counts]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(", ")
}

const scan = async (root: string, progress: Progress): Promise<Scanned> => {
  progress(`Looking for project artifacts in ${prettyPath(root)}`)
  const found = await findArtifacts(root, undefined)
  const [tracked, sizes] = await Promise.all([
    Promise.all(found.map((folder) => isTracked(folder.path))),
    measureSizes(
      found.map((folder) => folder.path),
      progress,
    ),
  ])
  const folders = found
    .map((folder) => ({ ...folder, sizeKb: sizes.get(folder.path) ?? 0 }))
    .filter((folder, i) => !tracked[i] && folder.sizeKb > 0)

  const byProject = Map.groupBy(folders, (folder) => folder.project)
  progress(`Checking when ${count(byProject.size, "project")} were last touched`)
  return Promise.all(
    [...byProject].map(async ([path, folders]) => ({
      path,
      name: relative(root, path) || basename(path),
      folders,
      lastTouched: await newestFileTime(path),
    })),
  )
}

const choose = async (scanned: Scanned, isGone: (path: string) => boolean) => {
  const projects: Project[] = scanned
    .map((project) => ({
      ...project,
      folders: project.folders.filter((folder) => !isGone(folder.path)),
    }))
    .filter((project) => project.folders.length > 0)
    .map(({ path, name, folders, lastTouched }) => {
      return {
        id: path,
        name,
        label: `${formatDate(lastTouched)}  ${name}  (${describe(folders)})`,
        sizeKb: totalKb(folders),
        paths: folders.map((folder) => folder.path),
        folders,
        lastTouched,
      }
    })
  log.step(
    `Found artifacts in ${count(projects.length, "project")} (${human(totalKb(projects))})`,
  )
  if (projects.length === 0) return NOTHING

  const cutoff = Date.now() - STALE_AFTER_MS
  const selected = await pick("Select projects to clear artifacts from", [
    {
      title: "Untouched for 2+ weeks",
      items: projects.filter((p) => p.lastTouched < cutoff),
      preselect: true,
    },
    {
      title: "Touched recently",
      items: projects.filter((p) => p.lastTouched >= cutoff),
      preselect: false,
    },
  ])
  if (selected === CANCELLED) return CANCELLED
  if (selected.length === 0) return NOTHING

  return removeEach(selected, "project", async (project) => {
    for (const path of project.paths) await trash(path)
  })
}

export const artifacts: Step<Scanned> = { title: "Project artifacts", scan, choose }

