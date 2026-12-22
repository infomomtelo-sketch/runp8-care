import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var lock: AppLock?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.tintColor = Brand.teal
        window.rootViewController = WebViewController()
        window.makeKeyAndVisible()
        self.window = window
        lock = AppLock(scene: scene)
        lock?.appOpened()
    }

    func sceneDidEnterBackground(_ scene: UIScene) { lock?.wentToBackground() }
    func sceneWillEnterForeground(_ scene: UIScene) { lock?.cameBack() }
}

enum Brand {
    static let teal = UIColor(red: 0x0F / 255, green: 0x6E / 255, blue: 0x56 / 255, alpha: 1)
    static let dark = UIColor(red: 0x0F / 255, green: 0x3D / 255, blue: 0x32 / 255, alpha: 1)
}
