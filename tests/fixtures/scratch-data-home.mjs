// Preloaded (--import) into every test process, before any plugin import: persistence.ts fixes its
// storage dir from XDG_DATA_HOME at load time, so point it at scratch here, once, for all tests.
// A guard then fails the run if anything new appears in the REAL storage dir.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const real = join(
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "opencode/storage/plugin/dcp",
)
// Live sessions legitimately write ses_* files; anything else is a test leak.
const list = () => (existsSync(real) ? readdirSync(real).filter((f) => !f.startsWith("ses_")) : [])
const before = new Set(list())
const scratch = mkdtempSync(join(tmpdir(), "kcp-test-data-"))
process.env.XDG_DATA_HOME = scratch

process.on("exit", (code) => {
    rmSync(scratch, { recursive: true, force: true })
    const leaked = list().filter((f) => !before.has(f))
    if (leaked.length) {
        console.error(`TEST LEAK into live storage ${real}: ${leaked.join(", ")}`)
        process.exitCode = code || 1
    }
})
