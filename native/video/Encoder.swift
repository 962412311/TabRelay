import Foundation
import VideoToolbox

struct Failure: Error, CustomStringConvertible {
  let description: String
  init(_ message: String) { description = message }
}

func requireOK(_ value: OSStatus, _ action: String) throws {
  if value != noErr { throw Failure("\(action)失败 (\(value))") }
}

extension Data {
  mutating func put(_ number: UInt32) {
    var n = number.bigEndian
    Swift.withUnsafeBytes(of: &n) { append(contentsOf: $0) }
  }
}

// Wire format: length, key/delta byte, frame number, Annex B access unit.
// The decoder receives a fresh parameter set with every random access point.
final class Encoder {
  let session: VTCompressionSession
  let hevc: Bool
  let hardware: Bool
  let lowDelay: Bool
  let maximumBitrate: Int
  private var appliedBitrate: Int
  func adjustBitrate(_ bitrate: Int) {
    guard bitrate != appliedBitrate else { return }
    // Some hardware ignores runtime rate changes. Keep byte pacing active.
    if VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate,
      value: NSNumber(value: bitrate)) == noErr { appliedBitrate = bitrate }
  }
  init(width: Int, height: Int, hevc: Bool) throws {
    self.hevc = hevc
    maximumBitrate = max(1_500_000, width * height * (hevc ? 3 : 4))
    appliedBitrate = maximumBitrate
    var encoder: VTCompressionSession?
    var spec = [
      kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true,
      kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true,
    ]
    func create() -> OSStatus {
      VTCompressionSessionCreate(
        allocator: nil, width: Int32(width), height: Int32(height),
        codecType: hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
        encoderSpecification: spec as CFDictionary, imageBufferAttributes: nil,
        compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
        compressionSessionOut: &encoder)
    }
    lowDelay = create() == noErr
    if !lowDelay {
      spec.removeValue(forKey: kVTVideoEncoderSpecification_EnableLowLatencyRateControl)
      try requireOK(create(), "创建硬件编码器")
    }
    guard let encoder else { throw Failure("没有可用的硬件编码器") }
    session = encoder
    let options: [CFString: Any] = [
      kVTCompressionPropertyKey_RealTime: true,
      kVTCompressionPropertyKey_AllowFrameReordering: false,
      kVTCompressionPropertyKey_ExpectedFrameRate: 30,
      kVTCompressionPropertyKey_MaxKeyFrameInterval: 120,
      kVTCompressionPropertyKey_AverageBitRate: maximumBitrate,
      kVTCompressionPropertyKey_ProfileLevel: hevc
        ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel,
    ]
    try requireOK(
      VTSessionSetProperties(encoder, propertyDictionary: options as CFDictionary), "设置低延迟编码")
    try requireOK(VTCompressionSessionPrepareToEncodeFrames(encoder), "准备编码")
    // RequireHardwareAcceleratedVideoEncoder forbids software fallback.
    hardware = spec[kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder] == true
  }
  deinit { VTCompressionSessionInvalidate(session) }

  static func packet(_ sample: CMSampleBuffer, hevc: Bool, number: UInt32) throws -> Data {
    guard let format = sample.formatDescription, let block = sample.dataBuffer else {
      throw Failure("缺少视频数据")
    }
    let attachments =
      CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
      as? [[CFString: Any]]
    let key = attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool != true
    var data = Data(capacity: block.dataLength + 160)
    data.put(0)
    data.append(key ? 1 : 2)
    data.put(number)
    if key {
      var count = 0
      var index = 0
      repeat {
        var pointer: UnsafePointer<UInt8>?
        var length = 0
        var header: Int32 = 0
        let status =
          hevc
          ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
            format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
            parameterSetSizeOut: &length, parameterSetCountOut: &count,
            nalUnitHeaderLengthOut: &header)
          : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
            format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
            parameterSetSizeOut: &length, parameterSetCountOut: &count,
            nalUnitHeaderLengthOut: &header)
        guard status == noErr, let pointer, header == 4 else { throw Failure("视频参数无效") }
        data.put(1)
        data.append(pointer, count: length)
        index += 1
      } while index < count
    }
    let offset = data.count
    data.count += block.dataLength
    try data.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
      let ptr = bytes.baseAddress!
      try requireOK(
        CMBlockBufferCopyDataBytes(
          block, atOffset: 0, dataLength: block.dataLength,
          destination: ptr.advanced(by: offset)), "读取编码帧")
      var i = offset
      while i + 4 <= bytes.count {
        let n = Int(UInt32(bigEndian: bytes.loadUnaligned(fromByteOffset: i, as: UInt32.self)))
        guard n > 0, i + 4 + n <= bytes.count else { throw Failure("视频片段长度无效") }
        bytes.storeBytes(of: UInt32(1).bigEndian, toByteOffset: i, as: UInt32.self)
        i += 4 + n
      }
      guard i == bytes.count else { throw Failure("视频帧不完整") }
      bytes.storeBytes(of: UInt32(bytes.count - 4).bigEndian, as: UInt32.self)
    }
    return data
  }

  func submit(
    _ image: CVPixelBuffer, number: UInt32, time: CMTime,
    output: @escaping (Data) -> Void
  ) throws {
    let hevc = self.hevc
    try requireOK(
      VTCompressionSessionEncodeFrame(
        session, imageBuffer: image, presentationTimeStamp: time,
        duration: .invalid, frameProperties: nil, infoFlagsOut: nil
      ) { status, _, sample in
        guard status == noErr, let sample,
          let packet = try? Encoder.packet(sample, hevc: hevc, number: number)
        else {
          output(Data())
          return
        }
        output(packet)
      }, "提交视频帧")
  }
}

// Feedback includes transport and browser decode/paint time. Compare with a
// recent floor so a long but stable path does not look like growing queues.
struct VideoBudget {
  let maximum: Int
  private(set) var bitrate: Int
  private(set) var inFlight = 0
  private var samples: [(time: Double, rtt: Double)] = []
  private var slow = 0, fast = 0
  private var lastChange = -Double.infinity
  private var baseline = 0.025

  init(maximum: Int) {
    self.maximum = maximum
    bitrate = maximum
  }
  var byteLimit: Int {
    min(4 * 1024 * 1024, max(32 * 1024, Int(Double(bitrate) / 8 * (baseline + 0.05))))
  }
  // Always allow an empty pipeline to send a full keyframe.
  var canSubmit: Bool { inFlight < byteLimit }
  mutating func sent(bytes: Int) { inFlight += bytes }
  mutating func acknowledge(bytes: Int, sent: Double, now: Double) {
    inFlight -= bytes
    let delay = max(0, now - sent)
    if let last = samples.last, now - last.time > 1 { slow = 0; fast = 0 }
    samples.removeAll { now - $0.time > 10 }
    samples.append((now, delay))
    baseline = samples.map(\.rtt).min() ?? delay
    let extra = delay - baseline
    slow = extra > 0.045 ? slow + 1 : 0
    fast = extra < 0.015 ? fast + 1 : 0
    if slow >= 3 && now - lastChange >= max(0.35, delay) {
      bitrate = max(min(maximum, 750_000), bitrate * 4 / 5)
      lastChange = now
      slow = 0
    } else if fast >= 8 && bitrate < maximum && now - lastChange >= 1 {
      bitrate = min(maximum, bitrate + bitrate / 8)
      lastChange = now
      fast = 0
    }
  }
}

// Compare visible NV12 samples, including chroma. Padding may vary on a
// static desktop. A failed lock or unfamiliar layout always sends the frame.
func identicalPixels(_ a: CVPixelBuffer, _ b: CVPixelBuffer) -> Bool {
  guard a !== b, CVPixelBufferGetPixelFormatType(a) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    CVPixelBufferGetPixelFormatType(a) == CVPixelBufferGetPixelFormatType(b),
    CVPixelBufferGetPlaneCount(a) == 2, CVPixelBufferGetPlaneCount(b) == 2,
    CVPixelBufferLockBaseAddress(a, .readOnly) == kCVReturnSuccess else { return false }
  defer { CVPixelBufferUnlockBaseAddress(a, .readOnly) }
  guard CVPixelBufferLockBaseAddress(b, .readOnly) == kCVReturnSuccess else { return false }
  defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }
  for i in 0..<2 {
    let width = CVPixelBufferGetWidthOfPlane(a, i), rows = CVPixelBufferGetHeightOfPlane(a, i)
    let bytes = width * (i + 1)
    let sa = CVPixelBufferGetBytesPerRowOfPlane(a, i), sb = CVPixelBufferGetBytesPerRowOfPlane(b, i)
    guard width == CVPixelBufferGetWidthOfPlane(b, i), rows == CVPixelBufferGetHeightOfPlane(b, i),
      bytes <= min(sa, sb), let pa = CVPixelBufferGetBaseAddressOfPlane(a, i),
      let pb = CVPixelBufferGetBaseAddressOfPlane(b, i) else { return false }
    for row in 0..<rows {
      if memcmp(pa.advanced(by: row * sa), pb.advanced(by: row * sb), bytes) != 0 { return false }
    }
  }
  return true
}
