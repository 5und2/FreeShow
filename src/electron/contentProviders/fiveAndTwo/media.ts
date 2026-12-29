/**
 * WARNING: This file should ONLY be accessed through FiveAndTwoProvider.
 * Use ContentProviderRegistry or FiveAndTwoProvider instead.
 */

import fs from "fs"
import http from "http"
import https from "https"
import path from "path"
import { getDataFolderPath } from "../../utils/files"
import type { FiveAndTwoAuthData } from "./connect"
import type { PlansDocument, WireAgendaAttachment } from "./wire"

const DOWNLOAD_TIMEOUT_MS = 60_000

const MIME_EXTENSIONS: { [mime: string]: string } = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
    "image/svg+xml": ".svg",
    "image/avif": ".avif",
    "image/tiff": ".tiff",
    "application/pdf": ".pdf",
    "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/vnd.openxmlformats-officedocument.presentationml.slideshow": ".ppsx",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/ogg": ".ogg",
    "audio/flac": ".flac",
    "audio/aac": ".aac",
    "audio/opus": ".opus",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-msvideo": ".avi",
    "video/x-matroska": ".mkv",
    "video/mpeg": ".mpeg"
}

function sanitizeSegment(input: string, fallback: string): string {
    const cleaned = input
        .replace(/[/\\:*?"<>|\x00-\x1f]/g, "_")
        .replace(/\.\.+/g, "_")
        .replace(/^\.+/, "")
        .replace(/\s+/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 120)
    return cleaned || fallback
}

function extensionFromMime(mimeType: string): string {
    const normalized = (mimeType || "").split(";")[0].trim().toLowerCase()
    return MIME_EXTENSIONS[normalized] || ""
}

/** Deterministic, traversal-safe filename `<assetId>_<safeName>`. */
export function attachmentFileName(attachment: WireAgendaAttachment): string {
    const safeAssetId = sanitizeSegment(attachment.assetId, "asset")
    const rawName = attachment.filename ? path.basename(attachment.filename.replace(/\\/g, "/")) : attachment.title || "file"
    const parsed = path.posix.parse(rawName)
    const rawExt = parsed.ext.toLowerCase()
    const validExt = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : extensionFromMime(attachment.mimeType)
    const safeBase = sanitizeSegment(parsed.name || attachment.title || "file", "file")
    return `${safeAssetId}_${safeBase}${validExt}`
}

/**
 * Resolves a relative or absolute attachment URL against `apiBaseUrl` and enforces same-origin
 * so the Bearer token is never sent to a third-party host. Supports `http:` and `https:` only.
 */
export function resolveAttachmentUrl(attachmentUrl: string, apiBaseUrl: string): URL | null {
    if (!attachmentUrl || typeof attachmentUrl !== "string") return null
    try {
        const base = new URL(apiBaseUrl)
        if (base.protocol !== "http:" && base.protocol !== "https:") return null

        const target = new URL(attachmentUrl, base)
        if (target.protocol !== "http:" && target.protocol !== "https:") return null
        if (target.origin !== base.origin) return null

        return target
    } catch {
        return null
    }
}

async function isCacheHit(targetPath: string, sizeBytes: number | null): Promise<boolean> {
    try {
        const stat = await fs.promises.stat(targetPath)
        if (!stat.isFile()) return false
        if (sizeBytes !== null && sizeBytes >= 0) return stat.size === sizeBytes
        return stat.size > 0
    } catch {
        return false
    }
}

async function streamToFile(url: URL, token: string, targetPath: string): Promise<void> {
    const partPath = `${targetPath}.part`
    const client = url.protocol === "http:" ? http : https

    try {
        await new Promise<void>((resolve, reject) => {
            let settled = false
            const fail = (err: unknown) => {
                if (settled) return
                settled = true
                reject(err)
            }

            const request = client.request(
                url,
                {
                    method: "GET",
                    headers: { Authorization: `Bearer ${token}` },
                    timeout: DOWNLOAD_TIMEOUT_MS
                },
                (response) => {
                    const status = response.statusCode || 0
                    if (status < 200 || status >= 300) {
                        response.resume()
                        return fail(new Error(`HTTP ${status} downloading attachment`))
                    }

                    const fileStream = fs.createWriteStream(partPath)
                    response.on("error", (err) => {
                        fileStream.destroy()
                        fail(err)
                    })
                    fileStream.on("error", (err) => {
                        response.destroy()
                        fail(err)
                    })
                    fileStream.on("finish", () => {
                        fileStream.close((err) => {
                            if (err) return fail(err)
                            if (!settled) {
                                settled = true
                                resolve()
                            }
                        })
                    })
                    response.pipe(fileStream)
                }
            )
            request.on("timeout", () => request.destroy(new Error("Attachment download timed out")))
            request.on("error", fail)
            request.end()
        })

        await fs.promises.rename(partPath, targetPath)
    } catch (err) {
        await fs.promises.unlink(partPath).catch(() => undefined)
        throw err
    }
}

/**
 * Downloads and caches all media attachments for the selected events into `<dataRoot>/5and2/media`.
 * Returns a Map from `assetId` to the local absolute file path.
 * Never throws for a single failed attachment: failures are logged and skipped.
 */
export async function downloadFiveAndTwoAttachments(plans: PlansDocument, access: FiveAndTwoAuthData, eventId?: string): Promise<Map<string, string>> {
    const mediaPaths = new Map<string, string>()
    const events = plans.events.filter((event) => !eventId || event.id === eventId)
    const attachments: WireAgendaAttachment[] = []
    const seenAssets = new Set<string>()

    for (const event of events) {
        for (const row of event.agenda) {
            if (!row.attachments?.length) continue
            for (const attachment of row.attachments) {
                if (typeof attachment?.assetId !== "string" || !attachment.assetId || seenAssets.has(attachment.assetId)) continue
                seenAssets.add(attachment.assetId)
                attachments.push(attachment)
            }
        }
    }

    if (!attachments.length) return mediaPaths

    const mediaDir = path.resolve(getDataFolderPath("fiveandtwo", "media"))
    await fs.promises.mkdir(mediaDir, { recursive: true })

    for (const attachment of attachments) {
        const targetUrl = resolveAttachmentUrl(attachment.url, access.api_base_url)
        if (!targetUrl) {
            console.warn(`Skipping 5and2 attachment ${attachment.assetId}: invalid or cross-origin URL`)
            continue
        }

        const fileName = attachmentFileName(attachment)
        const targetPath = path.resolve(mediaDir, fileName)
        if (!targetPath.startsWith(mediaDir + path.sep)) {
            console.warn(`Skipping 5and2 attachment ${attachment.assetId}: unsafe target path`)
            continue
        }

        if (await isCacheHit(targetPath, attachment.sizeBytes)) {
            mediaPaths.set(attachment.assetId, targetPath)
            continue
        }

        try {
            await streamToFile(targetUrl, access.access_token, targetPath)
            mediaPaths.set(attachment.assetId, targetPath)
        } catch (err) {
            console.warn(`Could not download 5and2 attachment ${attachment.assetId}:`, err)
        }
    }

    return mediaPaths
}
