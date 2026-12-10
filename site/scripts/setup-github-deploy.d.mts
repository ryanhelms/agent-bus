export interface SetupGithubDeployOptions {
  siteDir?: string;
  mode?: 'auto' | 'dispatch' | 'local' | 'env';
  force?: boolean;
  includeVendor?: boolean;
  wait?: boolean;
  dryRun?: boolean;
  vaultFile?: string;
  env?: Record<string, string | undefined>;
}

export declare function setupGithubDeploy(options?: SetupGithubDeployOptions): Record<string, unknown>;
