/** Annex-B → AVCC helpers. WKWebView (macOS) needs avcC-described streams; WebView2 accepts both. */

export function splitNals(d: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 3 <= d.length; i++) {
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  return starts.map((s, k) => {
    let e = k + 1 < starts.length ? starts[k + 1] - 3 : d.length;
    while (e > s && d[e - 1] === 0) e--;
    return d.subarray(s, e);
  });
}

const nalType = (n: Uint8Array) => n[0] & 0x1f;

/** Whether an Annex-B packet carries an SPS (and so its parameter sets) in-band. */
export function hasParamSets(annexb: Uint8Array): boolean {
  return splitNals(annexb).some((n) => n.length > 0 && nalType(n) === 7);
}

export function parseConfig(annexb: Uint8Array): { codec: string; description: Uint8Array } | null {
  const nals = splitNals(annexb);
  const sps = nals.filter((n) => nalType(n) === 7);
  const pps = nals.filter((n) => nalType(n) === 8);
  if (!sps.length || !pps.length) return null;
  const s = sps[0];
  const hex = (b: number) => b.toString(16).padStart(2, "0");
  const codec = `avc1.${hex(s[1])}${hex(s[2])}${hex(s[3])}`;
  const size = 7 + sps.reduce((a, n) => a + 2 + n.length, 0) + pps.reduce((a, n) => a + 2 + n.length, 0);
  const out = new Uint8Array(size);
  let o = 0;
  out[o++] = 1;
  out[o++] = s[1];
  out[o++] = s[2];
  out[o++] = s[3];
  out[o++] = 0xff; // 4-byte NAL lengths
  out[o++] = 0xe0 | sps.length;
  for (const n of sps) {
    out[o++] = n.length >> 8;
    out[o++] = n.length & 0xff;
    out.set(n, o);
    o += n.length;
  }
  out[o++] = pps.length;
  for (const n of pps) {
    out[o++] = n.length >> 8;
    out[o++] = n.length & 0xff;
    out.set(n, o);
    o += n.length;
  }
  return { codec, description: out };
}

/** Frame NALs as 4-byte length-prefixed, dropping parameter sets (they live in the description). */
export function toAvcc(annexb: Uint8Array): Uint8Array {
  const nals = splitNals(annexb).filter((n) => n.length && nalType(n) !== 7 && nalType(n) !== 8);
  const out = new Uint8Array(nals.reduce((a, n) => a + 4 + n.length, 0));
  let o = 0;
  for (const n of nals) {
    new DataView(out.buffer).setUint32(o, n.length);
    out.set(n, o + 4);
    o += 4 + n.length;
  }
  return out;
}
