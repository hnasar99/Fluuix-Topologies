// Minimal CBOR reader for Plutus data, enough to read inline datums that a
// Blockfrost-compatible API returns as hex. Browser-safe and dependency-free.

export type PlutusData =
  | { constr: number; fields: PlutusData[] }
  | { bytes: string }
  | { int: bigint }
  | { list: PlutusData[] }
  | { map: [PlutusData, PlutusData][] };

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) throw new Error("CBOR hex inválido");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function decodePlutusData(hex: string): PlutusData {
  const bytes = hexToBytes(hex);
  let pos = 0;
  const byte = () => {
    if (pos >= bytes.length) throw new Error("CBOR truncado");
    return bytes[pos++]!;
  };
  const arg = (info: number): bigint | null => {
    if (info < 24) return BigInt(info);
    if (info === 31) return null;
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : -1;
    if (size < 0) throw new Error("CBOR: longitud no soportada");
    let value = 0n;
    for (let i = 0; i < size; i += 1) value = (value << 8n) | BigInt(byte());
    return value;
  };
  const isBreak = () => bytes[pos] === 0xff;
  const read = (): PlutusData => {
    const head = byte();
    const major = head >> 5;
    const info = head & 0x1f;
    const n = arg(info);
    switch (major) {
      case 0:
        return { int: n! };
      case 1:
        return { int: -1n - n! };
      case 2: {
        if (n === null) {
          const chunks: string[] = [];
          while (!isBreak()) {
            const chunk = read();
            if (!("bytes" in chunk)) throw new Error("CBOR: trozo de bytes inválido");
            chunks.push(chunk.bytes);
          }
          pos += 1;
          return { bytes: chunks.join("") };
        }
        const start = pos;
        pos += Number(n);
        return { bytes: toHex(bytes.slice(start, pos)) };
      }
      case 4: {
        const items: PlutusData[] = [];
        if (n === null) {
          while (!isBreak()) items.push(read());
          pos += 1;
        } else {
          for (let i = 0n; i < n; i += 1n) items.push(read());
        }
        return { list: items };
      }
      case 5: {
        const entries: [PlutusData, PlutusData][] = [];
        if (n === null) {
          while (!isBreak()) entries.push([read(), read()]);
          pos += 1;
        } else {
          for (let i = 0n; i < n; i += 1n) entries.push([read(), read()]);
        }
        return { map: entries };
      }
      case 6: {
        const tag = Number(n);
        const inner = read();
        if (tag === 2 || tag === 3) {
          if (!("bytes" in inner)) throw new Error("CBOR: bignum inválido");
          const value = inner.bytes ? BigInt("0x" + inner.bytes) : 0n;
          return { int: tag === 2 ? value : -1n - value };
        }
        let index: number;
        let fields: PlutusData;
        if (tag >= 121 && tag <= 127) {
          index = tag - 121;
          fields = inner;
        } else if (tag >= 1280 && tag <= 1400) {
          index = tag - 1280 + 7;
          fields = inner;
        } else if (tag === 102) {
          if (!("list" in inner) || inner.list.length !== 2) throw new Error("CBOR: constr 102 inválido");
          const [idx, rest] = inner.list;
          if (!idx || !("int" in idx) || !rest || !("list" in rest)) throw new Error("CBOR: constr 102 inválido");
          return { constr: Number(idx.int), fields: rest.list };
        } else {
          throw new Error(`CBOR: tag ${tag} no soportado`);
        }
        if (!("list" in fields)) throw new Error("CBOR: constr sin lista");
        return { constr: index, fields: fields.list };
      }
      default:
        throw new Error(`CBOR: tipo mayor ${major} no soportado`);
    }
  };
  const value = read();
  if (pos !== bytes.length) throw new Error("CBOR: bytes de más");
  return value;
}

export function asConstr(data: PlutusData | undefined, expected?: number): PlutusData[] {
  if (!data || !("constr" in data)) throw new Error("Se esperaba un constructor");
  if (expected !== undefined && data.constr !== expected) {
    throw new Error(`Se esperaba el constructor ${expected}`);
  }
  return data.fields;
}

export function asBytes(data: PlutusData | undefined): string {
  if (!data || !("bytes" in data)) throw new Error("Se esperaban bytes");
  return data.bytes;
}

export function asInt(data: PlutusData | undefined): bigint {
  if (!data || !("int" in data)) throw new Error("Se esperaba un entero");
  return data.int;
}

export function asList(data: PlutusData | undefined): PlutusData[] {
  if (!data || !("list" in data)) throw new Error("Se esperaba una lista");
  return data.list;
}

export function asBool(data: PlutusData | undefined): boolean {
  if (!data || !("constr" in data)) throw new Error("Se esperaba un Bool");
  return data.constr === 1;
}

/** A credential: Constr 0 [key hash] or Constr 1 [script hash]. */
export function asCredential(data: PlutusData | undefined): { kind: "key" | "script"; hash: string } {
  if (!data || !("constr" in data)) throw new Error("Se esperaba una credencial");
  return { kind: data.constr === 0 ? "key" : "script", hash: asBytes(data.fields[0]) };
}

export type ObligationDatum = {
  debtor: { kind: "key" | "script"; hash: string };
  creditor: { kind: "key" | "script"; hash: string };
  amount: bigint;
  assetPolicy: string;
  assetName: string;
  due: bigint;
};

/** Field order of the on-chain Obligation datum (see protocol.ts obligationData). */
export function readObligationDatum(hex: string): ObligationDatum {
  const fields = asConstr(decodePlutusData(hex), 0);
  const asset = asConstr(fields[3], 0);
  return {
    debtor: asCredential(fields[0]),
    creditor: asCredential(fields[1]),
    amount: asInt(fields[2]),
    assetPolicy: asBytes(asset[0]),
    assetName: asBytes(asset[1]),
    due: asInt(fields[4]),
  };
}

export type MandateDatum = {
  owner: string;
  agent: string;
  canSettleNetting: boolean;
  maxAmountPerTx: bigint;
  maxAmountPerPeriod: bigint;
  periodLength: bigint;
  periodStart: bigint;
  spentInPeriod: bigint;
  allowedScripts: string[];
  expiry: bigint;
  revoked: boolean;
  assetPolicy: string;
  assetName: string;
};

/** Field order of the Aiken Mandate record (see mandate.ts mandateData). */
export function readMandateDatum(hex: string): MandateDatum {
  const f = asConstr(decodePlutusData(hex), 0);
  const asset = asConstr(f[11], 0);
  return {
    owner: asBytes(f[0]),
    agent: asBytes(f[1]),
    canSettleNetting: asBool(f[2]),
    maxAmountPerTx: asInt(f[3]),
    maxAmountPerPeriod: asInt(f[4]),
    periodLength: asInt(f[5]),
    periodStart: asInt(f[6]),
    spentInPeriod: asInt(f[7]),
    allowedScripts: asList(f[8]).map(asBytes),
    expiry: asInt(f[9]),
    revoked: asBool(f[10]),
    assetPolicy: asBytes(asset[0]),
    assetName: asBytes(asset[1]),
  };
}
