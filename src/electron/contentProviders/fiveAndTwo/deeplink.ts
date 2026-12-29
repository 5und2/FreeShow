/**
 * WARNING: This file should ONLY be accessed through FiveAndTwoProvider or app startup hooks.
 */

import { app } from "electron"
import path from "path"
import { ToMain } from "../../../types/IPC/ToMain"
import { getMainWindow } from "../../index"
import { sendToMain } from "../../IPC/main"
import { fiveAndTwoAccess, fiveAndTwoConnect } from "./connect"
import { PROJECT_ID_PREFIX } from "./mapping"
import { fiveAndTwoLoadServices } from "./request"

export const FIVEANDTWO_PROTOCOL = "freeshow-5and2"

const MAX_DEEPLINK_LENGTH = 2048
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type FiveAndTwoDeepLink = { kind: "open"; eventId: string } | { kind: "connect" }

let pendingDeepLink: string | null = null
let windowReady = false

/**
 * Strictly parses `freeshow-5and2://open?event=<uuid>` and `freeshow-5and2://connect`.
 * Rejects any other scheme, host, path, credentials, port, or non-UUID event parameter.
 */
export function parseFiveAndTwoDeepLink(rawUrl: string): FiveAndTwoDeepLink | null {
    if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > MAX_DEEPLINK_LENGTH) return null
    if (!rawUrl.toLowerCase().startsWith(`${FIVEANDTWO_PROTOCOL}://`)) return null

    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return null
    }

    if (url.protocol !== `${FIVEANDTWO_PROTOCOL}:`) return null
    if (url.username || url.password || url.port) return null
    if (url.pathname && url.pathname !== "/") return null

    const action = url.hostname.toLowerCase()
    if (action === "connect") return { kind: "connect" }
    if (action === "open") {
        const eventId = url.searchParams.get("event")
        if (!eventId || !UUID_RE.test(eventId)) return null
        return { kind: "open", eventId: eventId.toLowerCase() }
    }

    return null
}

/** Finds the first valid `freeshow-5and2://` URL in a process argv list. */
export function findFiveAndTwoDeepLinkArg(argv: string[]): string | null {
    for (const arg of argv) {
        if (typeof arg === "string" && arg.toLowerCase().startsWith(`${FIVEANDTWO_PROTOCOL}://`) && parseFiveAndTwoDeepLink(arg)) {
            return arg
        }
    }
    return null
}

/** Registers the `freeshow-5and2://` protocol handler with the OS. */
export function registerFiveAndTwoDeepLink(): void {
    try {
        if (process.defaultApp && process.argv.length >= 2) {
            app.setAsDefaultProtocolClient(FIVEANDTWO_PROTOCOL, process.execPath, [path.resolve(process.argv[1])])
        } else {
            app.setAsDefaultProtocolClient(FIVEANDTWO_PROTOCOL)
        }
    } catch (err) {
        console.warn(`Could not register ${FIVEANDTWO_PROTOCOL}:// protocol handler:`, err)
    }
}

function focusMainWindow(): void {
    const win = getMainWindow()
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
}

/**
 * Handles a `freeshow-5and2://` deep-link URL. On cold start (before `flushPendingFiveAndTwoDeepLink()`
 * marks the main window ready), the URL is queued instead of dropped.
 */
export async function handleFiveAndTwoDeepLink(rawUrl: string): Promise<boolean> {
    const link = parseFiveAndTwoDeepLink(rawUrl)
    if (!link) return false

    if (!windowReady) {
        pendingDeepLink = rawUrl
        return true
    }

    focusMainWindow()

    if (link.kind === "connect") {
        await fiveAndTwoConnect()
        return true
    }

    if (!fiveAndTwoAccess()) {
        const access = await fiveAndTwoConnect()
        if (!access) return true
    }

    await fiveAndTwoLoadServices({ eventId: link.eventId })
    sendToMain(ToMain.FIVEANDTWO_OPEN_PROJECT, { projectId: PROJECT_ID_PREFIX + link.eventId })
    return true
}

/** Marks the main window ready and processes any deep-link queued during cold start. */
export async function flushPendingFiveAndTwoDeepLink(): Promise<void> {
    windowReady = true
    if (!pendingDeepLink) return
    const url = pendingDeepLink
    pendingDeepLink = null
    await handleFiveAndTwoDeepLink(url)
}

/** Test-only helper to reset queued state between tests. */
export function resetFiveAndTwoDeepLinkStateForTests(): void {
    pendingDeepLink = null
    windowReady = false
}
