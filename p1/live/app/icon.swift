// Draws the AI Room icon (the four-square room mark on the rail green) as a 1024 x 1024 PNG.
import AppKit

let size = 1024.0
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
let tile = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185)
NSColor(srgbRed: 0.114, green: 0.204, blue: 0.169, alpha: 1).setFill()
tile.fill()
let inner = NSBezierPath(roundedRect: NSRect(x: 262, y: 262, width: 500, height: 500), xRadius: 110, yRadius: 110)
NSColor(srgbRed: 0.188, green: 0.298, blue: 0.239, alpha: 1).setFill()
inner.fill()
NSColor(srgbRed: 0.341, green: 0.447, blue: 0.365, alpha: 1).setStroke()
inner.lineWidth = 10
inner.stroke()
let light = NSColor(srgbRed: 0.714, green: 0.824, blue: 0.690, alpha: 1)
let lit = NSColor(srgbRed: 0.886, green: 0.929, blue: 0.792, alpha: 1)
for (index, (x, y)) in [(352.0, 532.0), (532.0, 532.0), (352.0, 352.0), (532.0, 352.0)].enumerated() {
  (index == 3 ? lit : light).setFill()
  NSBezierPath(roundedRect: NSRect(x: x, y: y, width: 140, height: 140), xRadius: 34, yRadius: 34).fill()
}
image.unlockFocus()
let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
try! bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
