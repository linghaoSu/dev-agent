export interface PlaywrightPreviewLease {
  taskId: string;
  generation: number;
  runOwner: string;
}

export interface PlaywrightPreviewFrame extends PlaywrightPreviewLease {
  jpeg: Buffer;
}

export interface PlaywrightPreviewFrameSource {
  /** Read an existing frame from the trusted publisher for this exact execution. */
  latestFrame(lease: Readonly<PlaywrightPreviewLease>, signal: AbortSignal): Promise<PlaywrightPreviewFrame | undefined>;
}
