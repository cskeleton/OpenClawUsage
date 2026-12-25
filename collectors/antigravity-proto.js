/**
 * Antigravity SQLite (`gen_metadata` / `steps.metadata`) 零依赖精简 Protobuf 解码器。
 * 仅提取用量统计所需字段：stepIndices、模型身份、四项 Token 分项与 step 时间戳。
 */

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });
const MIN_VALID_EPOCH_SEC = 1577836800n; // 2020-01-01T00:00:00Z
const MAX_VALID_EPOCH_SEC = 4102444800n; // 2100-01-01T00:00:00Z

function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  const len = buf.length;
  while (pos < len) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 70n) throw new Error('Malformed varint');
  }
  throw new Error('Unexpected EOF reading varint');
}

export function scanFields(buf, visitor) {
  let pos = 0;
  const len = buf.length;
  while (pos < len) {
    let tag;
    try {
      [tag, pos] = readVarint(buf, pos);
    } catch {
      break;
    }
    const fieldNo = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (fieldNo <= 0) break;

    if (wireType === 0) {
      let val;
      try {
        [val, pos] = readVarint(buf, pos);
      } catch {
        break;
      }
      visitor(fieldNo, wireType, val);
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      visitor(fieldNo, wireType, buf.subarray(pos, pos + 8));
      pos += 8;
    } else if (wireType === 2) {
      let byteLenBig;
      try {
        [byteLenBig, pos] = readVarint(buf, pos);
      } catch {
        break;
      }
      const byteLen = Number(byteLenBig);
      if (!Number.isSafeInteger(byteLen) || byteLen < 0 || pos + byteLen > len) break;
      visitor(fieldNo, wireType, buf.subarray(pos, pos + byteLen));
      pos += byteLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      visitor(fieldNo, wireType, buf.subarray(pos, pos + 4));
      pos += 4;
    } else {
      break;
    }
  }
}

function decodeString(bytes) {
  return UTF8_DECODER.decode(bytes);
}

function mapApiProviderEnum(val) {
  const n = Number(val);
  if (n === 24) return 'google';
  if (n === 14 || n === 15) return 'anthropic';
  return '';
}

function decodeMapEntry(bytes) {
  let key = '';
  let val = '';
  scanFields(bytes, (f, wt, v) => {
    if (wt === 2 && f === 1) key = decodeString(v);
    else if (wt === 2 && f === 2) val = decodeString(v);
  });
  return [key, val];
}

function decodeUsage(bytes) {
  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    apiProvider: '',
  };
  scanFields(bytes, (f, wt, v) => {
    if (wt !== 0) return;
    if (f === 2) usage.inputTokens = Number(BigInt.asUintN(64, v));
    else if (f === 3) usage.outputTokens = Number(BigInt.asUintN(64, v));
    else if (f === 4) usage.cacheWriteTokens = Number(BigInt.asUintN(64, v));
    else if (f === 5) usage.cacheReadTokens = Number(BigInt.asUintN(64, v));
    else if (f === 6) usage.apiProvider = mapApiProviderEnum(v);
  });
  return usage;
}

/**
 * 解码单条 `gen_metadata.data` protobuf blob。
 * @param {Uint8Array|Buffer} blob
 * @returns {{ stepIndices: number[], modelEnumId: number, modelEnum: string, responseModel: string, modelDisplayName: string, usage: object }|null}
 */
export function decodeGeneratorMetadataUsage(blob) {
  if (!blob) return null;
  const buf = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const entry = {
    stepIndices: [],
    modelEnumId: 0,
    modelEnum: '',
    responseModel: '',
    modelDisplayName: '',
    usage: null,
  };

  scanFields(buf, (f, wt, v) => {
    if (wt === 2 && f === 1) {
      scanFields(v, (cf, cwt, cv) => {
        if (cwt === 0 && cf === 3) entry.modelEnumId = Number(cv);
        else if (cwt === 2 && cf === 4) entry.usage = decodeUsage(cv);
        else if (cwt === 2 && cf === 19) entry.responseModel = decodeString(cv);
        else if (cwt === 2 && cf === 20) {
          const [k, val] = decodeMapEntry(cv);
          if (k === 'model_enum' && val) entry.modelEnum = val;
        } else if (cwt === 2 && cf === 21) entry.modelDisplayName = decodeString(cv);
      });
    } else if (wt === 0 && f === 2) {
      entry.stepIndices.push(Number(v));
    } else if (wt === 2 && f === 2) {
      let pos = 0;
      while (pos < v.length) {
        try {
          const [stepIdx, next] = readVarint(v, pos);
          entry.stepIndices.push(Number(stepIdx));
          pos = next;
        } catch {
          break;
        }
      }
    }
  });

  if (!entry.usage) return null;
  return entry;
}

/**
 * 从 `steps.metadata` protobuf blob 的 field 1（google.protobuf.Timestamp）提取 ISO 时间戳。
 * @param {Uint8Array|Buffer|null} blob
 * @returns {string|null}
 */
export function decodeStepTimestamp(blob) {
  if (!blob) return null;
  const buf = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  let iso = null;
  scanFields(buf, (f, wt, v) => {
    if (iso || wt !== 2 || f !== 1) return;
    let seconds = 0n;
    let nanos = 0n;
    scanFields(v, (sf, swt, sv) => {
      if (swt === 0 && sf === 1) seconds = BigInt.asIntN(64, sv);
      else if (swt === 0 && sf === 2) nanos = BigInt.asIntN(32, sv);
    });
    if (seconds >= MIN_VALID_EPOCH_SEC && seconds <= MAX_VALID_EPOCH_SEC) {
      const ms = Number(seconds) * 1000 + Math.floor(Math.max(0, Number(nanos)) / 1e6);
      const d = new Date(ms);
      if (Number.isFinite(d.getTime())) iso = d.toISOString();
    }
  });
  return iso;
}
