import XCTest

/// Runs in CI against the live site: what a person sees, plus the parts the
/// shell adds. Screenshots are kept with the build.
final class ShellTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = true
        app = XCUIApplication()
    }

    private func open(_ url: String? = nil) {
        if let url { app.launchEnvironment["T22_START"] = url }
        app.launch()
    }

    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name
        a.lifetime = .keepAlways
        add(a)
        // The same screen as text, so the build log alone shows what was there.
        let labels = app.debugDescription.split(separator: "\n").filter { $0.contains("label: '") }
        for l in labels.prefix(70) { print("SCREEN \(name) |", l.trimmingCharacters(in: .whitespaces).prefix(190)) }
    }

    private func see(_ text: String, _ seconds: TimeInterval = 45) {
        let e = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
        let found = e.waitForExistence(timeout: seconds)
        if !found { shot("missing-\(text)") }
        XCTAssertTrue(found, "did not see: \(text)")
    }

    func test1LoginHasNoGoogleButton() {
        open()
        sleep(12)
        shot("1-first-screen")
        XCTAssertFalse(app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'google'")).firstMatch.exists)
    }

    func test2SampleHome() {
        open("https://title22.app/?demo=1")
        see("Compliance dashboard")
        sleep(4)
        shot("2-sample-home")
    }

    /// The shell's own parts, on a page this test writes itself.
    func test3DialogsReportsAndDownloads() {
        let page = """
        <meta name=viewport content='width=device-width'><style>button{display:block;font-size:22px;margin:24px}</style>
        <button onclick="document.title=confirm('Really?')?'yes':'no';out.textContent='said '+document.title">Confirm</button>
        <button onclick="w=window.open('','_blank');w.document.write('<h1>Audit packet</h1>');w.document.close();w.print()">Report</button>
        <button onclick="a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob(['hello']));a.download='record.txt';document.body.append(a);a.click()">Download</button>
        <button onclick="fetch('https://title22-ai.infomomtelo.workers.dev/health').then(()=>out.textContent='ai sent',()=>out.textContent='ai held')">Ask</button>
        <p id=out>ready</p>
        """
        app.launchEnvironment["T22_HTML"] = page
        app.launch()
        let web = app.webViews.firstMatch

        web.buttons["Confirm"].tap()
        app.alerts.buttons["OK"].tap()
        see("said yes", 5)

        web.buttons["Ask"].tap()
        see("Use Tello", 5)
        shot("3-ai-permission")
        app.webViews.buttons["Not now"].tap()
        see("ai held", 5)

        web.buttons["Download"].tap()
        // The share sheet: Save to Files, Print, Mail, AirDrop.
        let sheet = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier == 'ActivityListView' OR label CONTAINS[c] 'Save to Files' OR label CONTAINS[c] 'record'")).firstMatch
        let shared = sheet.waitForExistence(timeout: 25)
        shot("4-download")
        XCTAssertTrue(shared, "the share sheet never opened for a download")
        app.terminate()
        app.launch()
        XCTAssertTrue(web.buttons["Report"].waitForExistence(timeout: 30))

        web.buttons["Report"].tap()
        sleep(4)
        shot("5-report-print")
        XCTAssertFalse(web.buttons["Report"].isHittable, "the report never opened over the page")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'printer' OR label CONTAINS[c] 'print'")).firstMatch.exists)
    }
}
