import fs from "fs"
import http from "http"
import type { AddressInfo } from "net"
import os from "os"
import path from "path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { UNSIGNED_PAYLOAD, buildS3Target, cacheControlForFile, contentTypeForFile, isAllowedReleaseFilename, loadS3Config, mergeLatestManifest, signAwsV4Request, uploadReleaseArtifacts } from "../../../../scripts/s3-release-upload.js"

describe("self-hosted S3 release uploader", () => {
    it("strictly allowlists release manifests and installers", () => {
        expect(isAllowedReleaseFilename("latest.json")).toBe(true)
        expect(isAllowedReleaseFilename("latest-mac.yml")).toBe(true)
        expect(isAllowedReleaseFilename("latest.yml")).toBe(true)
        expect(isAllowedReleaseFilename("latest-linux.yml")).toBe(true)
        expect(isAllowedReleaseFilename("beta-mac.yml")).toBe(true)
        expect(isAllowedReleaseFilename("beta.yml")).toBe(true)
        expect(isAllowedReleaseFilename("beta-linux.yml")).toBe(true)
        expect(cacheControlForFile("beta-mac.yml")).toBe("public, max-age=60")
        expect(cacheControlForFile("beta.yml")).toBe("public, max-age=60")
        expect(cacheControlForFile("beta-linux.yml")).toBe("public, max-age=60")
        expect(isAllowedReleaseFilename("5and2-FreeShow-1.6.9-beta.1-mac-arm64.dmg")).toBe(true)
        expect(isAllowedReleaseFilename("5and2-FreeShow-1.6.9-beta.1-mac-x64.zip.blockmap")).toBe(true)
        expect(isAllowedReleaseFilename("5and2-FreeShow-1.6.9-win-x64.exe")).toBe(true)
        expect(isAllowedReleaseFilename("5and2-FreeShow-1.6.9-linux-x86_64.AppImage")).toBe(true)
        expect(isAllowedReleaseFilename("5and2-FreeShow-1.6.9-linux-amd64.deb")).toBe(true)

        expect(isAllowedReleaseFilename("../latest.json")).toBe(false)
        expect(isAllowedReleaseFilename("sub/latest.json")).toBe(false)
        expect(isAllowedReleaseFilename(".env.local")).toBe(false)
        expect(isAllowedReleaseFilename("5and2-FreeShow-1.6.9..dmg")).toBe(false)
        expect(isAllowedReleaseFilename("5and2-FreeShow-1.6.9-mac-arm64.sh")).toBe(false)
        expect(isAllowedReleaseFilename("FreeShow-1.6.9-mac-arm64.dmg")).toBe(false)
        expect(isAllowedReleaseFilename("")).toBe(false)
    })

    it("supports both path-style and virtual-hosted-style S3 URLs", () => {
        const pathStyle = loadS3Config({
            STORAGE_S3_ENDPOINT: "http://127.0.0.1:9100",
            STORAGE_S3_REGION: "us-east-1",
            STORAGE_S3_BUCKET: "my-bucket",
            STORAGE_S3_ACCESS_KEY_ID: "ak",
            STORAGE_S3_SECRET_ACCESS_KEY: "sk",
            STORAGE_S3_FORCE_PATH_STYLE: "true"
        })
        expect(buildS3Target(pathStyle, "stub/freeshow-releases/latest.json").href).toBe("http://127.0.0.1:9100/my-bucket/stub/freeshow-releases/latest.json")

        const virtualHosted = loadS3Config({
            STORAGE_S3_ENDPOINT: "https://nbg1.your-objectstorage.com",
            STORAGE_S3_REGION: "nbg1",
            STORAGE_S3_BUCKET: "5and2-prod",
            STORAGE_S3_ACCESS_KEY_ID: "ak",
            STORAGE_S3_SECRET_ACCESS_KEY: "sk",
            STORAGE_S3_FORCE_PATH_STYLE: "false"
        })
        expect(buildS3Target(virtualHosted, "stub/freeshow-releases/latest.json").href).toBe("https://5and2-prod.nbg1.your-objectstorage.com/stub/freeshow-releases/latest.json")
    })

    it("produces deterministic AWS SigV4 Authorization headers", () => {
        const headers = signAwsV4Request({
            method: "PUT",
            url: new URL("https://5and2-prod.nbg1.your-objectstorage.com/stub/freeshow-releases/latest.json"),
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" },
            payloadHash: UNSIGNED_PAYLOAD,
            region: "nbg1",
            accessKeyId: "test-access",
            secretAccessKey: "test-secret",
            date: new Date("2026-12-30T12:00:00.000Z")
        })

        expect(headers["x-amz-date"]).toBe("20261230T120000Z")
        expect(headers["x-amz-content-sha256"]).toBe(UNSIGNED_PAYLOAD)
        expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=test-access\/20261230\/nbg1\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)

        // Re-running with identical inputs produces identical signature
        const again = signAwsV4Request({
            method: "PUT",
            url: new URL("https://5and2-prod.nbg1.your-objectstorage.com/stub/freeshow-releases/latest.json"),
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60" },
            payloadHash: UNSIGNED_PAYLOAD,
            region: "nbg1",
            accessKeyId: "test-access",
            secretAccessKey: "test-secret",
            date: new Date("2026-12-30T12:00:00.000Z")
        })
        expect(again.Authorization).toBe(headers.Authorization)
    })

    it("merges platforms for the same version, resets on new version, and prefers AppImage over deb", () => {
        const merged = mergeLatestManifest({
            version: "1.7.0",
            releasedAt: "2026-12-30T12:00:00.000Z",
            existing: {
                version: "1.7.0",
                changelog: "Notes",
                platforms: {
                    "mac-arm64": { file: "5and2-FreeShow-1.7.0-mac-arm64.dmg", size: 123 },
                    win: { file: "../evil.exe", size: 1 }
                }
            },
            uploadedFiles: [
                { name: "5and2-FreeShow-1.7.0-linux-amd64.deb", size: 500 },
                { name: "5and2-FreeShow-1.7.0-linux-x86_64.AppImage", size: 600 },
                { name: "5and2-FreeShow-1.7.0-win-x64.exe", size: 700 }
            ]
        })

        expect(merged).toEqual({
            version: "1.7.0",
            releasedAt: "2026-12-30T12:00:00.000Z",
            changelog: "Notes",
            platforms: {
                "mac-arm64": { file: "5and2-FreeShow-1.7.0-mac-arm64.dmg", size: 123 },
                linux: { file: "5and2-FreeShow-1.7.0-linux-x86_64.AppImage", size: 600 },
                win: { file: "5and2-FreeShow-1.7.0-win-x64.exe", size: 700 }
            }
        })

        const reset = mergeLatestManifest({
            version: "1.8.0",
            releasedAt: "2027-01-01T00:00:00.000Z",
            existing: merged,
            uploadedFiles: [{ name: "5and2-FreeShow-1.8.0-mac-x64.dmg", size: 999 }]
        })
        expect(reset.platforms).toEqual({
            "mac-x64": { file: "5and2-FreeShow-1.8.0-mac-x64.dmg", size: 999 }
        })
        expect(reset.changelog).toBe("")
    })

    describe("streaming upload against a mock S3 server", () => {
        let server: http.Server
        let distDir: string
        let endpoint = ""
        const uploads: { method: string; url: string; auth?: string; sha256?: string; contentType?: string; cacheControl?: string; body: Buffer }[] = []

        beforeAll(async () => {
            distDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "freeshow-s3-dist-"))
            await fs.promises.writeFile(path.join(distDir, "5and2-FreeShow-1.7.0-mac-arm64.dmg"), Buffer.from("fake-dmg-bytes"))
            await fs.promises.writeFile(path.join(distDir, "latest-mac.yml"), "version: 1.7.0\n")
            await fs.promises.writeFile(path.join(distDir, "builder-debug.yml"), "should-be-ignored")
            await fs.promises.writeFile(path.join(distDir, ".env.local"), "SECRET=never-upload")

            server = http.createServer((req, res) => {
                const chunks: Buffer[] = []
                req.on("data", (c) => chunks.push(c))
                req.on("end", () => {
                    const body = Buffer.concat(chunks)
                    if (req.method === "GET" && req.url === "/test-bucket/stub/freeshow-releases/latest.json") {
                        return res.writeHead(200, { "Content-Type": "application/json" }).end(
                            JSON.stringify({
                                version: "1.7.0",
                                releasedAt: "2026-12-29T00:00:00.000Z",
                                changelog: "",
                                platforms: { win: { file: "5and2-FreeShow-1.7.0-win-x64.exe", size: 42 } }
                            })
                        )
                    }
                    uploads.push({
                        method: req.method || "",
                        url: req.url || "",
                        auth: req.headers.authorization,
                        sha256: req.headers["x-amz-content-sha256"] as string | undefined,
                        contentType: req.headers["content-type"],
                        cacheControl: req.headers["cache-control"],
                        body
                    })
                    res.writeHead(200).end()
                })
            })
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
            endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        })

        afterAll(async () => {
            server?.closeAllConnections()
            server?.close()
            if (distDir) await fs.promises.rm(distDir, { recursive: true, force: true })
        })

        it("streams allowlisted files with UNSIGNED-PAYLOAD, skips non-allowlisted files, and uploads merged latest.json last", async () => {
            const config = loadS3Config({
                STORAGE_S3_ENDPOINT: endpoint,
                STORAGE_S3_REGION: "us-east-1",
                STORAGE_S3_BUCKET: "test-bucket",
                STORAGE_S3_ACCESS_KEY_ID: "ak-test",
                STORAGE_S3_SECRET_ACCESS_KEY: "sk-test",
                STORAGE_S3_FORCE_PATH_STYLE: "true"
            })

            const manifest = await uploadReleaseArtifacts({ distDir, version: "1.7.0", config })

            expect(uploads.map((u) => u.url)).toEqual(["/test-bucket/stub/freeshow-releases/5and2-FreeShow-1.7.0-mac-arm64.dmg", "/test-bucket/stub/freeshow-releases/latest-mac.yml", "/test-bucket/stub/freeshow-releases/latest.json"])

            expect(uploads[0].auth).toMatch(/^AWS4-HMAC-SHA256 Credential=ak-test\//)
            expect(uploads[0].sha256).toBe(UNSIGNED_PAYLOAD)
            expect(uploads[0].cacheControl).toBe(cacheControlForFile("5and2-FreeShow-1.7.0-mac-arm64.dmg"))
            expect(uploads[0].contentType).toBe(contentTypeForFile("5and2-FreeShow-1.7.0-mac-arm64.dmg"))
            expect(uploads[0].body.toString()).toBe("fake-dmg-bytes")

            expect(uploads[1].cacheControl).toBe("public, max-age=60")
            expect(uploads[2].cacheControl).toBe("public, max-age=60")
            expect(uploads[2].sha256).toMatch(/^[0-9a-f]{64}$/)

            const parsedLatest = JSON.parse(uploads[2].body.toString("utf8"))
            expect(parsedLatest).toEqual(manifest)
            expect(parsedLatest.platforms).toEqual({
                win: { file: "5and2-FreeShow-1.7.0-win-x64.exe", size: 42 },
                "mac-arm64": { file: "5and2-FreeShow-1.7.0-mac-arm64.dmg", size: 14 }
            })
        })
    })
})
