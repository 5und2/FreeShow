const { execFileSync } = require("child_process")
const fs = require("fs")
const path = require("path")

const ROOT = path.resolve(__dirname, "..")
const IS_WIN = process.platform === "win32"
const VALID_PUBLISH_MODES = new Set(["never", "always", "onTagOrDraft"])

function parseEnvContent(content) {
    const parsed = {}
    for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed || trimmed.startsWith("#")) continue

        const withoutExport = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed
        const eqIndex = withoutExport.indexOf("=")
        if (eqIndex <= 0) continue

        const key = withoutExport.slice(0, eqIndex).trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue

        let value = withoutExport.slice(eqIndex + 1).trim()
        if (value.startsWith('"')) {
            const closing = findClosingQuote(value, '"')
            value = closing > 0 ? value.slice(1, closing).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\") : value.slice(1)
        } else if (value.startsWith("'")) {
            const closing = value.indexOf("'", 1)
            value = closing > 0 ? value.slice(1, closing) : value.slice(1)
        } else {
            const commentIndex = value.indexOf(" #")
            if (commentIndex >= 0) value = value.slice(0, commentIndex).trim()
        }

        parsed[key] = value
    }
    return parsed
}

function findClosingQuote(str, quote) {
    for (let i = 1; i < str.length; i++) {
        if (str[i] === "\\" && i + 1 < str.length) {
            i++
            continue
        }
        if (str[i] === quote) return i
    }
    return -1
}

/** Loads `.env.local` (higher precedence) and `.env` without overriding existing `process.env` vars. */
function loadLocalEnv() {
    const env = { ...process.env }
    const loadedFiles = []
    for (const fileName of [".env.local", ".env"]) {
        const filePath = path.join(ROOT, fileName)
        if (!fs.existsSync(filePath)) continue
        const entries = parseEnvContent(fs.readFileSync(filePath, "utf8"))
        for (const [key, value] of Object.entries(entries)) {
            if (env[key] === undefined && value !== "") {
                env[key] = value
            }
        }
        loadedFiles.push(fileName)
    }
    if (loadedFiles.length) console.log(`[release:5and2] Loaded env from ${loadedFiles.join(", ")}`)
    return env
}

function parseArgs(argv) {
    let publishMode = "never"
    let dir = false
    let skipTests = false
    const platforms = []

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === "--publish") {
            publishMode = argv[++i] || ""
        } else if (arg.startsWith("--publish=")) {
            publishMode = arg.slice("--publish=".length)
        } else if (arg === "--dir") {
            dir = true
        } else if (arg === "--mac" || arg === "--win" || arg === "--linux") {
            if (!platforms.includes(arg)) platforms.push(arg)
        } else if (arg === "--skip-tests") {
            skipTests = true
        } else {
            throw new Error(`Unknown option: ${arg}\nUsage: node scripts/release-fiveandtwo.js [--publish never|always|onTagOrDraft] [--dir] [--mac|--win|--linux] [--skip-tests]`)
        }
    }

    if (!VALID_PUBLISH_MODES.has(publishMode)) {
        throw new Error(`Invalid --publish mode "${publishMode}". Expected one of: ${[...VALID_PUBLISH_MODES].join(", ")}`)
    }

    if (!platforms.length) {
        if (process.platform === "darwin") platforms.push("--mac")
        else if (process.platform === "win32") platforms.push("--win")
        else platforms.push("--linux")
    }

    return { publishMode, dir, skipTests, platforms }
}

function ensurePublishToken(env, publishMode) {
    if (publishMode === "never") return
    if (env.GH_TOKEN || env.GITHUB_TOKEN) return

    try {
        const token = execFileSync("gh", ["auth", "token"], {
            cwd: ROOT,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"]
        }).trim()
        if (token) {
            env.GH_TOKEN = token
            console.log("[release:5and2] Using GitHub token from gh CLI auth.")
            return
        }
    } catch {
        // Fall through to error message below.
    }

    console.error("[release:5and2] Publishing requires a GitHub token. Set GH_TOKEN in .env.local or run `gh auth login`.")
    process.exit(1)
}

function run(command, args, env) {
    execFileSync(command, args, {
        cwd: ROOT,
        env,
        stdio: "inherit",
        shell: IS_WIN
    })
}

function cleanup() {
    try {
        execFileSync(process.execPath, ["scripts/cleanBuilds.js"], {
            cwd: ROOT,
            stdio: "inherit"
        })
    } catch (err) {
        console.warn("[release:5and2] cleanBuilds.js failed:", err?.message || err)
    }

    try {
        execFileSync("git", ["checkout", "--", "public/index.html"], {
            cwd: ROOT,
            stdio: "ignore"
        })
    } catch {
        // Ignore if git checkout is unavailable or file is unchanged.
    }
}

function main() {
    const { publishMode, dir, skipTests, platforms } = parseArgs(process.argv.slice(2))
    const env = loadLocalEnv()

    ensurePublishToken(env, publishMode)

    try {
        if (!skipTests) {
            console.log("[release:5and2] Running 5and2 checks...")
            run(process.execPath, ["scripts/check-fiveandtwo.js"], env)
        }

        console.log("[release:5and2] Building production bundle...")
        run("npm", ["run", "build"], env)

        const builderArgs = ["electron-builder", "--config", "config/building/electron-builder.fiveandtwo.yaml", ...platforms]
        if (dir) builderArgs.push("--dir")
        builderArgs.push("--publish", publishMode)

        console.log(`[release:5and2] Packaging (${platforms.join(" ")}${dir ? " --dir" : ""}, --publish ${publishMode})...`)
        run("npx", builderArgs, env)
    } finally {
        cleanup()
    }
}

main()
