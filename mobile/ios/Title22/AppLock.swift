import LocalAuthentication
import UIKit

/// Face ID / Touch ID / device passcode in front of the app, and a plain cover
/// whenever the app leaves the screen so the app switcher never shows records.
/// The lock is offered once, after the first sign-in, and is per device.
final class AppLock: NSObject {
    static let enabledKey = "t22.lock.enabled"
    static let offeredKey = "t22.lock.offered"
    static let relockAfter: TimeInterval = 5 * 60 // same as the web app's idle lock

    private let window: UIWindow
    private let cover = CoverViewController()
    private var leftAt: Date?
    private var locked = false
    private var asking = false

    static var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    init(scene: UIWindowScene) {
        window = UIWindow(windowScene: scene)
        super.init()
        window.windowLevel = .alert + 1
        window.rootViewController = cover
        cover.onUnlock = { [weak self] in self?.ask() }
    }

    func appOpened() {
        guard Self.enabled else { return }
        locked = true
        show()
    }

    func wentToBackground() {
        leftAt = Date()
        show()
    }

    func cameBack() {
        if Self.enabled, let leftAt, Date().timeIntervalSince(leftAt) > Self.relockAfter { locked = true }
        leftAt = nil
        if locked { ask() } else { hide() }
    }

    private func show() { cover.setLocked(locked); window.isHidden = false }
    private func hide() { window.isHidden = true }

    private func ask() {
        guard locked, !asking else { return }
        cover.setLocked(true)
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            // The passcode was removed from the device, so there is nothing to
            // check against. Title22's own sign-in still protects the account.
            if (error as? LAError)?.code == .passcodeNotSet {
                UserDefaults.standard.set(false, forKey: Self.enabledKey)
                locked = false
                hide()
            }
            return
        }
        asking = true
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Open your facility's records") { ok, _ in
            DispatchQueue.main.async {
                self.asking = false
                guard ok else { return }
                self.locked = false
                self.hide()
            }
        }
    }

    static func offer(from vc: UIViewController) {
        let store = UserDefaults.standard
        guard !store.bool(forKey: offeredKey), vc.presentedViewController == nil,
              LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return }
        store.set(true, forKey: offeredKey)
        let alert = UIAlertController(
            title: "Lock Title22 on this device?",
            message: "Ask for Face ID, Touch ID or the device passcode when Title22 opens, and after 5 minutes away.",
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Not now", style: .cancel))
        let on = UIAlertAction(title: "Turn on", style: .default) { _ in store.set(true, forKey: enabledKey) }
        alert.addAction(on)
        alert.preferredAction = on
        vc.present(alert, animated: true)
    }
}

final class CoverViewController: UIViewController {
    var onUnlock: (() -> Void)?
    private let button = UIButton(type: .system)

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Brand.teal
        let mark = UIImageView(image: UIImage(named: "LaunchMark"))
        var config = UIButton.Configuration.filled()
        config.title = "Unlock"
        config.baseBackgroundColor = .white
        config.baseForegroundColor = Brand.teal
        config.cornerStyle = .capsule
        config.contentInsets = .init(top: 14, leading: 36, bottom: 14, trailing: 36)
        button.configuration = config
        button.isHidden = true
        button.addAction(UIAction { [weak self] _ in self?.onUnlock?() }, for: .touchUpInside)
        for v in [mark, button] { v.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(v) }
        NSLayoutConstraint.activate([
            mark.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            mark.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            button.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            button.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -48),
        ])
    }

    func setLocked(_ locked: Bool) { loadViewIfNeeded(); button.isHidden = !locked }
}
