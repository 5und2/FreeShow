const { execFileSync } = require("child_process")
const path = require("path")

const ROOT = path.resolve(__dirname, "..")
const IS_WIN = process.platform === "win32"

const FIVEANDTWO_FILES = [
    "src/electron/contentProviders/fiveAndTwo",
    "src/frontend/utils/fiveAndTwoLive.ts",
    "src/electron/index.ts",
    "src/electron/utils/files.ts",
    "src/electron/utils/updater.ts",
    "src/types/IPC/ToMain.ts",
    "src/frontend/IPC/responsesMain.ts",
    "src/frontend/components/main/popups/Initialize.svelte",
    "src/frontend/utils/checkForUpdates.ts",
    "src/frontend/components/main/popups/NewUpdate.svelte",
    "src/frontend/components/main/popups/UpdateManager.svelte",
    "config/testing/start.test.ts",
    "scripts/check-fiveandtwo.js",
    "scripts/release-fiveandtwo.js",
    "scripts/s3-release-upload.js",
    "scripts/macos/notarize-fiveandtwo.js"
]

function run(command, args) {
    execFileSync(command, args, {
        cwd: ROOT,
        stdio: "inherit",
        shell: IS_WIN
    })
}

function restoreIndexHtml() {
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
    const args = process.argv.slice(2)
    const full = args.includes("--full")

    console.log("[check:5and2] Running unit tests...")
    run("npx", ["vitest", "run", "--config", "config/testing/vitest.config.ts", "src/electron/contentProviders/fiveAndTwo/"])

    console.log("[check:5and2] Checking Prettier formatting on 5and2 files...")
    run("npx", ["prettier", "--config", "config/formatting/.prettierrc.yaml", "--check", ...FIVEANDTWO_FILES])

    if (full) {
        console.log("[check:5and2] Running full production build...")
        try {
            run("npm", ["run", "build"])
        } finally {
            restoreIndexHtml()
        }
    }

    console.log("[check:5and2] All checks passed.")
}

main()
