export interface PiDependencyStatus {
  loaded: true;
  agentCoreVersion: string;
  aiVersion: string;
}

export interface InitializationReport {
  project: string;
  runtime: {
    node: string;
    platform: NodeJS.Platform;
    arch: string;
  };
  pi: PiDependencyStatus;
}
