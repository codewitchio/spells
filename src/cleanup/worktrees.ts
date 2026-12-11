import { log } from "@clack/prompts"
import { $ } from "bun"
import { dirname, join, relative } from "path"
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

type Worktree = { repo: string; path: string; branch: string; locked: boolean }
type Entry = Choice & Worktree & { dirty: boolean; lastTouched: number }
type Scanned = { entries: Entry[]; locked: Worktree[]; repos: number }

// Main repos under `dir` (a `.git` folder, not the `.git` file of a worktree).
// Doesn't look inside a repo for more repos.
const findRepos = async (dir: string, found: string[] = []) => {
  const entries = await listDirs(dir)
  if (entries.some((e) => e.name === ".git" && e.isDirectory())) {
    found.push(dir)
    return found
  }
  for (const entry of entries)
    if (entry.isDirectory() && !NOT_PROJECT_FILES.has(entry.name))
      await findRepos(join(dir, entry.name), found)
  return found
}

// When run from inside a repo or worktree, use that repo.
const enclosingRepo = async (dir: string) => {
  const commonDir = await $`git -C ${dir} rev-parse --path-format=absolute --git-common-dir`
    .nothrow()
    .quiet()
  return commonDir.exitCode === 0 ? dirname(commonDir.text().trim()) : undefined
}

// Linked worktrees of a repo, from `git worktree list --porcelain`. Leaves out
// the main worktree and entries whose folder is already gone.
const listWorktrees = async (repo: string): Promise<Worktree[]> => {
  const out = await pooled(() =>
    $`git -C ${repo} worktree list --porcelain`.nothrow().quiet().text(),
  )
  return out
    .split("\n\n")
    .slice(1)
    .map((block) => block.split("\n"))
    .filter((lines) => lines[0]?.startsWith("worktree "))
    .filter((lines) => !lines.some((l) => l === "bare" || l.startsWith("prunable")))
    .map((lines) => ({
      repo,
      path: lines[0]!.slice("worktree ".length),
      branch:
        lines.find((l) => l.startsWith("branch "))?.slice("branch refs/heads/".length) ??
        "detached",
      locked: lines.some((l) => l === "locked" || l.startsWith("locked ")),
    }))
}

const scan = async (root: string, progress: Progress): Promise<Scanned> => {
  progress(`Looking for git worktrees in ${prettyPath(root)}`)
  const repo = await enclosingRepo(root)
  const repos = repo ? [repo] : await findRepos(root)
  const worktrees = (await Promise.all(repos.map(listWorktrees))).flat()
  const unlocked = worktrees.filter((w) => !w.locked)
  const [sizes, details] = await Promise.all([
    measureSizes(
      unlocked.map((w) => w.path),
      progress,
    ),
    Promise.all(
      unlocked.map(async (w) => ({
        newest: await newestFileTime(w.path),
        status: await pooled(() =>
          $`git -C ${w.path} status --porcelain`.nothrow().quiet().text(),
        ),
      })),
    ),
  ])
  const entries = unlocked.map((worktree, i): Entry => {
    const { newest, status } = details[i]!
    const where = worktree.path.startsWith(root)
      ? relative(root, worktree.path)
      : prettyPath(worktree.path)
    return {
      ...worktree,
      id: worktree.path,
      name: where,
      label: `${formatDate(newest)}  ${where}  (${worktree.branch})`,
      sizeKb: sizes.get(worktree.path) ?? 0,
      paths: [worktree.path],
      dirty: status.trim() !== "",
      lastTouched: newest,
    }
  })
  return { entries, locked: worktrees.filter((w) => w.locked), repos: repos.length }
}

const choose = async (scanned: Scanned, isGone: (path: string) => boolean) => {
  const entries = scanned.entries.filter((e) => !isGone(e.path))
  log.step(
    `Found ${count(entries.length, "worktree")} in ${count(scanned.repos, "repo")} (${human(totalKb(entries))})`,
  )
  if (scanned.locked.length)
    log.info(
      `Skipped ${count(scanned.locked.length, "locked worktree")}:\n${scanned.locked.map((w) => prettyPath(w.path)).join("\n")}`,
    )
  if (entries.length === 0) return NOTHING

  const cutoff = Date.now() - STALE_AFTER_MS
  const clean = entries.filter((e) => !e.dirty)
  const selected = await pick(
    "Select worktrees to remove (their branches are kept)",
    [
      {
        title: "Untouched for 2+ weeks",
        items: clean.filter((e) => e.lastTouched < cutoff),
        preselect: true,
      },
      {
        title: "Touched recently",
        items: clean.filter((e) => e.lastTouched >= cutoff),
        preselect: false,
      },
      {
        title: "Uncommitted changes, which will be lost",
        items: entries.filter((e) => e.dirty),
        preselect: false,
      },
    ],
  )
  if (selected === CANCELLED) return CANCELLED
  if (selected.length === 0) return NOTHING

  // Moving the folder away and pruning does what `git worktree remove --force`
  // does, without waiting for the files to be deleted. It also works for
  // worktrees with submodules, which `git worktree remove` refuses.
  return removeEach(selected, "worktree", async (entry) => {
    await trash(entry.path)
    const prune = await $`git -C ${entry.repo} worktree prune`.nothrow().quiet()
    if (prune.exitCode !== 0) return prune.stderr.toString().trim()
  })
}

export const worktrees: Step<Scanned> = { title: "Unused worktrees", scan, choose }
