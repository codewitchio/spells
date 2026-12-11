import { log } from "@clack/prompts"
import { join } from "path"
import {
  CANCELLED,
  count,
  type Choice,
  exists,
  fromHome,
  human,
  listDirs,
  measureSizes,
  NOTHING,
  pick,
  prettyPath,
  type Progress,
  removeEach,
  type Step,
  totalKb,
  trash,
} from "./shared"

type Cache = { name: string; paths: string[]; byHand?: boolean }

// Shared caches that tools fill again on their own the next time they need
// them. Paths are the macOS defaults.
const CACHES: Cache[] = [
  { name: "npm", paths: [".npm/_cacache", ".npm/_npx"] },
  { name: "bun", paths: [".bun/install/cache", "Library/Caches/bun"] },
  { name: "pnpm", paths: ["Library/Caches/pnpm"] },
  { name: "Yarn", paths: ["Library/Caches/Yarn"] },
  { name: "pip", paths: ["Library/Caches/pip"] },
  { name: "TypeScript editor types", paths: ["Library/Caches/typescript"] },
  { name: "node-gyp headers", paths: ["Library/Caches/node-gyp"] },
  { name: "Cargo", paths: [".cargo/registry", ".cargo/git"] },
  { name: "Gradle", paths: [".gradle/caches"] },
  { name: "CocoaPods", paths: ["Library/Caches/CocoaPods"] },
  { name: "Xcode DerivedData", paths: ["Library/Developer/Xcode/DerivedData"] },
  { name: "Homebrew downloads", paths: ["Library/Caches/Homebrew"] },
].map((cache) => ({ ...cache, paths: cache.paths.map(fromHome) }))

// Godot export templates are not a cache: the editor won't fetch them again
// until you export, and then you download them by hand. One entry per version.
const godotTemplates = async (): Promise<Cache[]> => {
  const dir = fromHome("Library/Application Support/Godot/export_templates")
  return (await listDirs(dir))
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: `Godot export templates ${entry.name}`,
      paths: [join(dir, entry.name)],
      byHand: true,
    }))
}

type Entry = Choice & { byHand: boolean }

const scan = async (_root: string, progress: Progress): Promise<Entry[]> => {
  const caches = [...CACHES, ...(await godotTemplates())]
  const found = await Promise.all(
    caches.map(async (cache) => {
      const paths = []
      for (const path of cache.paths) if (await exists(path)) paths.push(path)
      return { ...cache, paths }
    }),
  )
  const sizes = await measureSizes(
    found.flatMap((cache) => cache.paths),
    progress,
  )
  return found
    .map((cache) => ({
      id: cache.name,
      name: cache.name,
      label: `${cache.name}  ${cache.paths.map(prettyPath).join(", ")}`,
      sizeKb: cache.paths.reduce((sum, path) => sum + (sizes.get(path) ?? 0), 0),
      paths: cache.paths,
      byHand: cache.byHand ?? false,
    }))
    .filter((entry) => entry.sizeKb > 0)
}

const choose = async (
  scanned: Entry[],
  isGone: (path: string) => boolean,
) => {
  const entries = scanned.filter((entry) => !entry.paths.some(isGone))
  log.step(`Found ${count(entries.length, "global cache")} (${human(totalKb(entries))})`)
  if (entries.length === 0) return NOTHING

  const selected = await pick("Select global caches to clear", [
    {
      title: "Tools download these again when needed",
      items: entries.filter((e) => !e.byHand),
      preselect: true,
    },
    {
      title: "You'd have to download these again by hand",
      items: entries.filter((e) => e.byHand),
      preselect: false,
    },
  ])
  if (selected === CANCELLED) return CANCELLED
  if (selected.length === 0) return NOTHING

  return removeEach(selected, "cache", async (entry) => {
    for (const path of entry.paths) await trash(path)
  })
}

export const caches: Step<Entry[]> = { title: "Global caches", scan, choose }
