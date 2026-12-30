const { notarize } = require("@electron/notarize")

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
    console.info(`[notarize-fiveandtwo] Notarizing ${appName}.app (app.5and2.freeshow)...`)

    return await notarize({
        appBundleId: "app.5and2.freeshow",
        appPath: `${appOutDir}/${appName}.app`,
        appleId,
        appleIdPassword,
        teamId
    })
}
