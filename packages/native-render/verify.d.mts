/** Validate one complete target's addon, static library, sources, hashes, and architecture. */
export declare function verifyNativeRenderPackage(directory: string, target: { platform: string; arch: string }): Promise<void>;
/** Validate all four payloads against one Kit version and source commit. */
export declare function verifyNativeRenderPrebuilds(directory: string, expected?: { version?: string; sourceCommit?: string }): Promise<{ version: string; protocolVersion: number; sourceCommit: string }>;
