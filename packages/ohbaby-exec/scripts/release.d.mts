interface Manifest {
  version: string;
  targets: { platform: string; arch: string; path: string; sha256: string }[];
}

export function version(root?: string): string;
export function manifest(
  root: string,
  scope: string,
  expectedVersion?: string,
): Manifest;
export function verify(
  root: string,
  scope: string,
  expectedVersion?: string,
): Manifest;
export function unpack(tarball: string, dest: string, scope: string): string;
export function pack(scope: string, output?: string): void;
