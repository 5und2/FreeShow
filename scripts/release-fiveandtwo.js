const { execFileSync } = require("child_process")
const fs = require("fs")
const path = require("path")
const { loadS3Config, uploadReleaseArtifacts } = require("./s3-release-upload")

const ROOT = path.resolve(__dirname, "..")
const IS_WIN = process.platform === "win32"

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

    // electron-builder throws InvalidConfigurationError if CSC_NAME includes a certificate-type prefix.
    if (env.CSC_NAME) {
        const stripped = env.CSC_NAME.replace(/^(?:Developer ID Application|Developer ID Installer|Apple Development|Apple Distribution|Mac Developer):\s*/i, "").trim()
        if (stripped !== env.CSC_NAME) {
            console.log("[release:5and2] Stripped certificate-type prefix from CSC_NAME for electron-builder")
            env.CSC_NAME = stripped
        }
    }

    return env
}

function parseArgs(argv) {
    let upload = false
    let dir = false
    let skipTests = false
    const platforms = []

    for (const arg of argv) {
        if (arg === "--upload") {
            upload = true
        } else if (arg === "--dir") {
            dir = true
        } else if (arg === "--mac" || arg === "--win" || arg === "--linux") {
            if (!platforms.includes(arg)) platforms.push(arg)
        } else if (arg === "--skip-tests") {
            skipTests = true
        } else {
            throw new Error(`Unknown option: ${arg}\nUsage: node scripts/release-fiveandtwo.js [--upload] [--dir] [--mac|--win|--linux] [--skip-tests]`)
        }
    }

    if (upload && dir) {
        throw new Error("--upload cannot be combined with --dir")
    }

    if (!platforms.length) {
        if (process.platform === "darwin") platforms.push("--mac")
        else if (process.platform === "win32") platforms.push("--win")
        else platforms.push("--linux")
    }

    return { upload, dir, skipTests, platforms }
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

async function main() {
    const { upload, dir, skipTests, platforms } = parseArgs(process.argv.slice(2))
    const env = loadLocalEnv()
    const s3Config = upload ? loadS3Config(env) : null

    try {
        if (!skipTests) {
            console.log("[release:5and2] Running 5and2 checks...")
            run(process.execPath, ["scripts/check-fiveandtwo.js"], env)
        }

        console.log("[release:5and2] Building production bundle...")
        run("npm", ["run", "build"], env)

        const builderArgs = ["electron-builder", "--config", "config/building/electron-builder.fiveandtwo.yaml", ...platforms]
        if (dir) builderArgs.push("--dir")
        builderArgs.push("--publish", "never")

        const builderEnv = dir ? { ...env, SKIP_NOTARIZE: "1" } : env
        console.log(`[release:5and2] Packaging (${platforms.join(" ")}${dir ? " --dir" : ""}, --publish never)...`)
        run("npx", builderArgs, builderEnv)

        if (upload && s3Config) {
            const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
            await uploadReleaseArtifacts({
                distDir: path.join(ROOT, "dist"),
                version: pkg.version,
                config: s3Config
            })
        }
    } finally {
        cleanup()
    }
}

main().catch((err) => {
    console.error("[release:5and2] Failed:", err?.message || err)
    process.exit(1)
})
