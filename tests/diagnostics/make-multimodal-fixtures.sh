#!/bin/sh
# macOS synthetic inputs for multimodal-stream.ts and multimodal-daemon.ts.
set -eu
directory=${1:?Provide a new fixture directory}
mkdir "$directory"
cd "$directory"
swift - <<'SWIFT'
import AppKit
import Foundation
let words = Array(["zero","one","two","three","four","five","six","seven","eight","nine"])
let secret = (0..<6).map { _ in Int.random(in: 1...9) }
let audio = secret.map { String($0) }.joined()
let cards = (0..<2).map { _ in String(Int.random(in: 1000...9999)) }
for (i,s) in cards.enumerated() {
  let b = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 480, pixelsHigh: 280, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  let context = NSGraphicsContext(bitmapImageRep:b)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = context
  NSColor.white.setFill(); NSBezierPath(rect:NSRect(x:0,y:0,width:480,height:280)).fill()
  (s as NSString).draw(at: NSPoint(x:72,y:65),withAttributes:[.font:NSFont.boldSystemFont(ofSize:135),.foregroundColor:NSColor.black])
  NSGraphicsContext.restoreGraphicsState()
  try b.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:"card\(i).png"))
}
try JSONEncoder().encode(["audio":audio,"video":cards.joined(separator:" ")]).write(to:URL(fileURLWithPath:"expected.json"))
try secret.map{words[$0]}.joined(separator:", ").write(toFile:"utterance.txt",atomically:true,encoding:.utf8)
SWIFT
say -v Samantha -r 140 -f utterance.txt -o utterance.aiff
ffmpeg -nostdin -loglevel error -i utterance.aiff -ar 16000 -ac 1 fixture.wav
ffmpeg -nostdin -loglevel error -framerate 1/2 -i 'card%d.png' -vf fps=8,format=yuv420p -c:v libx264 -movflags +faststart fixture.mp4
