// Plain JS test helper: TypeScript return-type annotations don't apply.
/* eslint-disable @typescript-eslint/explicit-function-return-type */
const MAGIC = Buffer.from('ENC1')

/** A reversible stand-in for Electron safeStorage that rejects foreign ciphertext. */
export function fakeSafeStorage({ available = true, backend } = {}) {
  const safe = {
    available,
    isEncryptionAvailable: () => safe.available,
    encryptString: (text) =>
      Buffer.concat([MAGIC, Buffer.from(Buffer.from(text, 'utf8').map((b) => b ^ 0x5a))]),
    decryptString: (buffer) => {
      if (buffer.length < 4 || !buffer.subarray(0, 4).equals(MAGIC)) {
        throw new Error('bad ciphertext')
      }
      return Buffer.from(buffer.subarray(4).map((b) => b ^ 0x5a)).toString('utf8')
    }
  }
  if (backend) safe.getSelectedStorageBackend = () => backend
  return safe
}
