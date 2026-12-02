// Draws the AI Room icon as a 1024 x 1024 PNG: three seat lanes (Neon green, Claude orange, Codex blue)
// running into one connector on a graphite tile, like a wiring harness.
import AppKit

func color(_ hex: UInt32) -> NSColor {
  NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: 1)
}
let size = 1024.0
let image = NSImage(size: NSSize(width: size, height: size))
image.lockFocus()
let tile = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185)
color(0x1d2125).setFill()
tile.fill()
color(0x343b42).setStroke()
tile.lineWidth = 8
tile.stroke()
// Lanes, top to bottom, each starting at its own point and ending in the connector.
for (y, start, hex) in [(604.0, 300.0, 0x3f9a62 as UInt32), (480.0, 240.0, 0xd9773b), (356.0, 330.0, 0x4b84cc)] {
  color(hex).setFill()
  NSBezierPath(roundedRect: NSRect(x: start, y: y, width: 660 - start, height: 64), xRadius: 32, yRadius: 32).fill()
  color(0x1d2125).setFill()
  NSBezierPath(ovalIn: NSRect(x: start + 18, y: y + 18, width: 28, height: 28)).fill()
}
// The connector the lanes plug into.
color(0xdfe3e7).setFill()
NSBezierPath(roundedRect: NSRect(x: 640, y: 300, width: 96, height: 424), xRadius: 26, yRadius: 26).fill()
color(0x9aa3ab).setFill()
for y in [624.0, 500.0, 376.0] { NSBezierPath(roundedRect: NSRect(x: 668, y: y, width: 40, height: 24), xRadius: 8, yRadius: 8).fill() }
image.unlockFocus()
let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
try! bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
