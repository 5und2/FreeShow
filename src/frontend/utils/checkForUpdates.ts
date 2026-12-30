import { get } from "svelte/store"
import { activePopup, alertUpdates, isDev, popupData, special } from "./../stores"

interface UpdateData {
    latestVersion: string
    changelog: string
    hasUpdate: boolean
}

export async function getUpdateData(currentVersion: string, includeBeta: boolean): Promise<UpdateData> {
    const response = await fetch("https://5and2.app/downloads/freeshow/latest.json", { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error(`Update check failed: HTTP ${response.status}`)
    const data = await response.json()

    const latestVersion = typeof data?.version === "string" ? data.version : ""
    const changelog = typeof data?.changelog === "string" ? data.changelog : ""
    const isBlockedBeta = !includeBeta && latestVersion.includes("-beta")

    return {
        latestVersion,
        changelog,
        hasUpdate: !!latestVersion && !isBlockedBeta && currentVersion !== latestVersion
    }
}

export function checkForUpdates(currentVersion: string) {
    if (get(isDev) || get(alertUpdates) === false) return
    const includeBeta = currentVersion.includes("-beta") || get(special).betaVersionAlert

    getUpdateData(currentVersion, includeBeta)
        .then(({ latestVersion, changelog, hasUpdate }) => {
            if (get(activePopup) !== null) return
            if (!hasUpdate) return

            popupData.set({ changelog, latestVersion })
            activePopup.set("new_update")
        })
        .catch((error) => {
            console.warn(error)
        })
}
