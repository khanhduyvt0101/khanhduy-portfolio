export type WatchPluginOptions = {
    project?: string;
    /** watch API base, default env WATCH_URL */
    url?: string;
    /** CI token (scope ci), default env WATCH_TOKEN; upload is skipped without one */
    token?: string;
    release?: string;
    /** delete .map files after a successful upload (true) */
    deleteSourcemapsAfterUpload?: boolean;
    upload?: boolean;
    silent?: boolean;
};
type OutputOptions = {
    dir?: string;
    file?: string;
};
type Bundle = Record<string, {
    type: string;
    fileName: string;
    map?: unknown;
}>;
export declare function watchSourcemaps(o?: WatchPluginOptions): {
    name: string;
    apply: "build";
    enforce: "post";
    config(c: {
        build?: {
            sourcemap?: unknown;
        };
    }): {
        build: {
            sourcemap: "hidden";
        };
    } | undefined;
    configEnvironment(_name: string, c: {
        build?: {
            sourcemap?: unknown;
        };
    }): {
        build: {
            sourcemap: "hidden";
        };
    } | undefined;
    writeBundle(out: OutputOptions, bundle: Bundle): Promise<void>;
};
export default watchSourcemaps;
