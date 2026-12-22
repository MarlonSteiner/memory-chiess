import AuthenticationServices
import Capacitor
import CryptoKit
import GoogleMobileAds
import UIKit
import UserMessagingPlatform

/// What the web game asks the phone for. The game calls these through `Native.call` in config.js.
@objc(ChiessNativePlugin)
public class ChiessNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ChiessNativePlugin"
    public let jsName = "ChiessNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "signInWithApple", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "signInWithGoogle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepareAds", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showAd", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelAd", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "showAdPrivacy", returnType: CAPPluginReturnPromise)
    ]

    private var signInCall: CAPPluginCall?
    private var webSession: ASWebAuthenticationSession?
    private var adsStarted = false
    private var ad: RewardedAd?
    private var adCall: CAPPluginCall?
    private var earned = false
    private var wanted = false // the player is on the empty-purse screen

    private var screen: UIViewController? { bridge?.viewController }
}

// MARK: - Sign in with Apple

extension ChiessNativePlugin: ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    /// Resolves with `idToken` and `code`, or with nothing if the player closed the sheet.
    @objc func signInWithApple(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.signInCall = call
            // No scopes: the game needs neither a name nor an email address.
            let controller = ASAuthorizationController(authorizationRequests: [ASAuthorizationAppleIDProvider().createRequest()])
            controller.delegate = self
            controller.presentationContextProvider = self
            controller.performRequests()
        }
    }

    public func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        screen?.view.window ?? ASPresentationAnchor()
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard let apple = authorization.credential as? ASAuthorizationAppleIDCredential,
              let token = apple.identityToken.flatMap({ String(data: $0, encoding: .utf8) }) else {
            signInCall?.reject("No token")
            return
        }
        let code = apple.authorizationCode.flatMap { String(data: $0, encoding: .utf8) }
        signInCall?.resolve(["idToken": token, "code": code ?? ""])
    }

    public func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        if (error as? ASAuthorizationError)?.code == .canceled {
            signInCall?.resolve([:])
        } else {
            signInCall?.reject(error.localizedDescription)
        }
    }
}

// MARK: - Sign in with Google

extension ChiessNativePlugin: ASWebAuthenticationPresentationContextProviding {
    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        screen?.view.window ?? ASPresentationAnchor()
    }

    /// Google's own page in Apple's sign-in window (the flow for installed apps, with PKCE).
    @objc func signInWithGoogle(_ call: CAPPluginCall) {
        guard let client = call.getString("clientId"), !client.isEmpty else {
            call.reject("No Google client ID")
            return
        }
        let scheme = client.split(separator: ".").reversed().joined(separator: ".")
        let redirect = "\(scheme):/signin"
        let verifier = Self.random()
        let state = Self.random()
        var page = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")!
        page.queryItems = [
            URLQueryItem(name: "client_id", value: client),
            URLQueryItem(name: "redirect_uri", value: redirect),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: "openid"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "prompt", value: "select_account"),
            URLQueryItem(name: "code_challenge", value: Self.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))),
            URLQueryItem(name: "code_challenge_method", value: "S256")
        ]
        DispatchQueue.main.async {
            let session = ASWebAuthenticationSession(url: page.url!, callbackURLScheme: scheme) { back, error in
                self.webSession = nil
                if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { return call.resolve([:]) }
                let items = back.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems } ?? []
                let value = { (name: String) in items.first { $0.name == name }?.value }
                if value("error") == "access_denied" { return call.resolve([:]) }
                guard let code = value("code"), value("state") == state else { return call.reject("No code") }
                self.trade(code, client: client, redirect: redirect, verifier: verifier, for: call)
            }
            session.presentationContextProvider = self
            self.webSession = session
            if !session.start() { call.reject("Couldn't open Google") }
        }
    }

    private func trade(_ code: String, client: String, redirect: String, verifier: String, for call: CAPPluginCall) {
        var form = URLComponents()
        form.queryItems = [
            URLQueryItem(name: "client_id", value: client),
            URLQueryItem(name: "code", value: code),
            URLQueryItem(name: "code_verifier", value: verifier),
            URLQueryItem(name: "grant_type", value: "authorization_code"),
            URLQueryItem(name: "redirect_uri", value: redirect)
        ]
        var request = URLRequest(url: URL(string: "https://oauth2.googleapis.com/token")!, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        // A plus sign means a space in a form, so a real one has to be written out.
        request.httpBody = form.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B").data(using: .utf8)
        URLSession.shared.dataTask(with: request) { data, _, error in
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            if let token = json?["id_token"] as? String {
                call.resolve(["idToken": token])
            } else {
                call.reject(error?.localizedDescription ?? "No token")
            }
        }.resume()
    }

    private static func random() -> String { base64url(Data((0..<32).map { _ in UInt8.random(in: 0...255) })) }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

// MARK: - Rewarded ads

extension ChiessNativePlugin: FullScreenContentDelegate {
    /// The ad slot from the build settings. Debug builds use Google's test ads. A release build without a real
    /// slot has no ads at all, so test ads can't end up on the App Store.
    private var slot: String? {
        guard let id = Bundle.main.object(forInfoDictionaryKey: "RewardedAdUnit") as? String, id.hasPrefix("ca-app-pub-") else { return nil }
        #if !DEBUG
        // Google's sample IDs never go out: not as the slot, and not as the app ID in Info.plist.
        let app = Bundle.main.object(forInfoDictionaryKey: "GADApplicationIdentifier") as? String ?? ""
        if id.hasPrefix("ca-app-pub-3940256099942544") || app.hasPrefix("ca-app-pub-3940256099942544") { return nil }
        #endif
        return id
    }

    /// Asks for consent where the law wants it (Google's own form), then starts the ads.
    /// Nothing about ads runs before a player opens the empty-purse screen.
    @objc func prepareAds(_ call: CAPPluginCall) {
        guard slot != nil else { return call.resolve(["available": false, "privacy": false]) }
        DispatchQueue.main.async {
            self.wanted = true
            let consent = ConsentInformation.shared
            let done = {
                if consent.canRequestAds && !self.adsStarted {
                    self.adsStarted = true
                    MobileAds.shared.requestConfiguration.maxAdContentRating = .general
                    MobileAds.shared.start(completionHandler: nil)
                }
                call.resolve([
                    "available": consent.canRequestAds,
                    "privacy": consent.privacyOptionsRequirementStatus == .required
                ])
            }
            consent.requestConsentInfoUpdate(with: RequestParameters()) { _ in
                guard consent.consentStatus == .required, consent.formStatus == .available else { return done() }
                ConsentForm.load { form, _ in
                    // The form can take a while. By then the player may be in a game.
                    guard let form, let screen = self.screen, self.wanted else { return done() }
                    form.present(from: screen) { _ in done() }
                }
            }
        }
    }

    /// Resolves with `rewarded` once the ad is closed again.
    @objc func showAd(_ call: CAPPluginCall) {
        guard let slot, adsStarted else { return call.reject("Ads aren't ready") }
        DispatchQueue.main.async {
            guard self.adCall == nil else { return call.reject("One ad at a time") }
            self.adCall = call
            self.earned = false
            let request = Request()
            let extras = Extras()
            extras.additionalParameters = ["npa": "1"] // never ads based on what the player does elsewhere
            request.register(extras)
            RewardedAd.load(with: slot, request: request) { ad, error in
                guard self.adCall === call else { return } // called off while it was loading
                guard let ad, let screen = self.screen else {
                    self.adCall = nil
                    return call.reject(error?.localizedDescription ?? "No ad")
                }
                self.ad = ad
                ad.fullScreenContentDelegate = self
                ad.present(from: screen) { self.earned = true }
            }
        }
    }

    /// The player left the empty-purse screen. An ad that is still loading won't open; one that is playing goes on.
    @objc func cancelAd(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.wanted = false
            if self.ad == nil {
                self.adCall?.resolve(["rewarded": false, "cancelled": true])
                self.adCall = nil
            }
            call.resolve()
        }
    }

    public func adDidDismissFullScreenContent(_ ad: FullScreenPresentingAd) {
        adCall?.resolve(["rewarded": earned])
        adCall = nil
        self.ad = nil
    }

    public func ad(_ ad: FullScreenPresentingAd, didFailToPresentFullScreenContentWithError error: Error) {
        adCall?.reject(error.localizedDescription)
        adCall = nil
        self.ad = nil
    }

    @objc func showAdPrivacy(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            ConsentForm.presentPrivacyOptionsForm(from: self.screen) { _ in call.resolve() }
        }
    }
}
