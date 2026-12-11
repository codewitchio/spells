#!/usr/bin/env bun
// Frees disk space in three steps, each with its own select screen:
//   1. Global caches (npm, bun, pip, …)
//   2. Unused git worktrees
//   3. Project artifacts: node_modules, build output and caches in projects
// All scans start at once, so later steps are usually ready when shown.
// Worktrees go before artifacts so their node_modules don't show up twice.
//
// Usage:  spells cleanup [folder] [--caches] [--worktrees] [--artifacts]
//   folder defaults to the current folder. With no flags, runs all three.
import { cancel, intro, log, outro, spinner } from "@clack/prompts"
import { resolve } from "path"
import { artifacts } from "../cleanup/artifacts"
import { caches } from "../cleanup/caches"
import { CANCELLED, emptyTrash, fit, human, type Step } from "../cleanup/shared"
import { worktrees } from "../cleanup/worktrees"

const USAGE = `Usage: spells cleanup [folder] [--caches] [--worktrees] [--artifacts]

  folder        Where to look for worktrees and artifacts (default: current folder)
  --caches      Global caches: npm, bun, pip, Cargo, Xcode and more
  --worktrees   Git worktrees of repos in the folder
  --artifacts   node_modules, build output and caches in projects in the folder

With no flags, runs all three in that order.`

// Each step scans into its own shape, which only that step reads.
const STEPS: Record<string, Step<any>> = {
  "--caches": caches,
  "--worktrees": worktrees,
  "--artifacts": artifacts,
}

export const main = async () => {
  // argv[2] is the command name when run through `spells`
  const args = process.argv.slice(import.meta.main ? 2 : 3)
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE)
    return
  }
  const flags = args.filter((arg) => arg.startsWith("-"))
  const folders = args.filter((arg) => !arg.startsWith("-"))
  const unknown = flags.filter((flag) => !Object.hasOwn(STEPS, flag))
  if (unknown.length || folders.length > 1) {
    console.error(
      unknown.length ? `Unknown flag: ${unknown.join(", ")}` : "Pass one folder at most.",
    )
    console.error(USAGE)
    process.exit(1)
  }

  const root = resolve(folders[0] ?? ".")
  const steps = Object.entries(STEPS)
    .filter(([flag]) => flags.length === 0 || flags.includes(flag))
    .map(([, step]) => step)

  intro("Cleanup")
  process.on("exit", leaveStepScreen)
  const scans = steps.map((step) => startScan(step, root))
  const titleWidth = Math.max(...steps.map((step) => step.title.length))
  const removedPaths: string[] = []
  const isGone = (path: string) =>
    removedPaths.some((removed) => path === removed || path.startsWith(`${removed}/`))
  let freed = 0

  for (const [i, step] of steps.entries()) {
    enterStepScreen()
    intro(
      steps.length > 1
        ? `Cleanup · ${i + 1}/${steps.length} ${step.title}`
        : `Cleanup · ${step.title}`,
    )
    let result
    try {
      result = await step.choose(await waitFor(scans[i]!), isGone)
    } finally {
      // Also on an error, so its message isn't wiped along with the screen.
      leaveStepScreen()
    }

    if (result === CANCELLED) {
      await emptyTrash()
      cancel(freed ? `Stopped. Freed ${human(freed)} so far.` : "Stopped.")
      process.exit(0)
    }
    const title = step.title.padEnd(titleWidth)
    if (result.freed > 0)
      log.success(`${title}  ${human(result.freed).padStart(8)}  ${result.removed}`)
    else log.info(`${title}  nothing removed`)
    if (result.failures.length)
      log.warn(
        `Could not remove ${result.failures.length}:\n` +
          result.failures.map((failure) => fit(failure)).join("\n"),
      )
    freed += result.freed
    removedPaths.push(...result.paths)
  }

  await emptyTrash()
  outro(
    freed ? `Freed ${human(freed)} ✨ Deleting in the background.` : "Nothing removed.",
  )
}

type Scan<T> = { result: Promise<T>; status: { text: string } }

const startScan = <T>(step: Step<T>, root: string): Scan<T> => {
  const status = { text: "Scanning" }
  const result = step.scan(root, (text) => (status.text = text))
  result.catch(() => {}) // awaited in waitFor; don't report it as unhandled before then
  return { result, status }
}

// Shows the scan's progress on a spinner, unless it's already done.
const waitFor = async <T>(scan: Scan<T>) => {
  let done = false
  const result = scan.result.finally(() => (done = true))
  await Promise.race([result, Bun.sleep(50)])
  if (done) return result
  const progress = spinner()
  progress.start(fit(scan.status.text))
  const timer = setInterval(() => progress.message(fit(scan.status.text)), 100)
  try {
    return await result
  } finally {
    clearInterval(timer)
    progress.clear()
  }
}

// Each step runs on the terminal's alternate screen, like `less` does, so its
// scan, list and progress disappear afterwards and leave only the summary.
// Leaving also restores the cursor to where it was on entering, so it must
// only happen once per entry: a second leave moves the cursor back up and the
// next output overwrites the summary lines below it.
let onStepScreen = false
const enterStepScreen = () => {
  if (!process.stdout.isTTY || onStepScreen) return
  process.stdout.write("\x1b[?1049h\x1b[H")
  onStepScreen = true
}
const leaveStepScreen = () => {
  if (!onStepScreen) return
  process.stdout.write("\x1b[?1049l")
  onStepScreen = false
}

if (import.meta.main) {
  void main()
}
