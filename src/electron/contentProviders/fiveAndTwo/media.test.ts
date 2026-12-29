import fs from "fs"
import http from "http"
import type { AddressInfo } from "net"
import os from "os"
import path from "path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { FiveAndTwoAuthData } from "./connect"
import { attachmentFileName, downloadFiveAndTwoAttachments, resolveAttachmentUrl } from "./media"
import type { PlansDocument, WireAgendaAttachment } from "./wire"

const mediaState = vi.hoisted(() => ({ dir: "" }))
vi.mock("../../utils/files", () => ({
    getDataFolderPath: () => mediaState.dir
}))

const IMG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PDF_BYTES = Buffer.from("%PDF-1.4\n%5and2 test\n")
const VID_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])

let server: http.Server
let foreignServer: http.Server
let baseUrl = ""
let foreignBaseUrl = ""
let requests: { path: string; auth?: string }[] = []
let foreignRequests: { path: string; auth?: string }[] = []

function makePlans(attachments: WireAgendaAttachment[]): PlansDocument {
    return {
        schema: "presentation/v1",
        organisation: { name: "Test", ccliLicenseNumber: null },
        events: [
            {
                id: "00000000-0000-4000-8000-00000000e001",
                title: "Service",
                startsAt: "2026-10-18T08:00:00.000Z",
                endsAt: "2026-10-18T09:00:00.000Z",
                timezone: "Europe/Berlin",
                agenda: [
                    {
                        kind: "item",
                        id: "00000000-0000-4000-8000-00000000a001",
                        parentId: null,
                        title: "Intro",
                        startsAt: "2026-10-18T08:00:00.000Z",
                        endsAt: "2026-10-18T08:05:00.000Z",
                        durationMinutes: 5,
                        attachments
                    }
                ]
            }
        ],
        songs: []
    }
}

function makeAccess(): FiveAndTwoAuthData {
    return {
        access_token: "secret-bearer-token",
        token_type: "Bearer",
        scope: "presentation",
        api_base_url: `${baseUrl}/api/presentation/v1`,
        created_at: 0
    }
}

beforeAll(async () => {
    mediaState.dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "freeshow-5and2-media-"))

    server = http.createServer((req, res) => {
        requests.push({ path: req.url || "", auth: req.headers.authorization })
        if (req.headers.authorization !== "Bearer secret-bearer-token") {
            return res.writeHead(401).end("unauthorized")
        }
        if (req.url === "/api/presentation/v1/assets/img-1") {
            return res.writeHead(200, { "Content-Type": "image/png" }).end(IMG_BYTES)
        }
        if (req.url === "/api/presentation/v1/assets/pdf-1") {
            return res.writeHead(200, { "Content-Type": "application/pdf" }).end(PDF_BYTES)
        }
        if (req.url === "/api/presentation/v1/assets/vid-1") {
            return res.writeHead(200, { "Content-Type": "video/mp4" }).end(VID_BYTES)
        }
        if (req.url === "/api/presentation/v1/assets/err-1") {
            return res.writeHead(500).end("boom")
        }
        if (req.url === "/api/presentation/v1/assets/redirect-1") {
            return res.writeHead(302, { Location: `${foreignBaseUrl}/leak` }).end()
        }
        res.writeHead(404).end("not found")
    })

    foreignServer = http.createServer((req, res) => {
        foreignRequests.push({ path: req.url || "", auth: req.headers.authorization })
        res.writeHead(200).end("evil")
    })

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    await new Promise<void>((resolve) => foreignServer.listen(0, "127.0.0.1", resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    foreignBaseUrl = `http://127.0.0.1:${(foreignServer.address() as AddressInfo).port}`
})

afterAll(async () => {
    server?.closeAllConnections()
    server?.close()
    foreignServer?.closeAllConnections()
    foreignServer?.close()
    if (mediaState.dir) await fs.promises.rm(mediaState.dir, { recursive: true, force: true })
})

beforeEach(async () => {
    requests = []
    foreignRequests = []
    const entries = await fs.promises.readdir(mediaState.dir)
    await Promise.all(entries.map((entry) => fs.promises.rm(path.join(mediaState.dir, entry), { force: true })))
})

describe("5and2 agenda media attachments", () => {
    it("sanitizes filenames against traversal and derives extensions from mimeType", () => {
        const traversal = attachmentFileName({
            id: "1",
            assetId: "../asset/id",
            title: "Evil",
            filename: "../../etc/passwd",
            kind: "image",
            mimeType: "image/png",
            sizeBytes: null,
            url: "/api/presentation/v1/assets/1"
        })
        expect(traversal).not.toContain("..")
        expect(traversal).not.toContain("/")
        expect(traversal).not.toContain("\\")
        expect(traversal.endsWith(".png")).toBe(true)
    })

    it("enforces same-origin and http/https protocols", () => {
        expect(resolveAttachmentUrl("/api/presentation/v1/assets/1", "https://5and2.app/api/presentation/v1")?.href).toBe("https://5and2.app/api/presentation/v1/assets/1")
        expect(resolveAttachmentUrl("https://5and2.app/api/presentation/v1/assets/1", "https://5and2.app/api/presentation/v1")?.href).toBe("https://5and2.app/api/presentation/v1/assets/1")
        expect(resolveAttachmentUrl("https://evil.example/a.png", "https://5and2.app/api/presentation/v1")).toBeNull()
        expect(resolveAttachmentUrl("http://5and2.app/api/presentation/v1/assets/1", "https://5and2.app/api/presentation/v1")).toBeNull()
        expect(resolveAttachmentUrl("file:///etc/passwd", "https://5and2.app/api/presentation/v1")).toBeNull()
    })

    it("downloads image, PDF, and video with Bearer header and hits cache on second sync", async () => {
        const plans = makePlans([
            { id: "1", assetId: "img-1", title: "Background", filename: "bg.png", kind: "image", mimeType: "image/png", sizeBytes: IMG_BYTES.length, url: "/api/presentation/v1/assets/img-1" },
            { id: "2", assetId: "pdf-1", title: "Handout", filename: null, kind: "document", mimeType: "application/pdf", sizeBytes: PDF_BYTES.length, url: "/api/presentation/v1/assets/pdf-1" },
            { id: "3", assetId: "vid-1", title: "Countdown", filename: "countdown.mp4", kind: "video", mimeType: "video/mp4", sizeBytes: null, url: `${baseUrl}/api/presentation/v1/assets/vid-1` }
        ])

        const first = await downloadFiveAndTwoAttachments(plans, makeAccess())
        expect(first.size).toBe(3)
        expect(requests).toHaveLength(3)
        expect(requests.every((r) => r.auth === "Bearer secret-bearer-token")).toBe(true)
        expect(await fs.promises.readFile(first.get("img-1")!)).toEqual(IMG_BYTES)
        expect(first.get("pdf-1")!.endsWith(".pdf")).toBe(true)
        expect(await fs.promises.readFile(first.get("pdf-1")!)).toEqual(PDF_BYTES)
        expect(await fs.promises.readFile(first.get("vid-1")!)).toEqual(VID_BYTES)

        requests = []
        const second = await downloadFiveAndTwoAttachments(plans, makeAccess())
        expect(second).toEqual(first)
        expect(requests).toHaveLength(0)
    })

    it("refuses cross-origin URLs and does not follow redirects to third-party hosts", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
        const plans = makePlans([
            { id: "1", assetId: "cross-1", title: "Evil", filename: "evil.png", kind: "image", mimeType: "image/png", sizeBytes: null, url: `${foreignBaseUrl}/steal-token` },
            { id: "2", assetId: "redir-1", title: "Redirect", filename: "redir.png", kind: "image", mimeType: "image/png", sizeBytes: null, url: "/api/presentation/v1/assets/redirect-1" }
        ])

        const result = await downloadFiveAndTwoAttachments(plans, makeAccess())
        warn.mockRestore()

        expect(result.size).toBe(0)
        expect(foreignRequests).toHaveLength(0)
    })

    it("cleans up .part files on HTTP error and continues syncing remaining attachments", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
        const plans = makePlans([
            { id: "1", assetId: "err-1", title: "Broken", filename: "broken.png", kind: "image", mimeType: "image/png", sizeBytes: null, url: "/api/presentation/v1/assets/err-1" },
            { id: "2", assetId: "img-1", title: "Valid", filename: "valid.png", kind: "image", mimeType: "image/png", sizeBytes: IMG_BYTES.length, url: "/api/presentation/v1/assets/img-1" }
        ])

        const result = await downloadFiveAndTwoAttachments(plans, makeAccess())
        warn.mockRestore()

        expect(result.size).toBe(1)
        expect(result.has("img-1")).toBe(true)
        const files = await fs.promises.readdir(mediaState.dir)
        expect(files.some((f) => f.endsWith(".part"))).toBe(false)
    })
})
