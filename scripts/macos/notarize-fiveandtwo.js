const { execFileSync, spawnSync } = require("child_process")
const fs = require("fs")
const os = require("os")
const path = require("path")

const STAPLE_RETRIES = 3
const STAPLE_DELAY_MS = 5000

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function verifyAppSignature(appPath) {
    const strict = spawnSync("codesign", ["-vvv", "--deep", "--strict", appPath], { encoding: "utf8" })
    if (strict.status !== 0) {
        const detail = `${strict.stdout || ""}${strict.stderr || ""}`.trim()
        throw new Error(`codesign verification failed (exit ${strict.status}):\n${detail}`)
    }

    const info = spawnSync("codesign", ["-dvv", appPath], { encoding: "utf8" })
    const output = `${info.stdout || ""}${info.stderr || ""}`
    if (info.status !== 0) {
        throw new Error(`codesign info check failed (exit ${info.status}):\n${output.trim()}`)
    }
    if (!output.includes("Developer ID Application:")) {
        const authority = output.match(/^Authority=(.+)$/m)?.[1] || "unknown"
        throw new Error(`Apple notarization requires a "Developer ID Application" certificate (found: "${authority}").`)
    }
}

function submitToNotarytool(zipPath, { appleId, appleIdPassword, teamId }) {
    // Use xcrun notarytool directly instead of @electron/notarize: on macOS 26, @electron/notarize's
    // check-signature.js passes a relative basename to codesign, which fails with "No such process".
    const result = spawnSync("xcrun", ["notarytool", "submit", zipPath, "--apple-id", appleId, "--password", appleIdPassword, "--team-id", teamId, "--wait", "--output-format", "json"], {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024
    })

    if (result.error) {
        throw new Error(`xcrun notarytool failed to start: ${result.error.message}`)
    }

    const stdout = (result.stdout || "").trim()
    let parsed = null
    try {
        parsed = stdout ? JSON.parse(stdout) : null
    } catch {
        parsed = null
    }

    if (parsed?.status === "Accepted") {
        console.info(`[notarize-fiveandtwo] Notarization accepted (id: ${parsed.id || "unknown"})`)
        return
    }

    const status = parsed?.status || `exit ${result.status}`
    const id = parsed?.id ? ` (id: ${parsed.id})` : ""
    const message = parsed?.message || (result.stderr || "").trim() || "Unknown notarization failure"
    throw new Error(`Notarization failed with status "${status}"${id}: ${message}`)
}

async function stapleWithRetry(appPath) {
    let lastError = null
    for (let attempt = 1; attempt <= STAPLE_RETRIES; attempt++) {
        try {
            execFileSync("xcrun", ["stapler", "staple", appPath], { stdio: "inherit" })
            return
        } catch (err) {
            lastError = err
            if (attempt < STAPLE_RETRIES) {
                console.info(`[notarize-fiveandtwo] Stapler attempt ${attempt} failed, retrying in ${STAPLE_DELAY_MS / 1000}s...`)
                await sleep(STAPLE_DELAY_MS)
            }
        }
    }
    throw lastError
}

exports.default = async function notarizingFiveAndTwo(context) {
    const { electronPlatformName, appOutDir } = context
    if (electronPlatformName !== "darwin") return

    if (process.env.SKIP_NOTARIZE === "1") {
        console.info("[notarize-fiveandtwo] Skipping notarization (SKIP_NOTARIZE=1)")
        return
    }

    const appleId = process.env.APPLE_ID
    const appleIdPassword = process.env.APPLE_APP_SPECIFIC_PASSWORD
    const teamId = process.env.APPLE_TEAM_ID

    if (!appleId || !appleIdPassword || !teamId) {
        console.info("[notarize-fiveandtwo] Skipping notarization (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, or APPLE_TEAM_ID not set)")
        return
    }

    const appName = context.packager.appInfo.productFilename
    const appPath = path.resolve(appOutDir, `${appName}.app`)
    console.info(`[notarize-fiveandtwo] Verifying signature for ${appName}.app (app.5and2.freeshow)...`)
    verifyAppSignature(appPath)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "freeshow-notarize-"))
    const zipPath = path.join(tmpDir, `${appName}.zip`)
    try {
        console.info(`[notarize-fiveandtwo] Archiving ${appName}.app for Apple notarization...`)
        execFileSync("ditto", ["-c", "-k", "--keepParent", appPath, zipPath], { stdio: "pipe" })

        console.info(`[notarize-fiveandtwo] Submitting ${appName}.app to notarytool...`)
        submitToNotarytool(zipPath, { appleId, appleIdPassword, teamId })
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }

    console.info(`[notarize-fiveandtwo] Stapling notarization ticket...`)
    await stapleWithRetry(appPath)
}
