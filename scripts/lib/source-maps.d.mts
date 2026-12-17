export declare function isSourceMapFile(file: string): boolean;
export declare function hasInlineSourceMap(text: string): boolean;
export declare function shippedSourceMaps(app: {
  archiveFiles: string[];
  readArchive: (file: string) => string;
  resourceFiles: string[];
  readResource: (file: string) => string;
}): string[];
