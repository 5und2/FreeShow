import { describe, expect, it } from "vitest"
import example from "./__fixtures__/plans-v1.example.json"
import { attachmentProjectType, chordsOf, cursorTargetOf, plansToProjects, slideRefOf } from "./mapping"
import { parsePlansDocument, type PlansDocument, type WireAgendaAttachment } from "./wire"

// The fixture is 5and2's own contract example (5und2/5and2app libs/modules/presentation/src/__fixtures__).
const plans = parsePlansDocument(example) as PlansDocument

function layoutGroups(show: any): string[] {
    return show.layouts[show.settings.activeLayout].slides.map((slide: { id: string }) => show.slides[slide.id].group)
}

describe("5and2 plans to FreeShow projects", () => {
    it("parses the 5and2 contract example", () => {
        expect(plans).not.toBeNull()
        expect(parsePlansDocument({ ...example, schema: "presentation/v2" })).toBeNull()
    })

    it("makes one project per event with the agenda in order", () => {
        const { projects } = plansToProjects(plans)
        expect(projects).toHaveLength(1)
        const [project] = projects
        expect(project.id).toBe("fiveandtwo_00000000-0000-4000-8000-00000000e001")
        expect(project.folderName).toBe("Gemeinde am See")
        expect(project.scheduledTo).toBe(Date.parse("2026-10-18T08:00:00.000Z"))
        expect(project.items.map((item) => [item.type, item.name ?? item.id])).toEqual([
            ["section", "Ankommen und Lobpreis"],
            ["section", "Begrüßung"],
            ["show", "fiveandtwosong_00000000-0000-4000-8000-000000005a01"],
            ["show", "fiveandtwosong_00000000-0000-4000-8000-000000005b02"],
            ["section", "Wort"],
            ["section", "Predigt"]
        ])
        expect(project.items[1].scheduleLength).toBe(300)
    })

    it("plays a song in its sequence, reusing a recurring part", () => {
        const { shows } = plansToProjects(plans)
        const grosserGott = shows.find((show) => show.id.endsWith("5b02"))!
        expect(grosserGott.name).toBe("Großer Gott, wir loben dich (Gemeinde-Fassung)")
        expect(layoutGroups(grosserGott)).toEqual(["Strophe 1", "Refrain", "Strophe 1"])

        const refrain = Object.values(grosserGott.slides).find((slide) => slide.group === "Refrain")!
        expect(refrain.globalGroup).toBe("chorus")
        expect(refrain.children).toHaveLength(1)
    })

    it("projects the lyrics and keeps the chords for chord views", () => {
        const { shows } = plansToProjects(plans)
        const amazingGrace = shows.find((show) => show.id.endsWith("5a01"))!
        const firstSlide = amazingGrace.slides[amazingGrace.layouts[amazingGrace.settings.activeLayout].slides[0].id]
        const [item] = firstSlide.items
        expect(item.lines!.map((line) => line.text[0].value)).toEqual(["Amazing grace! How sweet the sound", "That saved a wretch like me!"])
        expect(item.chords?.enabled).toBeFalsy()
        expect(item.lines!.map((line) => line.chords?.map(({ pos, key }) => [pos, key]))).toEqual([
            [
                [1, "G"],
                [19, "C"],
                [29, "G"]
            ],
            [[25, "D"]]
        ])
        expect(amazingGrace.meta).toMatchObject({ title: "Amazing Grace", artist: "John Newton", CCLI: "22025", key: "G" })
    })

    it("drops chords that do not line up with the lyrics", () => {
        expect(chordsOf({ lyrics: "Holy", chordPro: "[D]Holy" }).map((chord) => chord.key)).toEqual(["D"])
        expect(chordsOf({ lyrics: "Holy, holy", chordPro: "[D]Holy" })).toEqual([])
        expect(chordsOf({ lyrics: "Holy", chordPro: "[D]Ho[ly" })).toEqual([])
    })

    it("names each slide by its part and slide index, so the output slide can be reported", () => {
        const { shows } = plansToProjects(plans)
        const grosserGott = shows.find((show) => show.id.endsWith("5b02"))!
        const layout = grosserGott.layouts[grosserGott.settings.activeLayout].slides
        expect(layout.map((slide) => slideRefOf(slide.id))).toEqual([
            { songVersionId: "00000000-0000-4000-8000-000000005b02", partId: "p1", slideIndex: 0 },
            { songVersionId: "00000000-0000-4000-8000-000000005b02", partId: "p2", slideIndex: 0 },
            { songVersionId: "00000000-0000-4000-8000-000000005b02", partId: "p1", slideIndex: 0 }
        ])
        expect(slideRefOf("a1b2c")).toBeNull()
    })

    it("finds the project item a cursor points at, also for a song played twice", () => {
        const [event] = plans.events
        const song = event.agenda[2]
        const twice = { ...event, agenda: [...event.agenda, { ...song, id: "00000000-0000-4000-8000-00000000a007" }] }
        expect(cursorTargetOf(twice, song.id)).toEqual({ itemId: "fiveandtwosong_00000000-0000-4000-8000-000000005a01", occurrence: 0 })
        expect(cursorTargetOf(twice, "00000000-0000-4000-8000-00000000a007")).toEqual({ itemId: "fiveandtwosong_00000000-0000-4000-8000-000000005a01", occurrence: 1 })
        expect(cursorTargetOf(twice, "00000000-0000-4000-8000-00000000a005")).toEqual({ itemId: "00000000-0000-4000-8000-00000000a005", occurrence: 0 })
        expect(cursorTargetOf(twice, null)).toBeNull()
    })

    it("refreshes one event without the songs of others", () => {
        expect(plansToProjects(plans, "00000000-0000-4000-8000-00000000ffff")).toEqual({ shows: [], projects: [] })
    })

    it("maps supported attachment types after their parent row and skips unsupported documents", () => {
        const make = (overrides: Partial<WireAgendaAttachment>): WireAgendaAttachment => ({
            id: "att-1",
            assetId: "asset-1",
            title: "Attachment",
            filename: "file.bin",
            kind: "document",
            mimeType: "application/octet-stream",
            sizeBytes: 10,
            url: "/api/presentation/v1/assets/asset-1",
            ...overrides
        })

        expect(attachmentProjectType(make({ kind: "image", mimeType: "image/png", filename: "bg.png" }))).toBe("image")
        expect(attachmentProjectType(make({ kind: "video", mimeType: "video/mp4", filename: "clip.mp4" }))).toBe("video")
        expect(attachmentProjectType(make({ kind: "audio", mimeType: "audio/mpeg", filename: "intro.mp3" }))).toBe("audio")
        expect(attachmentProjectType(make({ kind: "document", mimeType: "application/pdf", filename: "slides.pdf" }))).toBe("pdf")
        expect(attachmentProjectType(make({ kind: "document", mimeType: "application/octet-stream", filename: "slides.PDF" }))).toBe("pdf")
        expect(attachmentProjectType(make({ kind: "document", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", filename: "deck.bin" }))).toBe("ppt")
        expect(attachmentProjectType(make({ kind: "document", mimeType: "application/octet-stream", filename: "deck.ppt" }))).toBe("ppt")
        expect(attachmentProjectType(make({ kind: "document", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename: "notes.docx" }))).toBeNull()

        const enriched: PlansDocument = {
            ...plans,
            events: [
                {
                    ...plans.events[0],
                    agenda: plans.events[0].agenda.map((row) =>
                        row.id === "00000000-0000-4000-8000-00000000a006"
                            ? {
                                  ...row,
                                  attachments: [
                                      make({ id: "att-pdf", assetId: "asset-pdf", title: "Predigtfolien", filename: "predigt.pdf", kind: "document", mimeType: "application/pdf" }),
                                      make({ id: "att-docx", assetId: "asset-docx", title: "Notizen", filename: "notes.docx", kind: "document", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
                                      make({ id: "att-img", assetId: "asset-img", title: "Titelbild", filename: "cover.png", kind: "image", mimeType: "image/png" }),
                                      make({ id: "att-missing", assetId: "asset-missing", title: "Fehlend", filename: "missing.mp4", kind: "video", mimeType: "video/mp4" })
                                  ]
                              }
                            : row
                    )
                }
            ]
        }

        const mediaPaths = new Map([
            ["asset-pdf", "/cache/asset-pdf_predigt.pdf"],
            ["asset-docx", "/cache/asset-docx_notes.docx"],
            ["asset-img", "/cache/asset-img_cover.png"]
        ])

        const { projects } = plansToProjects(enriched, undefined, mediaPaths)
        expect(projects[0].items.slice(5)).toEqual([
            { type: "section", id: "00000000-0000-4000-8000-00000000a006", name: "Predigt", scheduleLength: 1800 },
            { type: "pdf", id: "/cache/asset-pdf_predigt.pdf", name: "Predigtfolien", scheduleLength: 0, providerItemId: "00000000-0000-4000-8000-00000000a006_att-pdf" },
            { type: "image", id: "/cache/asset-img_cover.png", name: "Titelbild", scheduleLength: 0, providerItemId: "00000000-0000-4000-8000-00000000a006_att-img" }
        ])

        // Fixture attachment also maps cleanly when present in mediaPaths
        const fixturePaths = new Map([["00000000-0000-4000-8000-00000000d001", "/cache/predigt.pdf"]])
        const fromFixture = plansToProjects(plans, undefined, fixturePaths).projects[0].items
        expect(fromFixture[fromFixture.length - 1]).toEqual({
            type: "pdf",
            id: "/cache/predigt.pdf",
            name: "Predigtfolien",
            scheduleLength: 0,
            providerItemId: "00000000-0000-4000-8000-00000000a006_00000000-0000-4000-8000-00000000f001"
        })
    })
})
