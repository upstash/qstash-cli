#!/usr/bin/env node
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { Readable } from 'stream';
import * as tar from "tar";
import * as unzipper from 'unzipper';
import PJ from "./package.json";

interface BinaryConfig {
  arch: 'arm64' | 'amd64';
  platform: 'darwin' | 'linux' | 'windows';
  extension: '.tar.gz' | '.zip';
  baseUrl: string;
}

const platformMap: Partial<Record<NodeJS.Platform, BinaryConfig['platform']>> = {
  linux: "linux",
  darwin: "darwin",
  win32: "windows"
};

const archMap: Partial<Record<NodeJS.Architecture, BinaryConfig['arch']>> = {
  arm64: "arm64",
  x64: "amd64",
};

const extensionMap: Partial<Record<NodeJS.Platform, BinaryConfig['extension']>> = {
  linux: ".tar.gz",
  darwin: ".tar.gz",
  win32: ".zip",
};

const BIN_DIR = path.join(__dirname, 'bin');
const BINARY_NAME = process.platform === 'win32' ? 'qstash.exe' : 'qstash';
const VERSION = PJ.version.trim();
const UNUSED_VERSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LEFTOVER_TTL_MS = 60 * 60 * 1000;
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_MS = 200;
const RETRYABLE_RENAME_CODES = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

// Same layout as the cache of @upstash/qstash (src/dev-server/binary.ts), so each reuses the other's downloads.
class BinaryCache {
  private versionDir: string;

  private constructor(private versionsRoot: string) {
    this.versionDir = path.join(versionsRoot, VERSION);
  }

  public static async open(): Promise<BinaryCache | undefined> {
    const home = os.homedir();
    const { QSTASH_DEV_CACHE_DIR, XDG_CACHE_HOME, LOCALAPPDATA, INIT_CWD, SUDO_UID } = process.env;
    let root: string;
    if (QSTASH_DEV_CACHE_DIR) {
      // Install scripts run inside the package, so a relative path needs the directory npm was started in.
      root = path.resolve(INIT_CWD ?? '', QSTASH_DEV_CACHE_DIR);
    } else {
      // sudo can keep the user's HOME, and root-owned files there would break the user's own runs.
      if (SUDO_UID && process.getuid?.() === 0 && (await fs.stat(home)).uid !== 0) return undefined;

      let base: string;
      if (process.platform === 'darwin') {
        base = path.join(home, 'Library', 'Caches');
      } else if (process.platform === 'win32') {
        base = LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
      } else {
        base = XDG_CACHE_HOME?.startsWith('/') ? XDG_CACHE_HOME : path.join(home, '.cache');
      }
      root = path.join(base, 'upstash', 'qstash-server');
    }
    return new BinaryCache(path.join(root, `${process.platform}-${process.arch}`));
  }

  public async restore(): Promise<boolean> {
    if (!(await this.hasVersion())) return false;

    const target = path.join(BIN_DIR, BINARY_NAME);
    // pnpm hard-links the packaged placeholder to its store, so it must be replaced, not overwritten.
    await fs.rm(target, { force: true });
    await fs.copyFile(path.join(this.versionDir, BINARY_NAME), target, fs.constants.COPYFILE_FICLONE);
    await fs.chmod(target, 0o755);

    // The directory's mtime is its last use, which pruning reads.
    const now = new Date();
    await fs.utimes(this.versionDir, now, now).catch(() => {});
    return true;
  }

  public async store(): Promise<void> {
    await fs.mkdir(this.versionsRoot, { recursive: true });
    await this.prune();
    const tempDir = path.join(this.versionsRoot, `.tmp-${VERSION}-${process.pid}-${Date.now()}`);
    try {
      await fs.mkdir(tempDir);
      const temp = path.join(tempDir, BINARY_NAME);
      await fs.copyFile(path.join(BIN_DIR, BINARY_NAME), temp, fs.constants.COPYFILE_FICLONE);
      await fs.chmod(temp, 0o755);
      await this.place(tempDir);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: RENAME_ATTEMPTS });
    }
  }

  private async place(tempDir: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(tempDir, this.versionDir);
        return;
      } catch (error) {
        if (await this.hasVersion()) return;
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt >= RENAME_ATTEMPTS) throw error;
        // Without a usable binary the directory is a broken leftover (or Windows still holds ours).
        await fs.rename(this.versionDir, `${tempDir}-broken`).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
      }
    }
  }

  private async hasVersion(): Promise<boolean> {
    const binary = path.join(this.versionDir, BINARY_NAME);
    try {
      const stats = await fs.stat(binary);
      await fs.access(binary, fs.constants.X_OK);
      return stats.isFile() && stats.size > 0;
    } catch {
      return false;
    }
  }

  private async prune(): Promise<void> {
    for (const entry of await fs.readdir(this.versionsRoot)) {
      const isLeftover = entry.startsWith('.tmp-');
      const isOtherVersion = /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(entry) && entry !== VERSION;
      if (!isLeftover && !isOtherVersion) continue;

      const entryPath = path.join(this.versionsRoot, entry);
      try {
        const { mtimeMs } = await fs.stat(entryPath);
        if (Date.now() - mtimeMs > (isLeftover ? LEFTOVER_TTL_MS : UNUSED_VERSION_TTL_MS)) {
          await fs.rm(entryPath, { recursive: true, force: true });
        }
      } catch {
        // Removed concurrently, or still in use on Windows: retried on the next download.
      }
    }
  }
}

class BinaryDownloader {
  private config: BinaryConfig;

  constructor(config: BinaryConfig) {
    this.config = config
  }

  private URL(): string {
    const { arch, platform, baseUrl, extension } = this.config;
    return `${baseUrl}/${VERSION}/qstash-server_${VERSION}_${platform}_${arch}${extension}`;
  }

  public async download(): Promise<NodeJS.ReadableStream> {
    return new Promise((resolve, reject) => {
      const url = this.URL();
      const ci = process.env.CI;
      const isCI = ci !== undefined && ci !== "" && ci !== "false" && ci !== "0";
      const userAgent = `upstash-qstash-cli@${VERSION} postinstall ci=${isCI ? 1 : 0}`;
      fetch(url, { headers: { "User-Agent": userAgent } }).then((res) => {
          if (res.status !== 200) {
            throw new Error(`Error downloading binary; invalid response status code: ${res.status}`);
          }
          if (!res.body) {
            return reject(new Error("No body to pipe"));
          }
          resolve(Readable.fromWeb(res.body as any));
        }).catch(reject);
    });
  }

  public async extract(stream: NodeJS.ReadableStream): Promise<void> {
    return new Promise((resolve, reject) => {
        stream.on('error', reject);
        switch (this.config.extension) {
            case ".tar.gz":
              const untar = tar.extract({
                cwd: BIN_DIR,
                // As root, tar would chown to the archive's uid, which fails in containers without CAP_CHOWN.
                preserveOwner: false,
                // tar only warns when writing a file fails (a full disk), leaving a truncated binary behind.
                onwarn: (code, message) => {
                  if (code === 'TAR_ENTRY_ERROR') reject(new Error(`Error extracting binary: ${message}`));
                },
              });
              stream
                .pipe(untar)
                .on('close', () => resolve())
                .on('error', reject)
              break;
            case ".zip":
                stream
                  .pipe(unzipper.Extract({ path: BIN_DIR }))
                  .on('close', () => resolve())
                  .on('error', reject);
          }
    })
  }
}

function getSysInfo(): { arch: BinaryConfig['arch'], platform: BinaryConfig['platform'], extension: BinaryConfig['extension'] } {
    const arch = archMap[process.arch]
    const platform = platformMap[process.platform]
    const extension = extensionMap[process.platform]

    if (!platform) {
      throw new Error(`Unsupported platform: ${process.platform}`);
    }

    if (!arch) {
      throw new Error(`Unsupported architecture: ${process.arch}`);
    }

    if (!extension) {
      throw new Error(`Unsupported extension: ${process.platform}`);
    }

    return { arch, platform, extension };
}

(async () => {
    try {
        // Skip install when running in the repo itself (e.g. during local `npm i` / `bun i`).
        // When installed as a dependency, __dirname will be inside a node_modules folder.
        if (!__dirname.includes('node_modules')) {
          return;
        }

        const { arch, platform, extension } = getSysInfo();

        const cache = await BinaryCache.open().catch(() => undefined);
        if (await cache?.restore().catch(() => false)) {
          return;
        }
    
        const downloader = new BinaryDownloader({
          arch,
          platform,
          extension,
          baseUrl: 'https://artifacts.upstash.com/qstash/versions'
        });
        const stream = await downloader.download();
        await downloader.extract(stream);
        await cache?.store().catch(() => {});
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
})();


