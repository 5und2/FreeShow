import { beforeEach, describe, expect, it, vi } from "vitest"
import { ToMain } from "../../../types/IPC/ToMain"
import { sendToMain } from "../../IPC/main"
import { fiveAndTwoAccess, fiveAndTwoConnect } from "./connect"
import { FIVEANDTWO_PROTOCOL, findFiveAndTwoDeepLinkArg, flushPendingFiveAndTwoDeepLink, handleFiveAndTwoDeepLink, parseFiveAndTwoDeepLink, resetFiveAndTwoDeepLinkStateForTests } from "./deeplink"
import { fiveAndTwoLoadServices } from "./request"

const mockWindow = vi.hoisted(() => ({
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn()
}))

vi.mock("electron", () => ({
    app: { setAsDefaultProtocolClient: vi.fn() }
}))
vi.mock("../../index", () => ({
    getMainWindow: () => mockWindow
}))
vi.mock("../../IPC/main", () => ({
    sendToMain: vi.fn()
}))
vi.mock("./connect", () => ({
    fiveAndTwoAccess: vi.fn(),
    fiveAndTwoConnect: vi.fn()
}))
vi.mock("./request", () => ({
    fiveAndTwoLoadServices: vi.fn()
}))

const EVENT_ID = "00000000-0000-4000-8000-00000000e001"

describe("freeshow-5and2:// deep-links", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        resetFiveAndTwoDeepLinkStateForTests()
    })

    it("parses valid open and connect deep-links", () => {
        expect(FIVEANDTWO_PROTOCOL).toBe("freeshow-5and2")
        expect(parseFiveAndTwoDeepLink(`freeshow-5and2://open?event=${EVENT_ID}`)).toEqual({ kind: "open", eventId: EVENT_ID })
        expect(parseFiveAndTwoDeepLink(`freeshow-5and2://OPEN/?event=${EVENT_ID.toUpperCase()}`)).toEqual({ kind: "open", eventId: EVENT_ID })
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://connect")).toEqual({ kind: "connect" })
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://connect/")).toEqual({ kind: "connect" })
    })

    it("rejects invalid schemes, paths, credentials, ports, and non-UUID event params", () => {
        expect(parseFiveAndTwoDeepLink("https://5and2.app/open?event=" + EVENT_ID)).toBeNull()
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://open?event=not-a-uuid")).toBeNull()
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://open")).toBeNull()
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://open?event=" + EVENT_ID + "%20DROP")).toBeNull()
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://open/extra?event=" + EVENT_ID)).toBeNull()
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://user:pass@connect")).toBeNull()
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://connect:8080")).toBeNull()
        expect(parseFiveAndTwoDeepLink("freeshow-5and2://evil?url=https://evil.example")).toBeNull()
        expect(parseFiveAndTwoDeepLink("")).toBeNull()
    })

    it("finds the first valid deep-link in argv", () => {
        expect(findFiveAndTwoDeepLinkArg(["/app/freeshow", "--flag", "freeshow-5and2://open?event=bad", `freeshow-5and2://open?event=${EVENT_ID}`])).toBe(`freeshow-5and2://open?event=${EVENT_ID}`)
        expect(findFiveAndTwoDeepLinkArg(["/app/freeshow", "https://5and2.app"])).toBeNull()
    })

    it("queues cold-start deep-link until flushPendingFiveAndTwoDeepLink runs", async () => {
        vi.mocked(fiveAndTwoAccess).mockReturnValue({ access_token: "tok", token_type: "Bearer", scope: "presentation", api_base_url: "https://5and2.app/api/presentation/v1", created_at: 0 })
        vi.mocked(fiveAndTwoLoadServices).mockResolvedValue(undefined)

        const handled = await handleFiveAndTwoDeepLink(`freeshow-5and2://open?event=${EVENT_ID}`)
        expect(handled).toBe(true)
        expect(fiveAndTwoLoadServices).not.toHaveBeenCalled()
        expect(sendToMain).not.toHaveBeenCalled()

        await flushPendingFiveAndTwoDeepLink()
        expect(mockWindow.show).toHaveBeenCalled()
        expect(mockWindow.focus).toHaveBeenCalled()
        expect(fiveAndTwoConnect).not.toHaveBeenCalled()
        expect(fiveAndTwoLoadServices).toHaveBeenCalledWith({ eventId: EVENT_ID })
        expect(sendToMain).toHaveBeenCalledWith(ToMain.FIVEANDTWO_OPEN_PROJECT, { projectId: `fiveandtwo_${EVENT_ID}` })
    })

    it("connects first on open when disconnected, and handles connect deep-link", async () => {
        await flushPendingFiveAndTwoDeepLink()

        vi.mocked(fiveAndTwoAccess).mockReturnValue(null)
        vi.mocked(fiveAndTwoConnect).mockResolvedValue({ access_token: "new", token_type: "Bearer", scope: "presentation", api_base_url: "https://5and2.app/api/presentation/v1", created_at: 0 })

        await handleFiveAndTwoDeepLink(`freeshow-5and2://open?event=${EVENT_ID}`)
        expect(fiveAndTwoConnect).toHaveBeenCalledTimes(1)
        expect(fiveAndTwoLoadServices).toHaveBeenCalledWith({ eventId: EVENT_ID })

        vi.clearAllMocks()
        await handleFiveAndTwoDeepLink("freeshow-5and2://connect")
        expect(mockWindow.focus).toHaveBeenCalled()
        expect(fiveAndTwoConnect).toHaveBeenCalledTimes(1)
        expect(fiveAndTwoLoadServices).not.toHaveBeenCalled()
    })
})
