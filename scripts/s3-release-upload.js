const crypto = require("crypto")
const fs = require("fs")
const http = require("http")
const https = require("https")
const path = require("path")

const S3_PREFIX = "stub/freeshow-releases/"
const PUBLIC_URL_BASE = "https://5and2.app/downloads/freeshow"
const MANIFEST_NAMES = new Set(["latest.json", "latest-mac.yml", "latest.yml", "latest-linux.yml", "beta-mac.yml", "beta.yml", "beta-linux.yml"])
const INSTALLER_RE = /^5and2-FreeShow-[0-9A-Za-z._-]+\.(dmg|zip|exe|AppImage|deb|blockmap)$/
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD"

function isAllowedReleaseFilename(name) {
    if (typeof name !== "string" || !name) return false
    if (name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) return false
    return MANIFEST_NAMES.has(name) || INSTALLER_RE.test(name)
}

function contentTypeForFile(name) {
    if (name.endsWith(".json")) return "application/json; charset=utf-8"
    if (name.endsWith(".yml")) return "application/yaml; charset=utf-8"
    if (name.endsWith(".dmg")) return "application/x-apple-diskimage"
    if (name.endsWith(".zip")) return "application/zip"
    if (name.endsWith(".exe")) return "application/vnd.microsoft.portable-executable"
    if (name.endsWith(".deb")) return "application/vnd.debian.binary-package"
    return "application/octet-stream"
}

function cacheControlForFile(name) {
    return MANIFEST_NAMES.has(name) ? "public, max-age=60" : "public, max-age=31536000, immutable"
}

function platformKeyForFile(name) {
    if (/-mac-arm64\.dmg$/.test(name)) return { key: "mac-arm64", priority: 2 }
    if (/-mac-x64\.dmg$/.test(name)) return { key: "mac-x64", priority: 2 }
    if (/-win-[0-9A-Za-z._-]+\.exe$/.test(name)) return { key: "win", priority: 2 }
    if (/-linux-[0-9A-Za-z._-]+\.AppImage$/.test(name)) return { key: "linux", priority: 2 }
    if (/-linux-[0-9A-Za-z._-]+\.deb$/.test(name)) return { key: "linux", priority: 1 }
    return null
}

function mergeLatestManifest({ version, existing, uploadedFiles, releasedAt, changelog }) {
    const sameVersion = existing && typeof existing === "object" && existing.version === version
    const platforms = {}

    if (sameVersion && existing.platforms && typeof existing.platforms === "object") {
        for (const [key, entry] of Object.entries(existing.platforms)) {
            if (!["mac-arm64", "mac-x64", "win", "linux"].includes(key)) continue
            if (entry && isAllowedReleaseFilename(entry.file) && typeof entry.size === "number" && entry.size >= 0) {
                platforms[key] = { file: entry.file, size: entry.size }
            }
        }
    }

    const bestPriority = {}
    for (const { name, size } of uploadedFiles) {
        if (!isAllowedReleaseFilename(name)) continue
        const match = platformKeyForFile(name)
        if (!match) continue
        if (bestPriority[match.key] !== undefined && bestPriority[match.key] > match.priority) continue
        bestPriority[match.key] = match.priority
        platforms[match.key] = { file: name, size }
    }

    return {
        version,
        releasedAt: releasedAt || new Date().toISOString(),
        changelog: typeof changelog === "string" ? changelog : sameVersion && typeof existing.changelog === "string" ? existing.changelog : "",
        platforms
    }
}

function loadS3Config(env) {
    const required = ["STORAGE_S3_ENDPOINT", "STORAGE_S3_BUCKET", "STORAGE_S3_ACCESS_KEY_ID", "STORAGE_S3_SECRET_ACCESS_KEY"]
    const missing = required.filter((key) => !env[key] || !String(env[key]).trim())
    if (missing.length) {
        throw new Error(`Missing required S3 environment variable(s) in .env.local: ${missing.join(", ")}`)
    }

    const endpointRaw = String(env.STORAGE_S3_ENDPOINT).trim()
    let endpoint
    try {
        endpoint = new URL(endpointRaw)
    } catch {
        throw new Error("Invalid STORAGE_S3_ENDPOINT: must be a valid http:// or https:// URL")
    }
    if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
        throw new Error("Invalid STORAGE_S3_ENDPOINT: only http: and https: protocols are supported")
    }

    const region = String(env.STORAGE_S3_REGION || "us-east-1").trim() || "us-east-1"
    const bucket = String(env.STORAGE_S3_BUCKET).trim()
    const accessKeyId = String(env.STORAGE_S3_ACCESS_KEY_ID).trim()
    const secretAccessKey = String(env.STORAGE_S3_SECRET_ACCESS_KEY).trim()
    const forcePathStyleRaw = String(env.STORAGE_S3_FORCE_PATH_STYLE ?? "true")
        .trim()
        .toLowerCase()
    const forcePathStyle = forcePathStyleRaw !== "false" && forcePathStyleRaw !== "0"

    return { endpoint, region, bucket, accessKeyId, secretAccessKey, forcePathStyle }
}

function encodeRfc3986(value) {
    return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
}

function encodeS3Path(key) {
    return key.split("/").map(encodeRfc3986).join("/")
}

function buildS3Target(config, key) {
    const basePath = config.endpoint.pathname.replace(/\/+$/, "")
    const encodedKey = encodeS3Path(key)
    const target = new URL(config.endpoint.origin)

    if (config.forcePathStyle) {
        target.pathname = `${basePath}/${encodeRfc3986(config.bucket)}/${encodedKey}`
    } else {
        target.hostname = `${config.bucket}.${config.endpoint.hostname}`
        target.pathname = `${basePath}/${encodedKey}`
    }

    return target
}

function sha256Hex(data) {
    return crypto.createHash("sha256").update(data).digest("hex")
}

function hmac(key, data) {
    return crypto.createHmac("sha256", key).update(data, "utf8").digest()
}

function formatAmzDate(date) {
    return date.toISOString().replace(/[:-]|\.\d{3}/g, "")
}

function signAwsV4Request({ method, url, headers = {}, payloadHash, region, service = "s3", accessKeyId, secretAccessKey, date = new Date() }) {
    const amzDate = formatAmzDate(date)
    const dateStamp = amzDate.slice(0, 8)
    const host = url.host

    const normalizedHeaders = {
        host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate
    }

    for (const [k, v] of Object.entries(headers)) {
        if (v === undefined || v === null) continue
        normalizedHeaders[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ")
    }

    const sortedKeys = Object.keys(normalizedHeaders).sort()
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join("")
    const signedHeaders = sortedKeys.join(";")

    const canonicalRequest = [method.toUpperCase(), url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n")

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n")

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp)
    const kRegion = hmac(kDate, region)
    const kService = hmac(kRegion, service)
    const kSigning = hmac(kService, "aws4_request")
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex")

    return {
        ...headers,
        host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    }
}

function s3GetJson(config, key) {
    const target = buildS3Target(config, key)
    const headers = signAwsV4Request({
        method: "GET",
        url: target,
        payloadHash: sha256Hex(""),
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
    })
    const client = target.protocol === "http:" ? http : https

    return new Promise((resolve, reject) => {
        const req = client.request(target, { method: "GET", headers, timeout: 30_000 }, (res) => {
            const status = res.statusCode || 0
            const chunks = []
            res.on("data", (chunk) => chunks.push(chunk))
            res.on("end", () => {
                if (status === 404) return resolve(null)
                const body = Buffer.concat(chunks).toString("utf8")
                if (status < 200 || status >= 300) {
                    return reject(new Error(`S3 GET ${key} failed with HTTP ${status}`))
                }
                try {
                    resolve(body ? JSON.parse(body) : null)
                } catch {
                    resolve(null)
                }
            })
        })
        req.on("timeout", () => req.destroy(new Error(`S3 GET ${key} timed out`)))
        req.on("error", reject)
        req.end()
    })
}

function s3PutBuffer(config, key, buffer, { contentType, cacheControl }) {
    const target = buildS3Target(config, key)
    const headers = signAwsV4Request({
        method: "PUT",
        url: target,
        headers: {
            "content-type": contentType,
            "cache-control": cacheControl,
            "content-length": buffer.length
        },
        payloadHash: sha256Hex(buffer),
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
    })
    const client = target.protocol === "http:" ? http : https

    return new Promise((resolve, reject) => {
        const req = client.request(target, { method: "PUT", headers, timeout: 60_000 }, (res) => {
            const status = res.statusCode || 0
            res.resume()
            res.on("end", () => {
                if (status < 200 || status >= 300) {
                    return reject(new Error(`S3 PUT ${key} failed with HTTP ${status}`))
                }
                resolve()
            })
        })
        req.on("timeout", () => req.destroy(new Error(`S3 PUT ${key} timed out`)))
        req.on("error", reject)
        req.end(buffer)
    })
}

async function s3PutFile(config, key, filePath, { contentType, cacheControl }) {
    const stat = await fs.promises.stat(filePath)
    const target = buildS3Target(config, key)
    const headers = signAwsV4Request({
        method: "PUT",
        url: target,
        headers: {
            "content-type": contentType,
            "cache-control": cacheControl,
            "content-length": stat.size
        },
        payloadHash: UNSIGNED_PAYLOAD,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey
    })
    const client = target.protocol === "http:" ? http : https

    await new Promise((resolve, reject) => {
        const req = client.request(target, { method: "PUT", headers, timeout: 10 * 60_000 }, (res) => {
            const status = res.statusCode || 0
            res.resume()
            res.on("end", () => {
                if (status < 200 || status >= 300) {
                    return reject(new Error(`S3 PUT ${key} failed with HTTP ${status}`))
                }
                resolve()
            })
        })
        req.on("timeout", () => req.destroy(new Error(`S3 PUT ${key} timed out`)))
        req.on("error", reject)

        const stream = fs.createReadStream(filePath)
        stream.on("error", (err) => {
            req.destroy(err)
            reject(err)
        })
        stream.pipe(req)
    })
}

async function uploadReleaseArtifacts({ distDir, version, config, changelog }) {
    const entries = await fs.promises.readdir(distDir, { withFileTypes: true })
    const toUpload = []

    for (const entry of entries) {
        if (!entry.isFile()) continue
        if (entry.name === "latest.json") continue
        if (!isAllowedReleaseFilename(entry.name)) continue
        const fullPath = path.join(distDir, entry.name)
        const stat = await fs.promises.stat(fullPath)
        toUpload.push({ name: entry.name, fullPath, size: stat.size })
    }

    if (!toUpload.length) {
        throw new Error(`No allowlisted release artifacts found in ${distDir}`)
    }

    // Upload installers, blockmaps, and platform yml manifests first.
    toUpload.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of toUpload) {
        const key = `${S3_PREFIX}${item.name}`
        console.log(`[release:5and2] Uploading ${item.name} (${item.size} bytes) -> ${key}`)
        await s3PutFile(config, key, item.fullPath, {
            contentType: contentTypeForFile(item.name),
            cacheControl: cacheControlForFile(item.name)
        })
    }

    // Merge with existing latest.json for same version, then upload latest.json LAST.
    const latestKey = `${S3_PREFIX}latest.json`
    const existing = await s3GetJson(config, latestKey)
    const manifest = mergeLatestManifest({
        version,
        existing,
        uploadedFiles: toUpload.map(({ name, size }) => ({ name, size })),
        changelog
    })
    const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8")
    console.log(`[release:5and2] Uploading latest.json (${manifestBuffer.length} bytes) -> ${latestKey}`)
    await s3PutBuffer(config, latestKey, manifestBuffer, {
        contentType: contentTypeForFile("latest.json"),
        cacheControl: cacheControlForFile("latest.json")
    })

    console.log(`[release:5and2] Published ${toUpload.length} artifact(s) + latest.json to ${PUBLIC_URL_BASE}`)
    return manifest
}

module.exports = {
    S3_PREFIX,
    PUBLIC_URL_BASE,
    UNSIGNED_PAYLOAD,
    isAllowedReleaseFilename,
    contentTypeForFile,
    cacheControlForFile,
    mergeLatestManifest,
    loadS3Config,
    buildS3Target,
    signAwsV4Request,
    uploadReleaseArtifacts
}
