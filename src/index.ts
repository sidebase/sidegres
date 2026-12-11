import type { CreateServerOptions, SidegresServer } from './createServer.ts'
import { createServer as startServer } from './createServer.ts'

export type { ConfigFlags, ConfigIssue, LogLevel, ServerOptions, SidegresConfig } from './config/index.ts'
export { defineConfig } from './config/index.ts'
export type { CreateServerOptions, LockStatusResult, PGliteLike, SidegresServer, StatusResult } from './createServer.ts'
export { SidegresError } from './errors.ts'
export type { Logger } from './logger.ts'
export type { AfterContext, DefineSeedInput, GithubReleaseOptions, LocalDirOptions, ManifestParamValue, ParamsIn, ParamsOut, ParamsSchema, ProgressFn, ResolveContext, ResolvedManifest, ResolvedSeed, SeedAfter, SeedAuto, SeedConfirmInfo, SeedContext, SeedDb, SeedDefinition, SeedHome, SeedImportOptions, SeedOperations, SeedRefreshOptions, SeedResult, SeedRunOptions, SeedSqlOptions, SeedStartupResult, SeedState, SeedStatus, SeedVerifyResult, VerifyRow } from './seed/index.ts'
export { defineSeed, githubRelease, isSeedDefinition, localDir } from './seed/index.ts'
export type { ConnectionInfo } from './server/index.ts'
export type { CaptureState, ExportOptions, ImportOptions, OperationOptions, ResetOptions, Snapshot, TransferProgress, TransferResult, TransferOperations as TransferService } from './transfer/types.ts'

export const createServer: (options?: CreateServerOptions) => Promise<SidegresServer> = startServer
