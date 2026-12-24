import SafariServices
import UIKit
import WebKit

/// Title22 itself is the live app at title22.app, so every fix published there
/// is in the phone app at once. This class supplies what a web view does not:
/// printing, downloads, dialogs, pop-up reports, payments in Safari, offline.
final class WebViewController: UIViewController {
    static let home = URL(string: "https://title22.app/#login")!
    private static let ownHosts: Set<String> = ["title22.app", "www.title22.app"]

    /// Set when this controller shows a window the page opened (a printable
    /// report, the course portal).
    private let popupConfiguration: WKWebViewConfiguration?
    private(set) var webView: WKWebView!
    private let offline = OfflineView()
    private let spinner = UIActivityIndicatorView(style: .large)
    private var downloads: [ObjectIdentifier: URL] = [:]
    private var lastTried = WebViewController.home

    init(popup configuration: WKWebViewConfiguration? = nil) {
        popupConfiguration = configuration
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private var isPopup: Bool { popupConfiguration != nil }
    override var preferredStatusBarStyle: UIStatusBarStyle { isPopup ? .default : .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = isPopup ? .systemBackground : Brand.teal

        let configuration = popupConfiguration ?? Self.makeConfiguration(handler: self)
        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = !isPopup
        #if DEBUG
        if #available(iOS 16.4, *) { webView.isInspectable = true }
        #endif
        offline.isHidden = true
        offline.onRetry = { [weak self] in self?.retry() }
        spinner.color = Brand.teal
        spinner.hidesWhenStopped = true

        let guide = view.safeAreaLayoutGuide
        for v in [webView!, offline, spinner] as [UIView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(v)
        }
        for v in [webView!, offline] as [UIView] {
            NSLayoutConstraint.activate([
                v.topAnchor.constraint(equalTo: guide.topAnchor),
                v.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
                v.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
                v.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            ])
        }
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])

        if isPopup {
            navigationItem.leftBarButtonItem = UIBarButtonItem(
                systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.dismiss(animated: true) })
            navigationItem.rightBarButtonItem = UIBarButtonItem(
                title: "Print", image: UIImage(systemName: "printer"),
                primaryAction: UIAction { [weak self] _ in self?.printPage() })
        } else {
            #if DEBUG
            if let html = ProcessInfo.processInfo.environment["T22_HTML"] {
                webView.loadHTMLString(html, baseURL: Self.home)
                return
            }
            #endif
            spinner.startAnimating()
            webView.load(URLRequest(url: Self.startURL))
        }
    }

    private static var startURL: URL {
        #if DEBUG
        if let s = ProcessInfo.processInfo.environment["T22_START"], let u = URL(string: s) { return u }
        #endif
        return home
    }

    private static func makeConfiguration(handler: WKScriptMessageHandler) -> WKWebViewConfiguration {
        let c = WKWebViewConfiguration()
        c.applicationNameForUserAgent = "Title22App-iOS/1.0"
        c.allowsInlineMediaPlayback = true
        c.mediaTypesRequiringUserActionForPlayback = []
        // Reports open their window after an await, which no longer counts as a tap.
        c.preferences.javaScriptCanOpenWindowsAutomatically = true
        let source = Bundle.main.url(forResource: "bridge", withExtension: "js")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""
        c.userContentController.addUserScript(
            WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        c.userContentController.add(WeakHandler(handler), name: "t22")
        return c
    }

    private func retry() {
        offline.isHidden = true
        spinner.startAnimating()
        webView.load(URLRequest(url: lastTried))
    }

    private static func isOwn(_ url: URL) -> Bool { ownHosts.contains(url.host?.lowercased() ?? "") }
    /// Payments leave the app for the real Safari, never an embedded page.
    private static func isPayment(_ url: URL) -> Bool {
        let h = url.host?.lowercased() ?? ""
        return h == "stripe.com" || h.hasSuffix(".stripe.com") || h == "title22-addon-pay.pages.dev"
    }

    private func openOutside(_ url: URL) {
        if ["http", "https"].contains(url.scheme?.lowercased() ?? ""), !Self.isPayment(url), presentedViewController == nil {
            let safari = SFSafariViewController(url: url)
            safari.preferredControlTintColor = Brand.teal
            present(safari, animated: true)
        } else {
            UIApplication.shared.open(url)
        }
    }

    func printPage() {
        // A report prints itself the moment it is written, while its screen is
        // still sliding in, and iOS shows nothing over a moving screen.
        if navigationController?.isBeingPresented == true || view.window == nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
                if self?.isPopup == true, self?.navigationController?.presentingViewController == nil { return }
                self?.printPage()
            }
            return
        }
        guard UIPrintInteractionController.isPrintingAvailable else { return }
        let c = UIPrintInteractionController.shared
        let info = UIPrintInfo.printInfo()
        info.outputType = .general
        info.jobName = webView.title?.isEmpty == false ? webView.title! : "Title22"
        c.printInfo = info
        c.printFormatter = webView.viewPrintFormatter()
        if UIDevice.current.userInterfaceIdiom == .pad {
            c.present(from: CGRect(x: view.bounds.midX, y: view.safeAreaInsets.top, width: 1, height: 1),
                      in: view, animated: true)
        } else {
            c.present(animated: true)
        }
    }

    private func share(_ file: URL) {
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        sheet.completionWithItemsHandler = { _, _, _, _ in
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
        present(sheet, animated: true)
    }
}

// MARK: - Messages from bridge.js

extension WebViewController: WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        // A page the web view should not be showing gets nothing.
        let host = message.frameInfo.securityOrigin.host
        guard message.frameInfo.isMainFrame, host.isEmpty || Self.ownHosts.contains(host) else { return }
        switch message.body as? String {
        case "print": (Self.popup(for: message.webView, under: self) ?? self).printPage()
        case "signedIn": AppLock.offer(from: self)
        default: break
        }
    }

    private static func popup(for web: WKWebView?, under vc: WebViewController) -> WebViewController? {
        let nav = vc.presentedViewController as? UINavigationController
        guard let top = nav?.viewControllers.first as? WebViewController, top.webView === web else { return nil }
        return top
    }
}

/// WKUserContentController keeps its handler alive; this stops the cycle.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}

// MARK: - Navigation

extension WebViewController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if action.shouldPerformDownload { return decisionHandler(.download) }
        guard action.targetFrame?.isMainFrame ?? true else { return decisionHandler(.allow) }
        let scheme = url.scheme?.lowercased() ?? ""
        if ["about", "blob", "data"].contains(scheme) { return decisionHandler(.allow) }
        guard scheme == "https" || scheme == "http" else {
            decisionHandler(.cancel)
            UIApplication.shared.open(url)
            return
        }
        if Self.isPayment(url) {
            decisionHandler(.cancel)
            UIApplication.shared.open(url)
            if isPopup { dismiss(animated: true) }
            return
        }
        // A pop-up may go where the page sends it (the course portal signs the
        // person on there). The main screen only ever shows Title22.
        if isPopup || Self.isOwn(url) {
            if !isPopup { lastTried = url }
            return decisionHandler(.allow)
        }
        decisionHandler(.cancel)
        openOutside(url)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let download = disposition.lowercased().hasPrefix("attachment") || !response.canShowMIMEType
        decisionHandler(download ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { spinner.stopAnimating() }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        spinner.stopAnimating()
        let e = error as NSError
        // Cancelled, or handed to a download / another app: not a failure.
        if e.code == NSURLErrorCancelled || e.domain == "WebKitErrorDomain" { return }
        if !isPopup { offline.isHidden = false }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if isPopup { dismiss(animated: true) } else { webView.load(URLRequest(url: lastTried)) }
    }
}

// MARK: - Windows and dialogs

extension WebViewController: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        let url = action.request.url
        let blank = url == nil || url!.absoluteString.isEmpty || url!.scheme == "about"
        if let url, !blank, !Self.isOwn(url), url.scheme != "blob" {
            openOutside(url)
            return nil
        }
        guard presentedViewController == nil else { return nil }
        let popup = WebViewController(popup: configuration)
        popup.loadViewIfNeeded()
        let nav = UINavigationController(rootViewController: popup)
        nav.modalPresentationStyle = .fullScreen
        present(nav, animated: true)
        return popup.webView
    }

    func webViewDidClose(_ webView: WKWebView) { if isPopup { dismiss(animated: true) } }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        ask(message, cancel: nil) { _, _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        ask(message, cancel: "Cancel") { ok, _ in completionHandler(ok) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        ask(prompt, cancel: "Cancel", field: defaultText ?? "") { ok, text in completionHandler(ok ? text : nil) }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny) // Title22 photographs through the file picker only.
    }

    private func ask(_ message: String, cancel: String?, field: String? = nil,
                     then done: @escaping (Bool, String?) -> Void) {
        // WebKit aborts the app if a dialog is never answered, so a dialog that
        // cannot be shown is answered "no".
        guard view.window != nil, presentedViewController == nil else { return done(false, nil) }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        if let field { alert.addTextField { $0.text = field } }
        if let cancel { alert.addAction(UIAlertAction(title: cancel, style: .cancel) { _ in done(false, nil) }) }
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
            done(true, alert?.textFields?.first?.text)
        })
        present(alert, animated: true)
    }
}

// MARK: - Downloads

extension WebViewController: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent((suggestedFilename as NSString).lastPathComponent)
        downloads[ObjectIdentifier(download)] = file
        completionHandler(file)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { share(file) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        ask("The file could not be saved. Check your connection and try again.", cancel: nil) { _, _ in }
    }
}

final class OfflineView: UIView {
    var onRetry: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .systemBackground
        let title = UILabel()
        title.text = "Title22 can't connect"
        title.font = .preferredFont(forTextStyle: .title2)
        let body = UILabel()
        body.text = "Check your internet connection, then try again."
        body.font = .preferredFont(forTextStyle: .body)
        body.textColor = .secondaryLabel
        for l in [title, body] { l.numberOfLines = 0; l.textAlignment = .center; l.adjustsFontForContentSizeCategory = true }
        var config = UIButton.Configuration.filled()
        config.title = "Try again"
        config.baseBackgroundColor = Brand.teal
        config.buttonSize = .large
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in self?.onRetry?() })
        let stack = UIStackView(arrangedSubviews: [title, body, button])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 14
        stack.setCustomSpacing(24, after: body)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -32),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }
}
