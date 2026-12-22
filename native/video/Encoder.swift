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
  init(width: Int, height: Int, hevc: Bool) throws {
    self.hevc = hevc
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
      kVTCompressionPropertyKey_AverageBitRate: max(1_500_000, width * height * (hevc ? 3 : 4)),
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
