// The wire format between two Sightline windows. Text messages are JSON
// objects with a "t" field. Binary messages carry media and start with this
// fixed header (little endian):
//
//   0  u8   kind      1 video, 2 audio, 3 ack
//   1  u8   stream    which share the frame belongs to
//   2  u8   flags     bit 0: key frame
//   3  u8   reserved
//   4  u32  seq       frame number within the stream
//   8  f64  ts        media timestamp in microseconds
//   16 f64  sent      sender's wall clock when the frame was captured, ms
//   24 ...  payload   one encoded frame
//
// An ack is the first 24 bytes alone, echoing seq and sent.

export const PROTOCOL = 1;
export const KIND = { VIDEO: 1, AUDIO: 2, ACK: 3 };
export const FLAG_KEY = 1;
export const HEADER = 24;
export const MIC_STREAM = 250;

export function packMedia(kind, stream, flags, seq, ts, sent, chunk) {
  const buf = new ArrayBuffer(HEADER + chunk.byteLength);
  const v = new DataView(buf);
  v.setUint8(0, kind);
  v.setUint8(1, stream);
  v.setUint8(2, flags);
  v.setUint32(4, seq >>> 0, true);
  v.setFloat64(8, ts, true);
  v.setFloat64(16, sent, true);
  if (chunk.copyTo) chunk.copyTo(new Uint8Array(buf, HEADER));
  else new Uint8Array(buf, HEADER).set(chunk);
  return buf;
}

export function packAck(stream, seq, sent) {
  const buf = new ArrayBuffer(HEADER);
  const v = new DataView(buf);
  v.setUint8(0, KIND.ACK);
  v.setUint8(1, stream);
  v.setUint32(4, seq >>> 0, true);
  v.setFloat64(16, sent, true);
  return buf;
}

export function parseMedia(buf) {
  if (buf.byteLength < HEADER) return null;
  const v = new DataView(buf);
  return {
    kind: v.getUint8(0),
    stream: v.getUint8(1),
    key: (v.getUint8(2) & FLAG_KEY) !== 0,
    seq: v.getUint32(4, true),
    ts: v.getFloat64(8, true),
    sent: v.getFloat64(16, true),
    data: new Uint8Array(buf, HEADER),
  };
}
