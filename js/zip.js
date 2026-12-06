/**
 * OctaSlice Studio — Streaming Zero-Copy ZIP STORE Builder (No external dependencies)
 * Uses ZIP method 0 (STORE) so multi-hundred-MB WAV bundles export almost instantaneously
 * with minimal memory overhead (WAV PCM does not meaningfully compress with DEFLATE anyway).
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  // Precompute standard IEEE 802.3 CRC-32 lookup table
  const CRC_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[n] = c >>> 0;
  }

  function crc32Bytes(uint8, initialCrc) {
    let crc = (initialCrc === undefined ? 0 : initialCrc) ^ 0xFFFFFFFF;
    for (let i = 0; i < uint8.length; i++) {
      crc = CRC_TABLE[(crc ^ uint8[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  /**
   * Compute CRC-32 of a Blob/File in 4MB chunks to avoid large memory spikes.
   */
  async function crc32Blob(blob) {
    if (blob instanceof Uint8Array) {
      return crc32Bytes(blob);
    }
    const CHUNK = 4 * 1024 * 1024;
    let crc = 0;
    for (let offset = 0; offset < blob.size; offset += CHUNK) {
      const slice = blob.slice(offset, Math.min(offset + CHUNK, blob.size));
      const buf = await slice.arrayBuffer();
      crc = crc32Bytes(new Uint8Array(buf), crc);
    }
    return crc;
  }

  function dosDateTime(date) {
    const d = date || new Date();
    const year = Math.max(1980, d.getFullYear()) - 1980;
    const dosTime = ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | ((d.getSeconds() >> 1) & 0x1F);
    const dosDate = ((year & 0x7F) << 9) | (((d.getMonth() + 1) & 0x0F) << 5) | (d.getDate() & 0x1F);
    return { dosTime, dosDate };
  }

  /**
   * Build a ZIP Blob from an array of entries:
   *   [{ name: "folder/file.wav", data: Blob | Uint8Array | string }]
   * Optionally reports progress via onProgress(fraction, statusText).
   */
  async function createZipBlob(entries, onProgress) {
    const encoder = new TextEncoder();
    const parts = [];
    const centralRecords = [];
    let offset = 0;
    const { dosTime, dosDate } = dosDateTime(new Date());

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (onProgress) {
        onProgress(i / entries.length, `Packing ${entry.name}...`);
      }

      const nameBytes = encoder.encode(entry.name);
      let payload = entry.data;
      if (typeof payload === 'string') {
        payload = encoder.encode(payload);
      }

      const size = payload instanceof Uint8Array ? payload.byteLength : payload.size;
      const crc = await crc32Blob(payload);

      // Local file header (30 bytes + filename)
      const localHeader = new ArrayBuffer(30 + nameBytes.length);
      const lv = new DataView(localHeader);
      lv.setUint32(0, 0x04034B50, true); // Local file header signature
      lv.setUint16(4, 20, true);         // Version needed (2.0)
      lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
      lv.setUint16(8, 0, true);          // Compression method: 0 = STORE
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);         // Extra field length
      new Uint8Array(localHeader, 30).set(nameBytes);

      parts.push(localHeader);
      parts.push(payload);

      // Central directory header (46 bytes + filename)
      const cdHeader = new ArrayBuffer(46 + nameBytes.length);
      const cv = new DataView(cdHeader);
      cv.setUint32(0, 0x02014B50, true); // Central directory signature
      cv.setUint16(4, 20, true);         // Version made by
      cv.setUint16(6, 20, true);         // Version needed
      cv.setUint16(8, 0x0800, true);     // UTF-8 flag
      cv.setUint16(10, 0, true);         // Method: STORE
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);         // Extra length
      cv.setUint16(32, 0, true);         // Comment length
      cv.setUint16(34, 0, true);         // Disk start
      cv.setUint16(36, 0, true);         // Internal attrs
      cv.setUint32(38, 0, true);         // External attrs
      cv.setUint32(42, offset, true);    // Local header offset
      new Uint8Array(cdHeader, 46).set(nameBytes);

      centralRecords.push(cdHeader);
      offset += localHeader.byteLength + size;
    }

    let centralSize = 0;
    for (const rec of centralRecords) {
      parts.push(rec);
      centralSize += rec.byteLength;
    }

    // End of Central Directory record (22 bytes)
    const eocd = new ArrayBuffer(22);
    const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054B50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);
    parts.push(eocd);

    if (onProgress) onProgress(1, 'ZIP ready');
    return new Blob(parts, { type: 'application/zip' });
  }

  OctaSlice.zip = {
    crc32Bytes,
    crc32Blob,
    createZipBlob,
  };
})(typeof window !== 'undefined' ? window : globalThis);
