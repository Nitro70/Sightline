// Choosing a video codec both ends can handle, and describing it correctly.
//
// A codec string carries a level, which has to fit the picture size and frame
// rate. Hardware encoders are probed first: on current GPUs they are the only
// way to encode 1440p or 4K in real time.

export const FAMILIES = ['av1', 'h264', 'hevc', 'vp9', 'vp8'];
export const FAMILY_NAMES = { av1: 'AV1', h264: 'H.264', hevc: 'HEVC', vp9: 'VP9', vp8: 'VP8' };

// [level id, max picture size in pixels, max pixels per second]
const AV1_LEVELS = [
  [0, 147456, 4423680], [1, 278784, 8363520], [4, 665856, 19975680], [5, 1065024, 31950720],
  [8, 2228224, 70778880], [9, 2228224, 141557760], [12, 8912896, 267386880], [13, 8912896, 534773760],
  [14, 8912896, 1069547520], [16, 35651584, 1069547520], [17, 35651584, 2139095040], [18, 35651584, 4278190080],
];
const HEVC_LEVELS = [
  [90, 552960, 16588800], [93, 983040, 33177600], [120, 2228224, 66846720], [123, 2228224, 133693440],
  [150, 8912896, 267386880], [153, 8912896, 534773760], [156, 8912896, 1069547520],
  [180, 35651584, 1069547520], [183, 35651584, 2139095040], [186, 35651584, 4278190080],
];
const VP9_LEVELS = [
  [30, 552960, 20736000], [31, 983040, 36864000], [40, 2228224, 83558400], [41, 2228224, 160432128],
  [50, 8912896, 311951360], [51, 8912896, 588251136], [52, 8912896, 1176502272],
  [60, 35651584, 1176502272], [61, 35651584, 2353004544], [62, 35651584, 4706009088],
];
// [level id, max frame size in macroblocks, max macroblocks per second]
const H264_LEVELS = [
  [0x1f, 3600, 108000], [0x20, 5120, 216000], [0x28, 8192, 245760], [0x2a, 8704, 522240],
  [0x32, 22080, 589824], [0x33, 36864, 983040], [0x34, 36864, 2073600],
  [0x3c, 139264, 4177920], [0x3d, 139264, 8355840], [0x3e, 139264, 16711680],
];

function pick(levels, size, rate) {
  for (const [id, maxSize, maxRate] of levels) {
    if (size <= maxSize && rate <= maxRate) return id;
  }
  return levels[levels.length - 1][0];
}

/** The codec string for a family at a given picture size and frame rate. */
export function codecString(family, width, height, fps, { baseline = false } = {}) {
  const px = width * height;
  switch (family) {
    case 'av1':
      return `av01.0.${String(pick(AV1_LEVELS, px, px * fps)).padStart(2, '0')}M.08`;
    case 'hevc':
      return `hvc1.1.6.L${pick(HEVC_LEVELS, px, px * fps)}.B0`;
    case 'vp9':
      return `vp09.00.${pick(VP9_LEVELS, px, px * fps)}.08`;
    case 'vp8':
      return 'vp8';
    case 'h264': {
      const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
      const level = pick(H264_LEVELS, mbs, mbs * fps).toString(16).padStart(2, '0');
      return (baseline ? 'avc1.4200' : 'avc1.6400') + level;
    }
    default:
      throw new Error('Unknown codec ' + family);
  }
}

function encoderConfig(family, width, height, fps, bitrate, hardware, baseline) {
  const cfg = {
    codec: codecString(family, width, height, fps, { baseline }),
    width,
    height,
    framerate: fps,
    bitrate: Math.round(bitrate),
    hardwareAcceleration: hardware ? 'prefer-hardware' : 'prefer-software',
    latencyMode: 'realtime',
    bitrateMode: 'variable',
  };
  // Parameter sets travel inside the stream, so the other end needs nothing but the codec name.
  if (family === 'h264') cfg.avc = { format: 'annexb' };
  if (family === 'hevc') cfg.hevc = { format: 'annexb' };
  return cfg;
}

async function supported(cfg) {
  try {
    return (await VideoEncoder.isConfigSupported(cfg)).supported === true;
  } catch {
    return false;
  }
}

/**
 * Finds the best encoder for a picture size and frame rate.
 *
 * order:   codec families to try, best first.
 * chosen:  a family picked by name in the settings, if any.
 * allowed: families every viewer can decode.
 * skip:    "family/hw" or "family/sw" combinations that already failed.
 *
 * Hardware encoders advertise a frame rate ceiling that drops with picture
 * size (often 30 above 1080p) while happily encoding faster. So when the wanted
 * rate is refused we declare a lower one and keep feeding real frames; the
 * caller corrects the bitrate for the difference (declaredFps in the result).
 */
export async function pickEncoder({ order, chosen, width, height, fps, bitrate, allowed, skip }) {
  const ok = (family, hw) => (!allowed || allowed.has(family)) && !(skip && skip.has(family + (hw ? '/hw' : '/sw')));
  const rates = [...new Set([fps, 120, 90, 60, 30].filter((r) => r <= fps))].sort((a, b) => b - a);

  const hardware = async (family) => {
    if (!ok(family, true)) return null;
    for (const declared of rates) {
      const cfg = encoderConfig(family, width, height, declared, bitrate, true, false);
      // The level is set for the real rate so the stream is described honestly.
      cfg.codec = codecString(family, width, height, fps);
      if (await supported(cfg)) return { family, hardware: true, declaredFps: declared, config: cfg };
    }
    return null;
  };
  const software = async (family) => {
    if (!ok(family, false)) return null;
    const cfg = encoderConfig(family, width, height, fps, bitrate, false, family === 'h264');
    return (await supported(cfg)) ? { family, hardware: false, declaredFps: fps, config: cfg } : null;
  };

  // A format the person picked by name is honoured even if only software can do it.
  if (chosen) {
    const r = (await hardware(chosen)) || (await software(chosen));
    if (r) return r;
  }
  for (const family of order) {
    const r = await hardware(family);
    if (r) return r;
  }
  // Software: cheap codecs first, whatever the preferred order was.
  for (const family of ['h264', 'vp8', 'vp9', 'av1'].filter((f) => order.includes(f))) {
    const r = await software(family);
    if (r) return r;
  }
  return null;
}

let decodeCache = null;

/** Which families this machine can decode. Asked once, then remembered. */
export function decodeSupport() {
  decodeCache ??= (async () => {
    const out = [];
    for (const family of FAMILIES) {
      try {
        const r = await VideoDecoder.isConfigSupported({
          codec: codecString(family, 1920, 1080, 60), codedWidth: 1920, codedHeight: 1080,
        });
        if (r.supported) out.push(family);
      } catch {}
    }
    return out;
  })();
  return decodeCache;
}

export function decoderConfig(codec) {
  return { codec, optimizeForLatency: true, hardwareAcceleration: 'no-preference' };
}

/** Preferred order for a setting: a named codec first, then the usual fallbacks. */
export function preferenceOrder(setting) {
  const auto = ['av1', 'h264', 'hevc', 'vp9', 'vp8'];
  if (!setting || setting === 'auto' || !auto.includes(setting)) return auto;
  return [setting, ...auto.filter((f) => f !== setting)];
}

const BITS_PER_PIXEL = { h264: 3.2, hevc: 2.3, av1: 2.0, vp9: 2.4, vp8: 3.6 };
const QUALITY = { low: 0.5, auto: 1, high: 1.7, max: 2.8 };

/** A sensible bitrate for a picture size, frame rate and codec. */
export function targetBitrate(family, width, height, fps, quality) {
  const perFrame = width * height * (BITS_PER_PIXEL[family] || 3);
  const motion = Math.pow(Math.max(fps, 5) / 30, 0.6);
  const bps = perFrame * motion * (QUALITY[quality] || 1);
  return Math.round(Math.min(90e6, Math.max(400e3, bps)));
}

/** Scales a picture to fit a height limit, keeping its shape and even sides. */
export function fitSize(width, height, limit) {
  const max = limit === 'source' ? Infinity : Number(limit) || Infinity;
  let w = width, h = height;
  const shortSide = Math.min(w, h);
  if (shortSide > max) {
    const k = max / shortSide;
    w = Math.round(w * k);
    h = Math.round(h * k);
  }
  return { width: Math.max(16, w & ~1), height: Math.max(16, h & ~1) };
}
