import UIKit
import UniformTypeIdentifiers

/// Runs in the system share sheet. No credentials or network access are needed here.
final class ShareViewController: UIViewController {
    private var started = false

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started, let context = extensionContext else { return }
        started = true
        let providers = context.inputItems.compactMap { $0 as? NSExtensionItem }
            .flatMap { $0.attachments ?? [] }
        guard let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.loop.mobile"),
              !providers.isEmpty, providers.count <= 30 else {
            finish("无法接收，请检查共享权限或一次选择不超过 30 项")
            return
        }
        let inbox = group.appendingPathComponent("LoopIncoming", isDirectory: true)
        stage(providers[...], inbox)
    }

    private func stage(_ remaining: ArraySlice<NSItemProvider>, _ inbox: URL) {
        guard let provider = remaining.first else {
            finish("已暂存到 Loop。请在移动版「文件」中确认发送。")
            return
        }
        guard let type = provider.registeredTypeIdentifiers.first(where: {
            UTType($0)?.conforms(to: .data) == true
        }) else { finish("无法读取这个文件"); return }
        provider.loadFileRepresentation(forTypeIdentifier: type) { [weak self] url, error in
            let fs = FileManager.default
            let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            let stage = inbox.appendingPathComponent("." + id, isDirectory: true)
            do {
                guard let url = url, url.isFileURL,
                      try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                    throw CocoaError(.fileReadUnknown)
                }
                try fs.createDirectory(at: stage, withIntermediateDirectories: true)
                try fs.copyItem(at: url, to: stage.appendingPathComponent(url.lastPathComponent))
                try fs.moveItem(at: stage, to: inbox.appendingPathComponent(id, isDirectory: true))
                DispatchQueue.main.async { self?.stage(remaining.dropFirst(), inbox) }
            } catch {
                try? fs.removeItem(at: stage)
                DispatchQueue.main.async { self?.finish("暂存失败，请检查手机剩余空间") }
            }
        }
    }

    private func finish(_ message: String) {
        let alert = UIAlertController(title: "Loop", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "完成", style: .default) { _ in
            self.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
        })
        present(alert, animated: true)
    }
}
