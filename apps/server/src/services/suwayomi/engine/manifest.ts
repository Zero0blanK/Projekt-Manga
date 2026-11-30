/**
 * What the extension engine is made of, pinned to versions that were tested together.
 *
 * The engine is Suwayomi-Server's jar run on an Eclipse Temurin Java runtime. Neither is
 * bundled: both are downloaded from their upstream releases, unmodified, only when the
 * user asks for it in Settings. "Check for updates" compares against the latest release;
 * nothing updates by itself.
 */

/** A Suwayomi-Server release: its jar, and the SHA-256 GitHub publishes for it. */
export interface ServerRelease {
  /** The release tag, e.g. "v2.4.2366". Also the folder name it is installed under. */
  version: string;
  /** The jar's asset name in that release. */
  asset: string;
  /** SHA-256 of the jar, lowercase hex. */
  sha256: string;
  size: number;
}

/** The release this build of Projekt Manga was tested with. */
export const PINNED_SERVER: ServerRelease = {
  version: 'v2.4.2366',
  asset: 'Suwayomi-Server-v2.4.2366.jar',
  sha256: 'af9feb20af9d7ebe9e30769e6c6ebc7fc7ab1c447388d42e0280b1da5fe07bfd',
  size: 182_952_426,
};

/** The Java major version Suwayomi-Server targets (its `jvmTarget`). */
export const JAVA_MAJOR = 21;

/** Where Suwayomi-Server's releases are published. */
export const SERVER_REPOSITORY = 'Suwayomi/Suwayomi-Server';

/** Licenses shown in Settings beside the Download button. */
export const LICENSES = [
  {
    name: 'Suwayomi-Server',
    license: 'MPL-2.0',
    url: 'https://github.com/Suwayomi/Suwayomi-Server/blob/master/LICENSE',
  },
  {
    name: 'Eclipse Temurin',
    license: 'GPL-2.0 with the Classpath Exception',
    url: 'https://adoptium.net/about/',
  },
] as const;

/**
 * FlareSolverr: an optional helper that passes Cloudflare checks with its own Chromium, for
 * sources that ask for one. Suwayomi talks to it over HTTP. Downloaded only when the user
 * turns on the Cloudflare bypass; it publishes builds for Windows and Linux on x64 only.
 */
export interface FlareSolverrRelease {
  version: string;
  asset: string;
  /** SHA-256 GitHub lists for the asset, lowercase hex. */
  sha256: string;
  size: number;
}

export const FLARESOLVERR_REPOSITORY = 'FlareSolverr/FlareSolverr';

export const FLARESOLVERR_LICENSE = {
  name: 'FlareSolverr',
  license: 'MIT',
  url: 'https://github.com/FlareSolverr/FlareSolverr/blob/master/LICENSE',
} as const;

const FLARESOLVERR_VERSION = 'v3.5.2';

/** FlareSolverr's build for this machine, or null where it publishes none. */
export function flareSolverrRelease(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  musl: () => boolean = usesMusl,
): FlareSolverrRelease | null {
  if (arch !== 'x64') return null;
  if (platform === 'win32') {
    return {
      version: FLARESOLVERR_VERSION,
      asset: 'flaresolverr_windows_x64.zip',
      sha256: '309abd7c821546325ae6c509b40d969c5e39034be2314d21b3f5e0517feda7a7',
      size: 378_135_875,
    };
  }
  // Its Linux build is linked against glibc.
  if (platform === 'linux' && !musl()) {
    return {
      version: FLARESOLVERR_VERSION,
      asset: 'flaresolverr_linux_x64.tar.gz',
      sha256: '84f6df48849b2e1742692841805c4f284118fe4e2798b49d3a78159e89a46a91',
      size: 262_840_948,
    };
  }
  return null;
}

export function flareSolverrUrl(release: FlareSolverrRelease): URL {
  return new URL(
    `https://github.com/${FLARESOLVERR_REPOSITORY}/releases/download/${release.version}/${release.asset}`,
  );
}

/** A platform as Adoptium names it. */
export interface RuntimePlatform {
  os: 'windows' | 'mac' | 'linux' | 'alpine-linux';
  arch: 'x64' | 'aarch64';
}

/** Whether this Linux uses musl (Alpine) rather than glibc. */
function usesMusl(): boolean {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } };
  return !report?.header?.glibcVersionRuntime;
}

/** The runtime build for this machine, or null where Temurin offers none. */
export function runtimePlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  musl: () => boolean = usesMusl,
): RuntimePlatform | null {
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'aarch64' : null;
  if (!cpu) return null;
  if (platform === 'win32') return { os: 'windows', arch: cpu };
  if (platform === 'darwin') return { os: 'mac', arch: cpu };
  if (platform === 'linux') return { os: musl() ? 'alpine-linux' : 'linux', arch: cpu };
  return null;
}

/** Adoptium's API for the latest JRE of a major version on a platform. */
export function runtimeAssetsUrl(platform: RuntimePlatform, major = JAVA_MAJOR): URL {
  const url = new URL(`https://api.adoptium.net/v3/assets/latest/${major}/hotspot`);
  url.searchParams.set('architecture', platform.arch);
  url.searchParams.set('image_type', 'jre');
  url.searchParams.set('os', platform.os);
  url.searchParams.set('vendor', 'eclipse');
  return url;
}
