import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

export function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read Blob.'));
    reader.readAsArrayBuffer(blob);
  });
}

export class IncrementalSha256 {
  private readonly hasher = sha256.create();

  update(chunk: Uint8Array): void {
    const normalized =
      chunk.constructor === Uint8Array
        ? chunk
        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.hasher.update(normalized);
  }

  digestHex(): string {
    return bytesToHex(this.hasher.digest());
  }
}

/**
 * Streams a Blob or disk-backed OPFS File in small slices to compute SHA-256
 * with constant O(chunkSize) memory usage, suitable for multi-GB files.
 */
export async function computeBlobSha256(
  blob: Blob,
  chunkSize = 512 * 1024,
  onProgress?: (hashedBytes: number) => void,
): Promise<string> {
  const hasher = new IncrementalSha256();
  let offset = 0;

  while (offset < blob.size) {
    const end = Math.min(offset + chunkSize, blob.size);
    const buf = await readBlobAsArrayBuffer(blob.slice(offset, end));
    hasher.update(new Uint8Array(buf));
    offset = end;
    onProgress?.(offset);
  }

  return hasher.digestHex();
}
